-- 0030: Phase-2 features — SR commission/target, warranty claims, cheques,
-- SR-to-SR stock transfer, and backup coverage for the new tables.
--  * Commission rules are admin-managed; the most specific active rule wins
--    (product > model > brand > global, salesman-specific beats generic at
--    the same level). sr_commission_report() is SECURITY DEFINER with a
--    caller check: admin sees every SR, an SR sees only their own row.
--  * A cheque is NOT a payment until it clears. settle_cheque('cleared')
--    records the collection through record_retailer_payment (same due
--    guard, receipt number and idempotency), using the cheque id as the
--    payment client_op_id so a retry can never double-pay.
--  * Stock transfer reuses the approval workflow: request_stock_transfer()
--    creates a 'stock_transfer' approval_request (salesman_id = sender,
--    payload.to_salesman = receiver), admin decides via the existing
--    decide_workflow_request(), and finalize moves the stock with paired
--    'return' (sender) + 'issue' (receiver) movements under one challan
--    batch number — the existing holding formula needs no new move kinds.
--  * Backup snapshot/reset/restore cover the four new tables; older backups
--    (without these keys) still restore, exactly as in 0028.
-- Deploy together with the matching client. Idempotent: safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. SR commission rules + monthly targets.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sr_commission_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  salesman_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  brand_id uuid REFERENCES public.product_brands(id) ON DELETE CASCADE,
  model_id uuid REFERENCES public.product_models(id) ON DELETE CASCADE,
  product_id uuid REFERENCES public.products(id) ON DELETE CASCADE,
  rate_type text NOT NULL CHECK (rate_type IN ('percent','fixed')),
  rate numeric(12,2) NOT NULL CHECK (rate >= 0),
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sr_commission_rules_one_scope
    CHECK (num_nonnulls(brand_id, model_id, product_id) <= 1),
  CONSTRAINT sr_commission_rules_percent_cap
    CHECK (rate_type <> 'percent' OR rate <= 100)
);
-- One active rule per exact scope, so "most specific wins" is never ambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS sr_commission_rules_active_scope_idx
  ON public.sr_commission_rules (
    coalesce(salesman_id,'00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(brand_id,'00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(model_id,'00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(product_id,'00000000-0000-0000-0000-000000000000'::uuid))
  WHERE active;

CREATE TABLE IF NOT EXISTS public.sr_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  salesman_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  target_amount numeric(12,2) NOT NULL CHECK (target_amount > 0),
  bonus_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (bonus_amount >= 0),
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (salesman_id, month)
);

ALTER TABLE public.sr_commission_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sr_targets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sr_commission_rules, public.sr_targets FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sr_commission_rules, public.sr_targets TO authenticated;
GRANT ALL ON public.sr_commission_rules, public.sr_targets TO service_role;
DROP POLICY IF EXISTS sr_commission_rules_read ON public.sr_commission_rules;
CREATE POLICY sr_commission_rules_read ON public.sr_commission_rules FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id IS NULL OR salesman_id = auth.uid());
DROP POLICY IF EXISTS sr_commission_rules_admin_write ON public.sr_commission_rules;
CREATE POLICY sr_commission_rules_admin_write ON public.sr_commission_rules FOR INSERT TO authenticated
  WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS sr_commission_rules_admin_update ON public.sr_commission_rules;
CREATE POLICY sr_commission_rules_admin_update ON public.sr_commission_rules FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(),'admin')) WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS sr_commission_rules_admin_delete ON public.sr_commission_rules;
CREATE POLICY sr_commission_rules_admin_delete ON public.sr_commission_rules FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS sr_targets_read ON public.sr_targets;
CREATE POLICY sr_targets_read ON public.sr_targets FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid());
DROP POLICY IF EXISTS sr_targets_admin_write ON public.sr_targets;
CREATE POLICY sr_targets_admin_write ON public.sr_targets FOR INSERT TO authenticated
  WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS sr_targets_admin_update ON public.sr_targets;
CREATE POLICY sr_targets_admin_update ON public.sr_targets FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(),'admin')) WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS sr_targets_admin_delete ON public.sr_targets;
CREATE POLICY sr_targets_admin_delete ON public.sr_targets FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));

