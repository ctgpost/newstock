-- 0028: cost_price privacy + complete backup coverage.
--  * cost_price (products / imei_units / stock_movements) is owner-only data.
--    Column privileges remove it from every PostgREST read (owner included,
--    since owner and SR share the 'authenticated' role); the client reads
--    products through products_for_caller(), which returns the real cost
--    only to an active admin and NULL to everyone else. SECURITY DEFINER
--    RPCs run as the table owner and are unaffected.
--  * Activity history no longer records cost_price (SRs can read their own
--    activity rows, which previously carried the cost in before/after jsonb).
--  * business_snapshot/reset/restore now also cover product_brands,
--    product_models, business_profile, approval_requests/events,
--    credit_limit_exceptions/events and dealer_ai_access.
--    Deliberately NOT included: activity_history and business_exports (the
--    audit trail / the backups themselves must survive a restore),
--    profiles/user_roles (login accounts are never business data),
--    sr_locations (ephemeral), processed_ops/doc_counters (idempotency and
--    document numbers stay monotonic).
--    Restore semantics preserved: same-installation authentic exports only,
--    typed confirmation, fresh safety backup, and dealer blocks / AI
--    assessments / AI denial state are NOT reapplied (fresh owner
--    confirmation required), exactly as before.
-- Deploy together with the matching client (useProducts now calls the RPC).
-- Idempotent: safe to re-run in the SQL editor.

