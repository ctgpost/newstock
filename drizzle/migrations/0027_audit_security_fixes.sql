-- 0027: security audit fixes.
--  * Public self-signup no longer grants an active salesman account. Only the
--    very first user (empty profiles table) bootstraps as active admin; every
--    later account starts inactive with no role until the owner activates it
--    through manage_user_access (User Access page). Owner-created salesmen
--    are activated by createSalesman via that same audited RPC.
--  * Retailer credit terms are owner-only: NULL credit_limit means "no cap"
--    in record_sale, so a salesman must not be able to set/raise it (or
--    extend due_days) directly.
--  * Dealer-risk / dealer-block / dealer-AI activity history is owner-only
--    data and must not be scoped to the retailer's salesman.
--  * Restrictive active-account policies for tables added after 0006/0011.
--  * Business reset deletes approval / credit-exception rows (added in 0021)
--    before retailers, instead of failing on their foreign keys.
-- Safe to run once on the live database; statements are idempotent so a
-- re-run in the SQL editor does not error.

-- ---------------------------------------------------------------------------
-- C1: self-signup must not auto-create an active salesman.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(9142027);
  IF NOT EXISTS (SELECT 1 FROM public.profiles) THEN
    -- First user ever: bootstrap the owner account (fresh installs only).
    INSERT INTO public.profiles(id, full_name, phone, active)
    VALUES (new.id, coalesce(new.raw_user_meta_data->>'full_name',''), new.raw_user_meta_data->>'phone', true);
    INSERT INTO public.user_roles(user_id, role) VALUES (new.id,'admin');
  ELSE
    -- Everyone else waits for owner activation: inactive, and no role at
    -- all, so has_role/user_can deny everything until manage_user_access
    -- assigns a role and flips active on.
    INSERT INTO public.profiles(id, full_name, phone, active)
    VALUES (new.id, coalesce(new.raw_user_meta_data->>'full_name',''), new.raw_user_meta_data->>'phone', false);
  END IF;
  RETURN new;
END $$;
REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- H1: credit_limit / due_days are owner-set terms.
-- NULL credit_limit = unlimited credit (record_sale only checks when NOT
-- NULL), so a non-admin insert is forced to a 0 cap (any credit sale then
-- needs owner approval) until the owner sets the real cap. due_days defaults to 30; a shorter
-- window is stricter (overdue sooner) and stays allowed on insert, a longer
-- one would hide overdue debt and is owner-only. Any later change to either
-- field by a non-admin is rejected. auth.uid() IS NULL is the service-role /
-- maintenance path (no end-user session) and is left alone; SECURITY DEFINER
-- RPCs still carry the caller's auth.uid(), so they cannot bypass this.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_retailer_credit_terms() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR public.has_role(auth.uid(),'admin') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Force the safe cap: NULL would mean unlimited credit, and raising
    -- would break offline-queued add_retailer replays. The owner sets the
    -- real limit afterwards; any credit sale before that needs approval.
    NEW.credit_limit := 0;
    NEW.due_days := least(coalesce(NEW.due_days, 30), 30);
  ELSIF NEW.credit_limit IS DISTINCT FROM OLD.credit_limit
     OR NEW.due_days IS DISTINCT FROM OLD.due_days THEN
    RAISE EXCEPTION 'Credit limit and due days can only be changed by the owner';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_retailer_credit_terms() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS retailer_credit_terms_guard ON public.retailers;
CREATE TRIGGER retailer_credit_terms_guard
  BEFORE INSERT OR UPDATE OF credit_limit, due_days ON public.retailers
  FOR EACH ROW EXECUTE FUNCTION public.guard_retailer_credit_terms();

-- ---------------------------------------------------------------------------
-- H2: dealer risk / blocks / AI-access activity is owner-only. 0025 scoped
-- dealer_blocks and dealer_risk_assessments activity rows to the retailer's
-- salesman, which leaked the owner's risk assessment (score, reasons, facts)
-- to that salesman through activity_history_read_scope. Never scope these
-- entities to a salesman; also scrub rows already captured that way.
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
    -- Owner-only dealer data: no salesman scoping, ever.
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

UPDATE public.activity_history SET salesman_id = NULL
WHERE salesman_id IS NOT NULL
  AND (entity IN ('dealer_risk_assessments','dealer_blocks','dealer_ai_access')
       OR (entity = 'business_audit'
           AND coalesce(after_data,before_data)->>'entity'
               IN ('dealer_risk_assessments','dealer_blocks','dealer_ai_access')));

-- ---------------------------------------------------------------------------
-- M1: restrictive active-account policies (same pattern as 0006/0011) for
-- tables created after those migrations, so an inactive account cannot read
-- or write them even where the permissive policy only checks ownership.
-- ---------------------------------------------------------------------------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['product_brands','product_models','approval_requests','approval_events','credit_limit_exceptions','credit_limit_exception_events','activity_history','sr_locations'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS active_account_required ON public.%I',t);
    EXECUTE format('CREATE POLICY active_account_required ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING (public.user_is_active(auth.uid())) WITH CHECK (public.user_is_active(auth.uid()))',t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- H3: reset must clear the 0021 workflow tables before retailers.
-- credit_limit_exceptions.retailer_id references retailers with no cascade,
-- so reset_business_data (0013 definition, copied below) FK-failed whenever
-- an exception existed; approval_requests would have been left behind
-- pointing at deleted business data. Events go first (they also cascade).
-- NOTE: these tables are still not part of business_snapshot(), so a reset
-- discards them without them being in the safety backup -- pre-existing gap,
-- unchanged here; the reset confirmation/backup flow is otherwise identical.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reset_business_data(_confirmation text,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESET FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events IN ACCESS EXCLUSIVE MODE;
SELECT snapshot INTO snap FROM business_exports WHERE id=_backup_id AND actor=auth.uid() AND created_at>now()-interval '30 minutes';
IF snap IS NULL OR snap IS DISTINCT FROM public.business_snapshot() THEN RAISE EXCEPTION 'Download a fresh backup first; data may have changed'; END IF;
DELETE FROM credit_limit_exception_events WHERE id IS NOT NULL; DELETE FROM credit_limit_exceptions WHERE id IS NOT NULL; DELETE FROM approval_events WHERE id IS NOT NULL; DELETE FROM approval_requests WHERE id IS NOT NULL;
DELETE FROM dealer_risk_assessments WHERE retailer_id IS NOT NULL; DELETE FROM dealer_blocks WHERE retailer_id IS NOT NULL; DELETE FROM retailer_returns WHERE id IS NOT NULL; DELETE FROM supplier_payments WHERE id IS NOT NULL; DELETE FROM expenses WHERE id IS NOT NULL;
DELETE FROM stock_movements WHERE id IS NOT NULL; DELETE FROM retailer_payments WHERE id IS NOT NULL; DELETE FROM deposits WHERE id IS NOT NULL; DELETE FROM sales WHERE id IS NOT NULL; DELETE FROM imei_units WHERE id IS NOT NULL; DELETE FROM purchases WHERE id IS NOT NULL; DELETE FROM retailers WHERE id IS NOT NULL; DELETE FROM products WHERE id IS NOT NULL; DELETE FROM suppliers WHERE id IS NOT NULL;
INSERT INTO business_audit(actor,action,reason,before_data) VALUES(auth.uid(),'reset','RESET FIROZA',jsonb_build_object('backup_id',_backup_id)); END; $$;
REVOKE ALL ON FUNCTION public.reset_business_data(text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_business_data(text,uuid) TO authenticated;