-- Commission for one SR and month. Sale lines come from stock_movements
-- (kind='sale'); the invoice discount is spread proportionally over its
-- lines. Retailer returns in the month subtract at their line value.
CREATE OR REPLACE FUNCTION public.sr_commission_report(_month date)
RETURNS TABLE(salesman_id uuid, name text, net_sales numeric,
              commission_amount numeric, target_amount numeric,
              achievement_pct numeric, bonus_amount numeric, total_payable numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE m date := date_trunc('month', coalesce(_month,(now() AT TIME ZONE 'Asia/Dhaka')::date))::date;
        is_admin boolean;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  is_admin := public.has_role(auth.uid(),'admin');
  IF NOT is_admin AND NOT public.has_role(auth.uid(),'salesman') THEN
    RAISE EXCEPTION 'Salesman or admin account required';
  END IF;
  RETURN QUERY
  WITH srs AS (
    SELECT p.id, p.full_name FROM public.profiles p
     WHERE EXISTS (SELECT 1 FROM public.user_roles r WHERE r.user_id=p.id AND r.role='salesman')
       AND (is_admin OR p.id = auth.uid())
  ), lines AS (
    SELECT s.salesman_id AS sr, 1 AS sign, mv.qty,
           mv.qty * mv.unit_price *
             CASE WHEN s.total + s.discount > 0 THEN s.total / (s.total + s.discount) ELSE 1 END AS net_value,
           pr.brand_id, pr.model_id, pr.id AS product_id
      FROM public.sales s
      JOIN public.stock_movements mv ON mv.sale_id = s.id AND mv.kind = 'sale'
      JOIN public.products pr ON pr.id = mv.product_id
     WHERE s.txn_date >= m AND s.txn_date < m + interval '1 month'
    UNION ALL
    SELECT mv.salesman_id, -1, mv.qty, mv.qty * mv.unit_price,
           pr.brand_id, pr.model_id, pr.id
      FROM public.retailer_returns rr
      JOIN public.stock_movements mv ON mv.kind = 'sale_return' AND mv.batch_no = rr.doc_no
      JOIN public.products pr ON pr.id = mv.product_id
     WHERE rr.txn_date >= m AND rr.txn_date < m + interval '1 month'
  ), calc AS (
    SELECT l.sr,
           sum(l.sign * l.net_value) AS line_net,
           sum(l.sign * CASE
                 WHEN rule.rate_type = 'percent' THEN l.net_value * rule.rate / 100
                 WHEN rule.rate_type = 'fixed' THEN l.qty * rule.rate
                 ELSE 0 END) AS commission
      FROM lines l
      LEFT JOIN LATERAL (
        SELECT r.rate_type, r.rate FROM public.sr_commission_rules r
         WHERE r.active
           AND (r.salesman_id IS NULL OR r.salesman_id = l.sr)
           AND (r.product_id IS NULL OR r.product_id = l.product_id)
           AND (r.model_id IS NULL OR r.model_id = l.model_id)
           AND (r.brand_id IS NULL OR r.brand_id = l.brand_id)
         ORDER BY (CASE WHEN r.product_id IS NOT NULL THEN 3
                        WHEN r.model_id IS NOT NULL THEN 2
                        WHEN r.brand_id IS NOT NULL THEN 1 ELSE 0 END) DESC,
                  (r.salesman_id IS NOT NULL) DESC, r.created_at DESC
         LIMIT 1
      ) rule ON true
     GROUP BY l.sr
  ), totals AS (
    SELECT sr.id, sr.full_name,
           round(coalesce((SELECT sum(s2.total) FROM public.sales s2
                            WHERE s2.salesman_id=sr.id AND s2.txn_date>=m AND s2.txn_date<m+interval '1 month'),0)
               - coalesce((SELECT sum(rr2.total) FROM public.retailer_returns rr2
                            WHERE rr2.salesman_id=sr.id AND rr2.txn_date>=m AND rr2.txn_date<m+interval '1 month'),0),2) AS net,
           round(coalesce(c.commission,0),2) AS commission,
           t.target_amount AS tgt, coalesce(t.bonus_amount,0) AS bonus
      FROM srs sr
      LEFT JOIN calc c ON c.sr = sr.id
      LEFT JOIN public.sr_targets t ON t.salesman_id = sr.id AND t.month = m
  )
  SELECT tt.id, tt.full_name, tt.net, tt.commission, tt.tgt,
         CASE WHEN tt.tgt IS NULL THEN NULL
              ELSE round(tt.net / tt.tgt * 100, 2) END,
         CASE WHEN tt.tgt IS NOT NULL AND tt.net >= tt.tgt THEN tt.bonus ELSE 0 END,
         tt.commission + CASE WHEN tt.tgt IS NOT NULL AND tt.net >= tt.tgt THEN tt.bonus ELSE 0 END
    FROM totals tt ORDER BY tt.full_name, tt.id;
END $$;
REVOKE ALL ON FUNCTION public.sr_commission_report(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sr_commission_report(date) TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. Warranty: brand warranty period + claims + IMEI lookup.
-- ---------------------------------------------------------------------------
ALTER TABLE public.product_brands ADD COLUMN IF NOT EXISTS warranty_months integer;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='product_brands_warranty_months_pos') THEN
    ALTER TABLE public.product_brands ADD CONSTRAINT product_brands_warranty_months_pos
      CHECK (warranty_months IS NULL OR warranty_months > 0);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.warranty_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  imei text NOT NULL,
  retailer_id uuid REFERENCES public.retailers(id) ON DELETE SET NULL,
  customer_name text NOT NULL DEFAULT '',
  customer_phone text NOT NULL DEFAULT '',
  problem text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','sent_to_brand','repaired','replaced','rejected','delivered')),
  received_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT warranty_claims_imei_not_blank CHECK (length(trim(imei)) > 0)
);
CREATE INDEX IF NOT EXISTS warranty_claims_imei_idx ON public.warranty_claims (imei, created_at DESC);