-- ---------------------------------------------------------------------------
-- 1. products_for_caller(): the only client read path that can see cost.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.products_for_caller() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE admin boolean;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  admin := public.has_role(auth.uid(),'admin');
  RETURN coalesce((
    SELECT jsonb_agg(
      CASE WHEN admin THEN to_jsonb(p)
           ELSE to_jsonb(p) || jsonb_build_object('cost_price', NULL) END
      ORDER BY p.name)
    FROM public.products p), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.products_for_caller() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.products_for_caller() TO authenticated;

-- Column-level SELECT: every column except cost_price. INSERT/UPDATE/DELETE
-- table grants are untouched (admin product create/update and
-- insert ... returning id keep working; RLS still gates writes).
DO $$ DECLARE t text; cols text; BEGIN
  FOREACH t IN ARRAY ARRAY['products','imei_units','stock_movements'] LOOP
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
      INTO cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t AND column_name <> 'cost_price';
    EXECUTE format('REVOKE SELECT ON public.%I FROM authenticated, anon', t);
    EXECUTE format('GRANT SELECT (%s) ON public.%I TO authenticated', cols, t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Activity history must not carry cost_price. Based on the 0027 capture
--    function, with cost stripped for the three cost-bearing tables and
--    existing rows scrubbed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.capture_activity_history()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  before_row jsonb;
  after_row jsonb;
  row_data jsonb;
  actor uuid;
  sr uuid;
  entity_uuid uuid;
begin
  if tg_op in ('UPDATE','DELETE') then before_row := to_jsonb(old); end if;
  if tg_op in ('INSERT','UPDATE') then after_row := to_jsonb(new); end if;
  if tg_table_name in ('products','imei_units','stock_movements') then
    before_row := before_row - 'cost_price';
    after_row := after_row - 'cost_price';
  end if;
  row_data := coalesce(after_row, before_row);
  actor := coalesce(auth.uid(),
    nullif(row_data->>'actor','')::uuid,
    nullif(row_data->>'actor_id','')::uuid,
    nullif(row_data->>'created_by','')::uuid,
    nullif(row_data->>'received_by','')::uuid,
    nullif(row_data->>'decided_by','')::uuid,
    nullif(row_data->>'requested_by','')::uuid,
    nullif(row_data->>'updated_by','')::uuid,
    nullif(row_data->>'confirmed_by','')::uuid);
  if tg_table_name in ('dealer_risk_assessments','dealer_blocks','dealer_ai_access')
     or (tg_table_name = 'business_audit'
         and row_data->>'entity' in ('dealer_risk_assessments','dealer_blocks','dealer_ai_access')) then
    sr := null;
  else
    sr := coalesce(
      nullif(row_data->>'salesman_id','')::uuid,
      nullif(row_data->>'sr_confirmed_by','')::uuid,
      nullif(coalesce(row_data->'after_data',row_data->'before_data')->>'salesman_id','')::uuid
    );
    if tg_table_name = 'approval_events' and sr is null then
      select ar.salesman_id into sr from public.approval_requests ar
      where ar.id = nullif(row_data->>'request_id','')::uuid;
    elsif tg_table_name = 'credit_limit_exception_events' and sr is null then
      select cle.salesman_id into sr from public.credit_limit_exceptions cle
      where cle.id = nullif(row_data->>'exception_id','')::uuid;
    end if;
  end if;
  if coalesce(row_data->>'id','') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    entity_uuid := (row_data->>'id')::uuid;
  else
    entity_uuid := null;
  end if;
  insert into public.activity_history(event_type,entity,entity_id,actor_id,salesman_id,before_data,after_data)
  values(tg_op,tg_table_name,entity_uuid,actor,sr,before_row,after_row);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
REVOKE ALL ON FUNCTION public.capture_activity_history() FROM PUBLIC, anon, authenticated;

UPDATE public.activity_history
   SET before_data = before_data - 'cost_price',
       after_data = after_data - 'cost_price'
 WHERE entity IN ('products','imei_units','stock_movements')
   AND (before_data ? 'cost_price' OR after_data ? 'cost_price');

-- ---------------------------------------------------------------------------
-- 3. Backup coverage: snapshot / export / reset / restore (0013 + 0014 +
--    0027 definitions, extended). Missing keys in old backups restore as
--    empty (the 0014 key-by-key comparison already allows that).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.business_snapshot() RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
SELECT jsonb_build_object('products',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM products t),'retailers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailers t),'imei_units',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM imei_units t),'sales',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sales t),'stock_movements',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM stock_movements t),'retailer_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_payments t),'deposits',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM deposits t),'dealer_blocks',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_blocks t),'dealer_risk_assessments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_risk_assessments t),'suppliers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM suppliers t),'purchases',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM purchases t),'supplier_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM supplier_payments t),'expenses',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM expenses t),'retailer_returns',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_returns t),'product_brands',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_brands t),'product_models',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_models t),'business_profile',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM business_profile t),'approval_requests',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_requests t),'approval_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_events t),'credit_limit_exceptions',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exceptions t),'credit_limit_exception_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exception_events t),'dealer_ai_access',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM dealer_ai_access t)); $$;

CREATE OR REPLACE FUNCTION public.export_business_data() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; bid uuid; BEGIN
IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Owner only'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access IN SHARE MODE;
snap:=public.business_snapshot(); IF octet_length(snap::text)>20971520 THEN RAISE EXCEPTION 'Use Cloud export for data larger than 20 MB'; END IF;
INSERT INTO business_exports(actor,snapshot) VALUES(auth.uid(),snap) RETURNING id INTO bid;
RETURN jsonb_build_object('format','firoza-business-data','version',1,'source',bid,'exported_at',now(),'tables',snap); END; $$;
REVOKE ALL ON FUNCTION public.export_business_data() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.export_business_data() TO authenticated;