-- Stamp resolved_at when a claim closes; clear it if reopened.
CREATE OR REPLACE FUNCTION public.stamp_warranty_resolved() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.status IN ('delivered','rejected') THEN
    NEW.resolved_at := coalesce(NEW.resolved_at, now());
  ELSE
    NEW.resolved_at := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.stamp_warranty_resolved() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS warranty_claims_resolved_stamp ON public.warranty_claims;
CREATE TRIGGER warranty_claims_resolved_stamp BEFORE INSERT OR UPDATE OF status ON public.warranty_claims
  FOR EACH ROW EXECUTE FUNCTION public.stamp_warranty_resolved();

ALTER TABLE public.warranty_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.warranty_claims FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.warranty_claims TO authenticated;
GRANT ALL ON public.warranty_claims TO service_role;
DROP POLICY IF EXISTS warranty_claims_read ON public.warranty_claims;
CREATE POLICY warranty_claims_read ON public.warranty_claims FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR created_by = auth.uid());
DROP POLICY IF EXISTS warranty_claims_insert ON public.warranty_claims;
CREATE POLICY warranty_claims_insert ON public.warranty_claims FOR INSERT TO authenticated
  WITH CHECK (public.has_role(auth.uid(),'admin') OR created_by = auth.uid());
DROP POLICY IF EXISTS warranty_claims_update ON public.warranty_claims;
CREATE POLICY warranty_claims_update ON public.warranty_claims FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR created_by = auth.uid())
  WITH CHECK (public.has_role(auth.uid(),'admin') OR created_by = auth.uid());
DROP POLICY IF EXISTS warranty_claims_admin_delete ON public.warranty_claims;
CREATE POLICY warranty_claims_admin_delete ON public.warranty_claims FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));

-- One row always: found=false when the IMEI is unknown. Claims are scoped
-- like the table (admin all, SR own) so customer phones do not leak.
CREATE OR REPLACE FUNCTION public.warranty_lookup(_imei text)
RETURNS TABLE(found boolean, imei text, product_id uuid, product_name text,
              brand_id uuid, brand_name text, sale_id uuid, sale_date date,
              retailer_id uuid, retailer_name text, warranty_months integer,
              expiry_date date, in_warranty boolean, claims jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE u public.imei_units%rowtype; is_admin boolean;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  is_admin := public.has_role(auth.uid(),'admin');
  SELECT * INTO u FROM public.imei_units WHERE imei_units.imei = trim(coalesce(_imei,''));
  IF u.id IS NULL THEN
    RETURN QUERY SELECT false, trim(coalesce(_imei,'')), NULL::uuid, NULL::text, NULL::uuid,
      NULL::text, NULL::uuid, NULL::date, NULL::uuid, NULL::text, 12, NULL::date, false,
      '[]'::jsonb;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT true, u.imei, p.id, p.name, b.id, b.name, s.id, s.txn_date,
         r.id, r.name, coalesce(b.warranty_months,12),
         CASE WHEN s.id IS NULL THEN NULL
              ELSE (s.txn_date + (coalesce(b.warranty_months,12) || ' months')::interval)::date END,
         s.id IS NOT NULL AND (now() AT TIME ZONE 'Asia/Dhaka')::date
           <= (s.txn_date + (coalesce(b.warranty_months,12) || ' months')::interval)::date,
         coalesce((SELECT jsonb_agg(to_jsonb(w) ORDER BY w.created_at DESC)
                     FROM public.warranty_claims w
                    WHERE w.imei = u.imei AND (is_admin OR w.created_by = auth.uid())), '[]'::jsonb)
    FROM public.products p
    LEFT JOIN public.product_brands b ON b.id = p.brand_id
    LEFT JOIN LATERAL (
      SELECT sa.id, sa.txn_date, sa.retailer_id FROM public.stock_movements mv
        JOIN public.sales sa ON sa.id = mv.sale_id
       WHERE mv.imei = u.imei AND mv.kind = 'sale'
       ORDER BY sa.txn_date DESC, sa.created_at DESC LIMIT 1
    ) s ON true
    LEFT JOIN public.retailers r ON r.id = s.retailer_id
   WHERE p.id = u.product_id;
END $$;
REVOKE ALL ON FUNCTION public.warranty_lookup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.warranty_lookup(text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. Cheques: pending until cleared; clearing records the payment.
-- ---------------------------------------------------------------------------
ALTER TABLE public.retailer_payments DROP CONSTRAINT IF EXISTS retailer_payments_method_check;
ALTER TABLE public.retailer_payments ADD CONSTRAINT retailer_payments_method_check
  CHECK (method IN ('cash','bank','bkash','nagad','cheque','other'));

CREATE TABLE IF NOT EXISTS public.cheques (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  bank_name text NOT NULL,
  cheque_no text NOT NULL,
  cheque_date date NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','cleared','bounced','cancelled')),
  received_by uuid NOT NULL REFERENCES public.profiles(id) DEFAULT auth.uid(),
  payment_id uuid REFERENCES public.retailer_payments(id),
  settled_by uuid REFERENCES auth.users(id),
  settled_at timestamptz,
  cleared_at timestamptz,
  notes text NOT NULL DEFAULT '',
  client_op_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cheques_bank_not_blank CHECK (length(trim(bank_name)) > 0),
  CONSTRAINT cheques_no_not_blank CHECK (length(trim(cheque_no)) > 0)
);
CREATE INDEX IF NOT EXISTS cheques_status_date_idx ON public.cheques (status, cheque_date);
CREATE INDEX IF NOT EXISTS cheques_retailer_idx ON public.cheques (retailer_id, created_at DESC);

ALTER TABLE public.cheques ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cheques FROM PUBLIC, anon;
GRANT SELECT ON public.cheques TO authenticated;
GRANT ALL ON public.cheques TO service_role;
DROP POLICY IF EXISTS cheques_read ON public.cheques;
CREATE POLICY cheques_read ON public.cheques FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR received_by = auth.uid()
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid()));