CREATE OR REPLACE FUNCTION public.reset_business_data(_confirmation text,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESET FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access IN ACCESS EXCLUSIVE MODE;
SELECT snapshot INTO snap FROM business_exports WHERE id=_backup_id AND actor=auth.uid() AND created_at>now()-interval '30 minutes';
IF snap IS NULL OR snap IS DISTINCT FROM public.business_snapshot() THEN RAISE EXCEPTION 'Download a fresh backup first; data may have changed'; END IF;
DELETE FROM credit_limit_exception_events WHERE id IS NOT NULL; DELETE FROM credit_limit_exceptions WHERE id IS NOT NULL; DELETE FROM approval_events WHERE id IS NOT NULL; DELETE FROM approval_requests WHERE id IS NOT NULL;
DELETE FROM dealer_risk_assessments WHERE retailer_id IS NOT NULL; DELETE FROM dealer_blocks WHERE retailer_id IS NOT NULL; DELETE FROM retailer_returns WHERE id IS NOT NULL; DELETE FROM supplier_payments WHERE id IS NOT NULL; DELETE FROM expenses WHERE id IS NOT NULL;
DELETE FROM stock_movements WHERE id IS NOT NULL; DELETE FROM retailer_payments WHERE id IS NOT NULL; DELETE FROM deposits WHERE id IS NOT NULL; DELETE FROM sales WHERE id IS NOT NULL; DELETE FROM imei_units WHERE id IS NOT NULL; DELETE FROM purchases WHERE id IS NOT NULL; DELETE FROM retailers WHERE id IS NOT NULL; DELETE FROM products WHERE id IS NOT NULL; DELETE FROM suppliers WHERE id IS NOT NULL;
DELETE FROM product_models WHERE id IS NOT NULL; DELETE FROM product_brands WHERE id IS NOT NULL; DELETE FROM dealer_ai_access WHERE id IS NOT NULL;
-- Letterhead returns to the seeded default; restore overwrites it when the
-- backup carries a business_profile row.
DELETE FROM business_profile WHERE id IS NOT NULL;
INSERT INTO business_profile(id,name,address,phone) VALUES (true,'FIROZA ENTERPRISE','KONABARI, GAZIPUR','01817122232');
INSERT INTO business_audit(actor,action,reason,before_data) VALUES(auth.uid(),'reset','RESET FIROZA',jsonb_build_object('backup_id',_backup_id)); END; $$;
REVOKE ALL ON FUNCTION public.reset_business_data(text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_business_data(text,uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_business_data(_confirmation text,_snapshot jsonb,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE saved jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESTORE FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
IF _snapshot->>'format' IS DISTINCT FROM 'firoza-business-data' OR _snapshot->>'version' IS DISTINCT FROM '1' OR octet_length(_snapshot::text)>20971520 THEN RAISE EXCEPTION 'Invalid backup format or size'; END IF;
-- Only authentic exports from this database are eligible, preventing fabricated stock/account histories.
SELECT snapshot INTO saved FROM business_exports WHERE id=(_snapshot->>'source')::uuid;
IF saved IS NULL THEN RAISE EXCEPTION 'Backup is modified or belongs to another installation'; END IF;
-- Compare key by key over the STORED snapshot's keys only: older backups
-- hold fewer table keys (9 before 0013, 14 before 0028) while the client
-- re-serialises the current set with missing keys defaulted to empty, and
-- those older backups must stay restorable. Missing keys insert nothing.
IF EXISTS(SELECT 1 FROM jsonb_each(saved) e WHERE (_snapshot->'tables'->e.key) IS DISTINCT FROM e.value) THEN RAISE EXCEPTION 'Backup is modified or belongs to another installation'; END IF;
PERFORM public.reset_business_data('RESET FIROZA',_backup_id);
-- Catalog before products (products.brand_id/model_id FKs). Old backups have
-- no catalog keys: their products may reference brands/models that the reset
-- just deleted, so detach those references instead of failing the restore.
INSERT INTO product_brands SELECT * FROM jsonb_populate_recordset(NULL::public.product_brands,coalesce(saved->'product_brands','[]'));
INSERT INTO product_models SELECT * FROM jsonb_populate_recordset(NULL::public.product_models,coalesce(saved->'product_models','[]'));
INSERT INTO suppliers SELECT * FROM jsonb_populate_recordset(NULL::public.suppliers,saved->'suppliers');
INSERT INTO purchases SELECT * FROM jsonb_populate_recordset(NULL::public.purchases,saved->'purchases');
INSERT INTO products SELECT * FROM jsonb_populate_recordset(NULL::public.products,
  CASE WHEN saved ? 'product_brands' THEN saved->'products'
       ELSE (SELECT coalesce(jsonb_agg(elem || '{"brand_id":null,"model_id":null}'::jsonb),'[]') FROM jsonb_array_elements(saved->'products') elem) END);
INSERT INTO retailers SELECT * FROM jsonb_populate_recordset(NULL::public.retailers,saved->'retailers');
INSERT INTO imei_units SELECT * FROM jsonb_populate_recordset(NULL::public.imei_units,saved->'imei_units');
-- Restore sales before blocks so the sales-insert protection remains untouched.
INSERT INTO sales SELECT * FROM jsonb_populate_recordset(NULL::public.sales,saved->'sales');
INSERT INTO stock_movements SELECT * FROM jsonb_populate_recordset(NULL::public.stock_movements,saved->'stock_movements');
INSERT INTO retailer_payments SELECT * FROM jsonb_populate_recordset(NULL::public.retailer_payments,saved->'retailer_payments');
INSERT INTO deposits SELECT * FROM jsonb_populate_recordset(NULL::public.deposits,saved->'deposits');
INSERT INTO retailer_returns SELECT * FROM jsonb_populate_recordset(NULL::public.retailer_returns,saved->'retailer_returns');
INSERT INTO supplier_payments SELECT * FROM jsonb_populate_recordset(NULL::public.supplier_payments,saved->'supplier_payments');
INSERT INTO expenses SELECT * FROM jsonb_populate_recordset(NULL::public.expenses,saved->'expenses');
-- Workflow state after retailers/profiles exist (FKs). Pending requests and
-- unconsumed credit exceptions come back exactly as exported.
INSERT INTO approval_requests SELECT * FROM jsonb_populate_recordset(NULL::public.approval_requests,coalesce(saved->'approval_requests','[]'));
INSERT INTO approval_events SELECT * FROM jsonb_populate_recordset(NULL::public.approval_events,coalesce(saved->'approval_events','[]'));
INSERT INTO credit_limit_exceptions SELECT * FROM jsonb_populate_recordset(NULL::public.credit_limit_exceptions,coalesce(saved->'credit_limit_exceptions','[]'));
INSERT INTO credit_limit_exception_events SELECT * FROM jsonb_populate_recordset(NULL::public.credit_limit_exception_events,coalesce(saved->'credit_limit_exception_events','[]'));
-- Letterhead: replace the reset default when the backup carries one.
IF saved ? 'business_profile' AND jsonb_array_length(saved->'business_profile') > 0 THEN
  DELETE FROM business_profile WHERE id IS NOT NULL;
  INSERT INTO business_profile SELECT * FROM jsonb_populate_recordset(NULL::public.business_profile,saved->'business_profile');
END IF;
-- AI advice, blocking and AI denial state are not restored: every block
-- requires a new explicit dealer confirmation (dealer_ai_access is kept in
-- the snapshot for record completeness only).
INSERT INTO business_audit(actor,action,reason,after_data) VALUES(auth.uid(),'restore','RESTORE FIROZA',jsonb_build_object('source',_snapshot->>'source','safety_backup',_backup_id)); END; $$;
REVOKE ALL ON FUNCTION public.restore_business_data(text,jsonb,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_business_data(text,jsonb,uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. SR location erasure: stopping sharing must be able to null the last
--    coordinates (accuracy/speed/heading were already nullable; the owning
--    SR already has an UPDATE-own RLS policy, so only NOT NULL blocked it).
-- ---------------------------------------------------------------------------
ALTER TABLE public.sr_locations ALTER COLUMN latitude DROP NOT NULL;
ALTER TABLE public.sr_locations ALTER COLUMN longitude DROP NOT NULL;