CREATE OR REPLACE FUNCTION public.record_cheque(
  _retailer uuid,_amount numeric,_bank_name text,_cheque_no text,
  _cheque_date date,_notes text DEFAULT '',_op uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE cid uuid; r public.retailers%rowtype;
BEGIN
  IF _op IS NOT NULL THEN
    SELECT id INTO cid FROM public.cheques WHERE client_op_id = _op;
    IF cid IS NOT NULL THEN RETURN cid; END IF;
  END IF;
  IF auth.uid() IS NULL OR NOT public.user_can(auth.uid(),'collect_payment') THEN
    RAISE EXCEPTION 'Collection permission denied';
  END IF;
  IF coalesce(_amount,0) <= 0 THEN RAISE EXCEPTION 'Positive amount required'; END IF;
  IF length(trim(coalesce(_bank_name,''))) = 0 OR length(trim(coalesce(_cheque_no,''))) = 0
     OR _cheque_date IS NULL THEN
    RAISE EXCEPTION 'Bank, cheque number and cheque date are required';
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = _retailer;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Retailer not found'; END IF;
  IF NOT (public.has_role(auth.uid(),'admin') OR r.salesman_id = auth.uid()) THEN
    RAISE EXCEPTION 'Retailer not yours';
  END IF;
  INSERT INTO public.cheques(retailer_id,amount,bank_name,cheque_no,cheque_date,received_by,notes,client_op_id)
  VALUES(_retailer,_amount,trim(_bank_name),trim(_cheque_no),_cheque_date,auth.uid(),coalesce(_notes,''),_op)
  RETURNING id INTO cid;
  RETURN cid;
END $$;
REVOKE ALL ON FUNCTION public.record_cheque(uuid,numeric,text,text,date,text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_cheque(uuid,numeric,text,text,date,text,uuid) TO authenticated;

-- Returns the retailer_payment id when cleared, NULL when bounced.
-- Clearing goes through record_retailer_payment, so an amount above the
-- current due is rejected and the cheque stays pending (bounce it instead).
CREATE OR REPLACE FUNCTION public.settle_cheque(_id uuid,_status text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c public.cheques%rowtype; pid uuid;
BEGIN
  IF _status NOT IN ('cleared','bounced') THEN
    RAISE EXCEPTION 'Cheque can only be settled as cleared or bounced';
  END IF;
  SELECT * INTO c FROM public.cheques WHERE id = _id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cheque not found'; END IF;
  IF NOT (public.has_role(auth.uid(),'admin') OR c.received_by = auth.uid()) THEN
    RAISE EXCEPTION 'Only the receiver or admin can settle this cheque';
  END IF;
  IF c.status <> 'pending' THEN RAISE EXCEPTION 'Cheque already settled'; END IF;
  IF _status = 'bounced' THEN
    UPDATE public.cheques SET status='bounced',settled_by=auth.uid(),settled_at=now()
     WHERE id = _id;
    RETURN NULL;
  END IF;
  pid := public.record_retailer_payment(c.retailer_id,c.amount,'cheque',
    'Cheque ' || c.cheque_no || ' · ' || c.bank_name || ' · ' || c.cheque_date::text,
    (now() AT TIME ZONE 'Asia/Dhaka')::date, c.id);
  UPDATE public.cheques SET status='cleared',payment_id=pid,settled_by=auth.uid(),
    settled_at=now(),cleared_at=now() WHERE id = _id;
  RETURN pid;
END $$;
REVOKE ALL ON FUNCTION public.settle_cheque(uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_cheque(uuid,text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. SR-to-SR stock transfer via the approval workflow.
-- ---------------------------------------------------------------------------
ALTER TABLE public.approval_requests DROP CONSTRAINT IF EXISTS approval_requests_request_type_check;
ALTER TABLE public.approval_requests ADD CONSTRAINT approval_requests_request_type_check
  CHECK (request_type IN ('stock_issue','stock_return','cash_deposit','discount','stock_transfer'));

-- The receiving SR can also see an incoming transfer request and its events.
DROP POLICY IF EXISTS approval_requests_read ON public.approval_requests;
CREATE POLICY approval_requests_read ON public.approval_requests FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid()
         OR (request_type = 'stock_transfer' AND payload->>'to_salesman' = auth.uid()::text));
DROP POLICY IF EXISTS approval_events_read ON public.approval_events;
CREATE POLICY approval_events_read ON public.approval_events FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR EXISTS (
    SELECT 1 FROM public.approval_requests r WHERE r.id = request_id
      AND (r.salesman_id = auth.uid()
           OR (r.request_type = 'stock_transfer' AND r.payload->>'to_salesman' = auth.uid()::text))));

CREATE OR REPLACE FUNCTION public.request_stock_transfer(
  _to_salesman uuid,_items jsonb,_reason text DEFAULT '',_op uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE it jsonb; p public.products%rowtype; im text; rid uuid; seen text[] := '{}';
BEGIN
  IF _op IS NOT NULL THEN
    SELECT id INTO rid FROM public.approval_requests WHERE client_op_id = _op;
    IF rid IS NOT NULL THEN RETURN rid; END IF;
  END IF;
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid())
     OR NOT public.has_role(auth.uid(),'salesman') THEN
    RAISE EXCEPTION 'Active salesman account required';
  END IF;
  IF _to_salesman IS NULL OR _to_salesman = auth.uid()
     OR NOT public.has_role(_to_salesman,'salesman')
     OR NOT public.user_is_active(_to_salesman) THEN
    RAISE EXCEPTION 'Receiving SR must be another active salesman';
  END IF;
  IF coalesce(jsonb_typeof(_items),'') <> 'array' OR jsonb_array_length(_items) = 0 THEN
    RAISE EXCEPTION 'At least one item is required';
  END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(_items) LOOP
    SELECT * INTO p FROM public.products WHERE id = (it->>'product_id')::uuid;
    IF p.id IS NULL THEN RAISE EXCEPTION 'Product not found'; END IF;
    IF p.is_smartphone THEN
      IF coalesce(jsonb_typeof(it->'imeis'),'') <> 'array' OR jsonb_array_length(it->'imeis') = 0 THEN
        RAISE EXCEPTION 'Smartphone transfer needs scanned IMEIs';
      END IF;
      FOR im IN SELECT jsonb_array_elements_text(it->'imeis') LOOP
        IF im = ANY(seen) THEN RAISE EXCEPTION 'Duplicate IMEI %', im; END IF;
        seen := seen || im;
        IF NOT EXISTS (SELECT 1 FROM public.imei_units
                        WHERE imei = im AND product_id = p.id
                          AND status = 'with_salesman' AND salesman_id = auth.uid()) THEN
          RAISE EXCEPTION 'IMEI % not with you', im;
        END IF;
      END LOOP;
    ELSE
      IF coalesce((it->>'qty')::numeric,0) <= 0
         OR (it->>'qty')::numeric <> trunc((it->>'qty')::numeric) THEN
        RAISE EXCEPTION 'Quantity must be a positive whole number';
      END IF;
      IF public.holding_qty(auth.uid(),p.id) < (it->>'qty')::int THEN
        RAISE EXCEPTION 'Not enough % in hand', p.name;
      END IF;
    END IF;
  END LOOP;
  INSERT INTO public.approval_requests(request_type,salesman_id,created_by,payload,reason,status,client_op_id)
  VALUES('stock_transfer',auth.uid(),auth.uid(),
    jsonb_build_object('to_salesman',_to_salesman,'items',_items),
    coalesce(_reason,''),'pending_admin',_op)
  RETURNING id INTO rid;
  INSERT INTO public.approval_events(request_id,actor_id,action,reason,details)
  VALUES(rid,auth.uid(),'submitted',nullif(_reason,''),
    jsonb_build_object('kind','stock_transfer','to_salesman',_to_salesman));
  RETURN rid;
END $$;
REVOKE ALL ON FUNCTION public.request_stock_transfer(uuid,jsonb,text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_stock_transfer(uuid,jsonb,text,uuid) TO authenticated;

-- Finalize an approved transfer. Availability is re-validated here, so a
-- request whose stock was sold meanwhile fails instead of going negative.
CREATE OR REPLACE FUNCTION public.finalize_stock_transfer(_request uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE r public.approval_requests%rowtype; it jsonb; p public.products%rowtype;
        im text; n int; batch text; to_sr uuid; d date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  PERFORM set_config('app.via_rpc','on',true);
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  SELECT * INTO r FROM public.approval_requests WHERE id = _request FOR UPDATE;
  IF NOT FOUND OR r.request_type <> 'stock_transfer' OR r.status <> 'pending_admin' THEN
    RAISE EXCEPTION 'Transfer request is not pending admin approval';
  END IF;
  to_sr := (r.payload->>'to_salesman')::uuid;
  IF to_sr IS NULL OR to_sr = r.salesman_id OR NOT public.user_is_active(to_sr) THEN
    RAISE EXCEPTION 'Receiving SR is not active';
  END IF;
  batch := public.next_doc_no('challan');
  FOR it IN SELECT * FROM jsonb_array_elements(r.payload->'items') LOOP
    SELECT * INTO p FROM public.products WHERE id = (it->>'product_id')::uuid FOR UPDATE;
    IF p.id IS NULL THEN RAISE EXCEPTION 'Product not found'; END IF;
    IF p.is_smartphone THEN
      FOR im IN SELECT jsonb_array_elements_text(it->'imeis') LOOP
        UPDATE public.imei_units SET salesman_id = to_sr
         WHERE imei = im AND product_id = p.id
           AND status = 'with_salesman' AND salesman_id = r.salesman_id;
        GET DIAGNOSTICS n = ROW_COUNT;
        IF n = 0 THEN RAISE EXCEPTION 'IMEI % no longer with the sending SR', im; END IF;
        INSERT INTO public.stock_movements(salesman_id,product_id,kind,qty,unit_price,imei,batch_no,txn_date)
        VALUES(r.salesman_id,p.id,'return',1,p.price,im,batch,d),
              (to_sr,p.id,'issue',1,p.price,im,batch,d);
      END LOOP;
    ELSE
      n := (it->>'qty')::int;
      IF n <= 0 OR public.holding_qty(r.salesman_id,p.id) < n THEN
        RAISE EXCEPTION 'Not enough % in hand', p.name;
      END IF;
      INSERT INTO public.stock_movements(salesman_id,product_id,kind,qty,unit_price,batch_no,txn_date)
      VALUES(r.salesman_id,p.id,'return',n,p.price,batch,d),
            (to_sr,p.id,'issue',n,p.price,batch,d);
    END IF;
  END LOOP;
  RETURN batch;
END $$;
REVOKE ALL ON FUNCTION public.finalize_stock_transfer(uuid) FROM PUBLIC, anon, authenticated;

-- decide_workflow_request (0029) + stock_transfer finalize branch.
CREATE OR REPLACE FUNCTION public.decide_workflow_request(_request uuid,_approved boolean,_reason text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE r public.approval_requests%rowtype; result text;
BEGIN
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF length(trim(coalesce(_reason,'')))<3 THEN RAISE EXCEPTION 'Decision reason is required'; END IF;
  SELECT * INTO r FROM public.approval_requests WHERE id=_request FOR UPDATE;
  IF NOT FOUND OR r.request_type='stock_issue' OR r.status<>'pending_admin' THEN RAISE EXCEPTION 'Request is not pending admin approval'; END IF;
  IF NOT _approved THEN
    UPDATE public.approval_requests SET status='rejected',decided_by=auth.uid(),decided_at=now(),decision_reason=_reason WHERE id=_request;
    INSERT INTO public.approval_events(request_id,actor_id,action,reason) VALUES(_request,auth.uid(),'rejected',_reason);
    RETURN 'rejected';
  END IF;
  IF r.request_type='discount' THEN
    UPDATE public.approval_requests SET status='approved',decided_by=auth.uid(),decided_at=now(),decision_reason=_reason WHERE id=_request;
    INSERT INTO public.approval_events(request_id,actor_id,action,reason) VALUES(_request,auth.uid(),'approved',_reason);
    RETURN 'approved';
  END IF;
  IF r.request_type='stock_transfer' THEN
    result:=public.finalize_stock_transfer(_request);
  ELSIF r.request_type='stock_return' THEN
    result:=public.return_stock(r.salesman_id,r.payload->'items',nullif(r.payload->>'date','')::date,_request);
  ELSE
    result:=public.record_deposit(r.salesman_id,(r.payload->>'amount')::numeric,coalesce(r.payload->>'method','cash'),
      r.payload->>'note',nullif(r.payload->>'date','')::date,_request)::text;
  END IF;
  UPDATE public.approval_requests SET status='completed',result_ref=result,decided_by=auth.uid(),decided_at=now(),decision_reason=_reason,finalized_at=now() WHERE id=_request;
  INSERT INTO public.approval_events(request_id,actor_id,action,reason,details) VALUES(_request,auth.uid(),'approved_and_finalized',_reason,jsonb_build_object('result_ref',result));
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.decide_workflow_request(uuid,boolean,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_workflow_request(uuid,boolean,text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 5. Restrictive active-account policies + activity capture for new tables.
-- ---------------------------------------------------------------------------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['sr_commission_rules','sr_targets','warranty_claims','cheques'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS active_account_required ON public.%I',t);
    EXECUTE format('CREATE POLICY active_account_required ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING (public.user_is_active(auth.uid())) WITH CHECK (public.user_is_active(auth.uid()))',t);
    EXECUTE format('DROP TRIGGER IF EXISTS capture_activity_history ON public.%I',t);
    EXECUTE format('CREATE TRIGGER capture_activity_history AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.capture_activity_history()',t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Backup coverage for the new tables (0028 definitions, extended).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.business_snapshot() RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
SELECT jsonb_build_object('products',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM products t),'retailers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailers t),'imei_units',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM imei_units t),'sales',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sales t),'stock_movements',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM stock_movements t),'retailer_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_payments t),'deposits',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM deposits t),'dealer_blocks',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_blocks t),'dealer_risk_assessments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_risk_assessments t),'suppliers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM suppliers t),'purchases',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM purchases t),'supplier_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM supplier_payments t),'expenses',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM expenses t),'retailer_returns',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_returns t),'product_brands',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_brands t),'product_models',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_models t),'business_profile',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM business_profile t),'approval_requests',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_requests t),'approval_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_events t),'credit_limit_exceptions',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exceptions t),'credit_limit_exception_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exception_events t),'dealer_ai_access',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM dealer_ai_access t),'sr_commission_rules',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sr_commission_rules t),'sr_targets',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sr_targets t),'warranty_claims',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM warranty_claims t),'cheques',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM cheques t)); $$;

CREATE OR REPLACE FUNCTION public.export_business_data() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; bid uuid; BEGIN
IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Owner only'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access,sr_commission_rules,sr_targets,warranty_claims,cheques IN SHARE MODE;
snap:=public.business_snapshot(); IF octet_length(snap::text)>20971520 THEN RAISE EXCEPTION 'Use Cloud export for data larger than 20 MB'; END IF;
INSERT INTO business_exports(actor,snapshot) VALUES(auth.uid(),snap) RETURNING id INTO bid;
RETURN jsonb_build_object('format','firoza-business-data','version',1,'source',bid,'exported_at',now(),'tables',snap); END; $$;
REVOKE ALL ON FUNCTION public.export_business_data() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.export_business_data() TO authenticated;

CREATE OR REPLACE FUNCTION public.reset_business_data(_confirmation text,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESET FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access,sr_commission_rules,sr_targets,warranty_claims,cheques IN ACCESS EXCLUSIVE MODE;
SELECT snapshot INTO snap FROM business_exports WHERE id=_backup_id AND actor=auth.uid() AND created_at>now()-interval '30 minutes';
IF snap IS NULL OR snap IS DISTINCT FROM public.business_snapshot() THEN RAISE EXCEPTION 'Download a fresh backup first; data may have changed'; END IF;
DELETE FROM cheques WHERE id IS NOT NULL; DELETE FROM warranty_claims WHERE id IS NOT NULL; DELETE FROM sr_targets WHERE id IS NOT NULL; DELETE FROM sr_commission_rules WHERE id IS NOT NULL;
DELETE FROM credit_limit_exception_events WHERE id IS NOT NULL; DELETE FROM credit_limit_exceptions WHERE id IS NOT NULL; DELETE FROM approval_events WHERE id IS NOT NULL; DELETE FROM approval_requests WHERE id IS NOT NULL;
DELETE FROM dealer_risk_assessments WHERE retailer_id IS NOT NULL; DELETE FROM dealer_blocks WHERE retailer_id IS NOT NULL; DELETE FROM retailer_returns WHERE id IS NOT NULL; DELETE FROM supplier_payments WHERE id IS NOT NULL; DELETE FROM expenses WHERE id IS NOT NULL;
DELETE FROM stock_movements WHERE id IS NOT NULL; DELETE FROM retailer_payments WHERE id IS NOT NULL; DELETE FROM deposits WHERE id IS NOT NULL; DELETE FROM sales WHERE id IS NOT NULL; DELETE FROM imei_units WHERE id IS NOT NULL; DELETE FROM purchases WHERE id IS NOT NULL; DELETE FROM retailers WHERE id IS NOT NULL; DELETE FROM products WHERE id IS NOT NULL; DELETE FROM suppliers WHERE id IS NOT NULL;
DELETE FROM product_models WHERE id IS NOT NULL; DELETE FROM product_brands WHERE id IS NOT NULL; DELETE FROM dealer_ai_access WHERE id IS NOT NULL;
DELETE FROM business_profile WHERE id IS NOT NULL;
INSERT INTO business_profile(id,name,address,phone) VALUES (true,'FIROZA ENTERPRISE','KONABARI, GAZIPUR','01817122232');
INSERT INTO business_audit(actor,action,reason,before_data) VALUES(auth.uid(),'reset','RESET FIROZA',jsonb_build_object('backup_id',_backup_id)); END; $$;
REVOKE ALL ON FUNCTION public.reset_business_data(text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_business_data(text,uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_business_data(_confirmation text,_snapshot jsonb,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE saved jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESTORE FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
IF _snapshot->>'format' IS DISTINCT FROM 'firoza-business-data' OR _snapshot->>'version' IS DISTINCT FROM '1' OR octet_length(_snapshot::text)>20971520 THEN RAISE EXCEPTION 'Invalid backup format or size'; END IF;
SELECT snapshot INTO saved FROM business_exports WHERE id=(_snapshot->>'source')::uuid;
IF saved IS NULL THEN RAISE EXCEPTION 'Backup is modified or belongs to another installation'; END IF;
-- Key-by-key comparison over the STORED snapshot's keys only, so older
-- backups (fewer table keys) stay restorable; missing keys insert nothing.
IF EXISTS(SELECT 1 FROM jsonb_each(saved) e WHERE (_snapshot->'tables'->e.key) IS DISTINCT FROM e.value) THEN RAISE EXCEPTION 'Backup is modified or belongs to another installation'; END IF;
PERFORM public.reset_business_data('RESET FIROZA',_backup_id);
INSERT INTO product_brands SELECT * FROM jsonb_populate_recordset(NULL::public.product_brands,coalesce(saved->'product_brands','[]'));
INSERT INTO product_models SELECT * FROM jsonb_populate_recordset(NULL::public.product_models,coalesce(saved->'product_models','[]'));
INSERT INTO suppliers SELECT * FROM jsonb_populate_recordset(NULL::public.suppliers,saved->'suppliers');
INSERT INTO purchases SELECT * FROM jsonb_populate_recordset(NULL::public.purchases,saved->'purchases');
INSERT INTO products SELECT * FROM jsonb_populate_recordset(NULL::public.products,
  CASE WHEN saved ? 'product_brands' THEN saved->'products'
       ELSE (SELECT coalesce(jsonb_agg(elem || '{"brand_id":null,"model_id":null}'::jsonb),'[]') FROM jsonb_array_elements(saved->'products') elem) END);
-- Commission rules/targets after catalog+products (FKs); profiles survive reset.
INSERT INTO sr_commission_rules SELECT * FROM jsonb_populate_recordset(NULL::public.sr_commission_rules,coalesce(saved->'sr_commission_rules','[]'));
INSERT INTO sr_targets SELECT * FROM jsonb_populate_recordset(NULL::public.sr_targets,coalesce(saved->'sr_targets','[]'));
INSERT INTO retailers SELECT * FROM jsonb_populate_recordset(NULL::public.retailers,saved->'retailers');
INSERT INTO imei_units SELECT * FROM jsonb_populate_recordset(NULL::public.imei_units,saved->'imei_units');
INSERT INTO sales SELECT * FROM jsonb_populate_recordset(NULL::public.sales,saved->'sales');
INSERT INTO stock_movements SELECT * FROM jsonb_populate_recordset(NULL::public.stock_movements,saved->'stock_movements');
INSERT INTO retailer_payments SELECT * FROM jsonb_populate_recordset(NULL::public.retailer_payments,saved->'retailer_payments');
INSERT INTO deposits SELECT * FROM jsonb_populate_recordset(NULL::public.deposits,saved->'deposits');
INSERT INTO retailer_returns SELECT * FROM jsonb_populate_recordset(NULL::public.retailer_returns,saved->'retailer_returns');
INSERT INTO supplier_payments SELECT * FROM jsonb_populate_recordset(NULL::public.supplier_payments,saved->'supplier_payments');
INSERT INTO expenses SELECT * FROM jsonb_populate_recordset(NULL::public.expenses,saved->'expenses');
-- Cheques/warranty after retailers (+ payments for cheques.payment_id).
INSERT INTO cheques SELECT * FROM jsonb_populate_recordset(NULL::public.cheques,coalesce(saved->'cheques','[]'));
INSERT INTO warranty_claims SELECT * FROM jsonb_populate_recordset(NULL::public.warranty_claims,coalesce(saved->'warranty_claims','[]'));
INSERT INTO approval_requests SELECT * FROM jsonb_populate_recordset(NULL::public.approval_requests,coalesce(saved->'approval_requests','[]'));
INSERT INTO approval_events SELECT * FROM jsonb_populate_recordset(NULL::public.approval_events,coalesce(saved->'approval_events','[]'));
INSERT INTO credit_limit_exceptions SELECT * FROM jsonb_populate_recordset(NULL::public.credit_limit_exceptions,coalesce(saved->'credit_limit_exceptions','[]'));
INSERT INTO credit_limit_exception_events SELECT * FROM jsonb_populate_recordset(NULL::public.credit_limit_exception_events,coalesce(saved->'credit_limit_exception_events','[]'));
IF saved ? 'business_profile' AND jsonb_array_length(saved->'business_profile') > 0 THEN
  DELETE FROM business_profile WHERE id IS NOT NULL;
  INSERT INTO business_profile SELECT * FROM jsonb_populate_recordset(NULL::public.business_profile,saved->'business_profile');
END IF;
-- Dealer blocks / AI state are not reapplied (unchanged from 0028).
INSERT INTO business_audit(actor,action,reason,after_data) VALUES(auth.uid(),'restore','RESTORE FIROZA',jsonb_build_object('source',_snapshot->>'source','safety_backup',_backup_id)); END; $$;
REVOKE ALL ON FUNCTION public.restore_business_data(text,jsonb,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_business_data(text,jsonb,uuid) TO authenticated;
