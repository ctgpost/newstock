-- 0032: Phase-4 features — promise-to-pay, EMI installment plans over
-- existing retailer due, service/repair jobs, manager + accountant roles,
-- product price history, and backup coverage for the new tables.
-- Role widening (exact, nothing else moves):
--  * manager: decide workflow approvals + credit-limit exceptions (incl.
--    finalize after SR confirmation, and the issue/return/deposit/payment
--    execution those approvals trigger), read approval/credit queues,
--    commission report (all SRs), credit scores (all retailers), bank
--    balances, monthly closings, and the new operational tables.
--  * accountant: bank balances, monthly closings, profit_summary, and
--    read-only EMI/promise/service data. No writes, no approvals.
--  * NOT widened: cost_price (products_for_caller stays admin-only),
--    dealer risk/blocks/AI state, backup/reset/restore, user access,
--    purchases, price claims, portal tokens, settings — all owner-only.
--  * bank_balances() is NARROWED: it previously answered any active
--    account; now admin/manager/accountant only (SRs lose bank totals).
-- EMI is a schedule over the retailer's existing due: paying an
-- installment records one ordinary retailer_payment, so due falls once.
-- Deploy together with the matching client. Idempotent: safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. Roles: extend the enum. New values are never referenced as enum
--    literals in this file (Postgres forbids using a just-added enum value
--    in the same transaction), so role checks below compare role::text.
--    manage_user_access() needs no change: its app_role parameter accepts
--    the new values once this migration commits, and its owner-only,
--    self-lockout and audit rules already cover them.
-- ---------------------------------------------------------------------------
ALTER TYPE public.app_role ADD VALUE IF NOT EXISTS 'manager';
ALTER TYPE public.app_role ADD VALUE IF NOT EXISTS 'accountant';

CREATE OR REPLACE FUNCTION public.has_role_text(_user_id uuid, _role text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_roles r
                  JOIN public.profiles p ON p.id = r.user_id
                 WHERE r.user_id = _user_id AND r.role::text = _role AND p.active);
$$;
CREATE OR REPLACE FUNCTION public.is_manager_or_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT public.has_role(auth.uid(),'admin') OR public.has_role_text(auth.uid(),'manager');
$$;
CREATE OR REPLACE FUNCTION public.is_accountant_or_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT public.has_role(auth.uid(),'admin') OR public.has_role_text(auth.uid(),'accountant');
$$;
REVOKE ALL ON FUNCTION public.has_role_text(uuid,text), public.is_manager_or_admin(),
  public.is_accountant_or_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role_text(uuid,text), public.is_manager_or_admin(),
  public.is_accountant_or_admin() TO authenticated;

-- Gate patches on existing functions: swap only the caller check, keep the
-- validated bodies byte-for-byte otherwise. The helper is dropped at the
-- end of this section; re-running finds the new gate already in place.
CREATE OR REPLACE FUNCTION public.patch_function_gate(_fn regprocedure, _old text, _new text)
RETURNS void LANGUAGE plpgsql SET search_path=public AS $$
DECLARE def text := pg_get_functiondef(_fn);
BEGIN
  IF position(_new IN def) > 0 THEN RETURN; END IF;
  IF position(_old IN def) = 0 THEN
    RAISE EXCEPTION 'Gate pattern not found in %', _fn;
  END IF;
  EXECUTE replace(def, _old, _new);
END $$;
REVOKE ALL ON FUNCTION public.patch_function_gate(regprocedure,text,text)
  FROM PUBLIC, anon, authenticated;

-- Manager decides approvals and executes what they trigger.
SELECT public.patch_function_gate('public.decide_workflow_request(uuid,boolean,text)',
  $q$IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;$q$,
  $q$IF NOT public.is_manager_or_admin() THEN RAISE EXCEPTION 'Admin only'; END IF;$q$);
SELECT public.patch_function_gate('public.finalize_workflow_request(uuid)',
  $q$if not public.has_role(auth.uid(),'admin') then raise exception 'Admin only'; end if;$q$,
  $q$if not public.is_manager_or_admin() then raise exception 'Admin only'; end if;$q$);
SELECT public.patch_function_gate('public.decide_credit_limit_exception(uuid,boolean,text)',
  $q$if not public.has_role(auth.uid(),'admin') then raise exception 'Admin only'; end if;$q$,
  $q$if not public.is_manager_or_admin() then raise exception 'Admin only'; end if;$q$);
SELECT public.patch_function_gate('public.issue_stock(uuid,jsonb,date,uuid)',
  $q$IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'admin only'; END IF;$q$,
  $q$IF NOT public.is_manager_or_admin() THEN RAISE EXCEPTION 'admin only'; END IF;$q$);
SELECT public.patch_function_gate('public.return_stock(uuid,jsonb,date,uuid)',
  $q$IF NOT (public.has_role(auth.uid(),'admin') OR _salesman = auth.uid()) THEN RAISE EXCEPTION 'forbidden'; END IF;$q$,
  $q$IF NOT (public.is_manager_or_admin() OR _salesman = auth.uid()) THEN RAISE EXCEPTION 'forbidden'; END IF;$q$);
SELECT public.patch_function_gate('public.record_deposit(uuid,numeric,text,text,date,uuid)',
  $q$IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Owner only'; END IF;$q$,
  $q$IF NOT public.is_manager_or_admin() THEN RAISE EXCEPTION 'Owner only'; END IF;$q$);
SELECT public.patch_function_gate('public.record_retailer_payment(uuid,numeric,text,text,date,uuid)',
  $q$IF NOT (public.has_role(me,'admin') OR r.salesman_id = me) THEN RAISE EXCEPTION 'Retailer not yours'; END IF;$q$,
  $q$IF NOT (public.is_manager_or_admin() OR r.salesman_id = me) THEN RAISE EXCEPTION 'Retailer not yours'; END IF;$q$);
SELECT public.patch_function_gate('public.holding_qty(uuid,uuid)',
  $q$auth.uid()=_salesman OR public.has_role(auth.uid(),'admin')$q$,
  $q$auth.uid()=_salesman OR public.is_manager_or_admin()$q$);
-- Manager sees all SRs in commission + all retailers in credit scores
-- (the is_admin variable there means "view all").
SELECT public.patch_function_gate('public.sr_commission_report(date)',
  $q$is_admin := public.has_role(auth.uid(),'admin');$q$,
  $q$is_admin := public.is_manager_or_admin();$q$);
SELECT public.patch_function_gate('public.retailer_credit_scores()',
  $q$is_admin := public.has_role(auth.uid(),'admin');$q$,
  $q$is_admin := public.is_manager_or_admin();$q$);
-- Bank balances: admin/manager/accountant (was any active account).
SELECT public.patch_function_gate('public.bank_balances()',
  $q$IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;$q$,
  $q$IF NOT (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant')) THEN
    RAISE EXCEPTION 'Admin, manager or accountant only';
  END IF;$q$);
-- Profit summary: admin/accountant, and SECURITY DEFINER so the
-- accountant's totals are not silently scoped to zero by caller RLS
-- (sales/expenses reads are admin-or-own). The role check inside is the
-- gate; cost aggregates stay owner/accountant-only.
SELECT public.patch_function_gate('public.profit_summary(date,date)',
  $q$IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Owner only'; END IF;$q$,
  $q$IF NOT public.is_accountant_or_admin() THEN RAISE EXCEPTION 'Owner only'; END IF;$q$);
ALTER FUNCTION public.profit_summary(date,date) SECURITY DEFINER;
DROP FUNCTION public.patch_function_gate(regprocedure,text,text);

-- Manager must see the queues it decides; accountant reads closings.
DROP POLICY IF EXISTS approval_requests_read ON public.approval_requests;
CREATE POLICY approval_requests_read ON public.approval_requests FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR salesman_id = auth.uid());
DROP POLICY IF EXISTS approval_events_read ON public.approval_events;
CREATE POLICY approval_events_read ON public.approval_events FOR SELECT TO authenticated
  USING (public.is_manager_or_admin()
         OR EXISTS (SELECT 1 FROM public.approval_requests r
                     WHERE r.id = request_id AND r.salesman_id = auth.uid()));
DROP POLICY IF EXISTS credit_limit_exceptions_read ON public.credit_limit_exceptions;
CREATE POLICY credit_limit_exceptions_read ON public.credit_limit_exceptions FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR salesman_id = auth.uid());
DROP POLICY IF EXISTS monthly_closings_admin_read ON public.monthly_closings;
CREATE POLICY monthly_closings_admin_read ON public.monthly_closings FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant'));

-- ---------------------------------------------------------------------------
-- 2. Promise-to-pay.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_promises (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id) ON DELETE CASCADE,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  promise_date date NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','kept','broken','cancelled')),
  note text NOT NULL DEFAULT '',
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_promises_due_idx
  ON public.payment_promises (promise_date) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS payment_promises_retailer_idx
  ON public.payment_promises (retailer_id, promise_date DESC);

ALTER TABLE public.payment_promises ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_promises FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payment_promises TO authenticated;
GRANT ALL ON public.payment_promises TO service_role;
DROP POLICY IF EXISTS payment_promises_read ON public.payment_promises;
CREATE POLICY payment_promises_read ON public.payment_promises FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant')
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid()));
DROP POLICY IF EXISTS payment_promises_insert ON public.payment_promises;
CREATE POLICY payment_promises_insert ON public.payment_promises FOR INSERT TO authenticated
  WITH CHECK (created_by = auth.uid()
    AND (public.is_manager_or_admin()
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid())));
DROP POLICY IF EXISTS payment_promises_update ON public.payment_promises;
CREATE POLICY payment_promises_update ON public.payment_promises FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin()
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid()))
  WITH CHECK (public.is_manager_or_admin()
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid()));
DROP POLICY IF EXISTS payment_promises_delete ON public.payment_promises;
CREATE POLICY payment_promises_delete ON public.payment_promises FOR DELETE TO authenticated
  USING (public.is_manager_or_admin()
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid()));

-- Overdue pending promises, caller-scoped like the table policies.
CREATE OR REPLACE FUNCTION public.promise_summary()
RETURNS TABLE(promise_id uuid, retailer_id uuid, retailer_name text,
              amount numeric, promise_date date, days_overdue integer, note text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  RETURN QUERY
  SELECT p.id, p.retailer_id, r.name, p.amount, p.promise_date,
         (today - p.promise_date)::integer, p.note
    FROM public.payment_promises p
    JOIN public.retailers r ON r.id = p.retailer_id
   WHERE p.status = 'pending' AND p.promise_date < today
     AND (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant')
          OR r.salesman_id = auth.uid())
   ORDER BY p.promise_date, r.name;
END $$;
REVOKE ALL ON FUNCTION public.promise_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.promise_summary() TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. EMI plans over existing due. Writes go through the RPCs only.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.emi_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id) ON DELETE CASCADE,
  total_amount numeric(12,2) NOT NULL CHECK (total_amount > 0),
  installments integer NOT NULL CHECK (installments > 0),
  start_date date NOT NULL,
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','completed','cancelled')),
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.emi_installments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES public.emi_plans(id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK (seq > 0),
  due_date date NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  paid_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','partial','paid')),
  payment_id uuid REFERENCES public.retailer_payments(id) ON DELETE SET NULL,
  UNIQUE (plan_id, seq)
);
CREATE INDEX IF NOT EXISTS emi_installments_due_idx
  ON public.emi_installments (due_date) WHERE status <> 'paid';
CREATE INDEX IF NOT EXISTS emi_plans_retailer_idx
  ON public.emi_plans (retailer_id, created_at DESC);

ALTER TABLE public.emi_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emi_installments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.emi_plans, public.emi_installments FROM PUBLIC, anon;
GRANT SELECT ON public.emi_plans, public.emi_installments TO authenticated;
GRANT ALL ON public.emi_plans, public.emi_installments TO service_role;
DROP POLICY IF EXISTS emi_plans_read ON public.emi_plans;
CREATE POLICY emi_plans_read ON public.emi_plans FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant')
         OR EXISTS (SELECT 1 FROM public.retailers r
                     WHERE r.id = retailer_id AND r.salesman_id = auth.uid()));
DROP POLICY IF EXISTS emi_installments_read ON public.emi_installments;
CREATE POLICY emi_installments_read ON public.emi_installments FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant')
         OR EXISTS (SELECT 1 FROM public.emi_plans p
                     JOIN public.retailers r ON r.id = p.retailer_id
                     WHERE p.id = plan_id AND r.salesman_id = auth.uid()));

-- Equal monthly split; the last installment absorbs rounding.
CREATE OR REPLACE FUNCTION public.create_emi_plan(
  _retailer uuid, _total numeric, _installments integer,
  _start_date date, _note text DEFAULT ''
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE r public.retailers%rowtype; pid uuid; base numeric; i integer;
        start_d date := coalesce(_start_date,(now() AT TIME ZONE 'Asia/Dhaka')::date);
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  SELECT * INTO r FROM public.retailers WHERE id = _retailer;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Retailer not found'; END IF;
  IF NOT (public.is_manager_or_admin() OR r.salesman_id = auth.uid()) THEN
    RAISE EXCEPTION 'Retailer not yours';
  END IF;
  IF coalesce(_total,0) <= 0 THEN RAISE EXCEPTION 'Positive amount required'; END IF;
  IF coalesce(_installments,0) <= 0 OR _installments > 60 THEN
    RAISE EXCEPTION 'Installments must be 1 to 60';
  END IF;
  INSERT INTO public.emi_plans(retailer_id,total_amount,installments,start_date,note,created_by)
  VALUES(_retailer,round(_total,2),_installments,start_d,coalesce(_note,''),auth.uid())
  RETURNING id INTO pid;
  base := round(_total / _installments, 2);
  FOR i IN 1.._installments LOOP
    INSERT INTO public.emi_installments(plan_id,seq,due_date,amount)
    VALUES(pid, i, (start_d + ((i-1) || ' months')::interval)::date,
           CASE WHEN i < _installments THEN base
                ELSE round(_total,2) - base * (_installments - 1) END);
  END LOOP;
  RETURN pid;
END $$;
REVOKE ALL ON FUNCTION public.create_emi_plan(uuid,numeric,integer,date,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_emi_plan(uuid,numeric,integer,date,text) TO authenticated;

-- Pays (part of) one installment through the ordinary retailer-payment
-- path, so the retailer's due falls exactly once. Returns payment id.
CREATE OR REPLACE FUNCTION public.pay_emi_installment(
  _installment uuid, _amount numeric, _method text DEFAULT 'cash'
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE inst public.emi_installments%rowtype; plan public.emi_plans%rowtype;
        r public.retailers%rowtype; pay_id uuid; remaining numeric;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  SELECT * INTO inst FROM public.emi_installments WHERE id = _installment FOR UPDATE;
  IF inst.id IS NULL THEN RAISE EXCEPTION 'Installment not found'; END IF;
  SELECT * INTO plan FROM public.emi_plans WHERE id = inst.plan_id FOR UPDATE;
  IF plan.status <> 'active' THEN RAISE EXCEPTION 'EMI plan is not active'; END IF;
  SELECT * INTO r FROM public.retailers WHERE id = plan.retailer_id;
  IF NOT (public.is_manager_or_admin() OR r.salesman_id = auth.uid()) THEN
    RAISE EXCEPTION 'Retailer not yours';
  END IF;
  remaining := inst.amount - inst.paid_amount;
  IF coalesce(_amount,0) <= 0 THEN RAISE EXCEPTION 'Positive amount required'; END IF;
  IF _amount > remaining THEN
    RAISE EXCEPTION 'Amount exceeds installment remaining %', remaining;
  END IF;
  pay_id := public.record_retailer_payment(plan.retailer_id, _amount,
    coalesce(nullif(_method,''),'cash'),
    'EMI কিস্তি ' || inst.seq::text || '/' || plan.installments::text,
    (now() AT TIME ZONE 'Asia/Dhaka')::date, NULL);
  UPDATE public.emi_installments
     SET paid_amount = paid_amount + _amount,
         status = CASE WHEN paid_amount + _amount >= amount THEN 'paid' ELSE 'partial' END,
         payment_id = pay_id
   WHERE id = _installment;
  IF NOT EXISTS (SELECT 1 FROM public.emi_installments
                  WHERE plan_id = plan.id AND status <> 'paid') THEN
    UPDATE public.emi_plans SET status = 'completed' WHERE id = plan.id;
  END IF;
  RETURN pay_id;
END $$;
REVOKE ALL ON FUNCTION public.pay_emi_installment(uuid,numeric,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay_emi_installment(uuid,numeric,text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Service / repair jobs.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.service_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  imei text,
  retailer_id uuid REFERENCES public.retailers(id) ON DELETE SET NULL,
  customer_name text NOT NULL DEFAULT '',
  customer_phone text NOT NULL DEFAULT '',
  device text NOT NULL DEFAULT '',
  problem text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','diagnosing','repairing','ready','delivered','cancelled')),
  estimated_cost numeric(12,2) CHECK (estimated_cost IS NULL OR estimated_cost >= 0),
  actual_cost numeric(12,2) CHECK (actual_cost IS NULL OR actual_cost >= 0),
  received_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_jobs_status_idx
  ON public.service_jobs (status, received_at DESC);
CREATE INDEX IF NOT EXISTS service_jobs_imei_idx ON public.service_jobs (imei);

-- Stamp/clear delivered_at with the status, however the row is written.
CREATE OR REPLACE FUNCTION public.stamp_service_delivered() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.status = 'delivered' THEN
    NEW.delivered_at := coalesce(NEW.delivered_at, now());
  ELSE
    NEW.delivered_at := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.stamp_service_delivered() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS service_jobs_delivered ON public.service_jobs;
CREATE TRIGGER service_jobs_delivered BEFORE INSERT OR UPDATE ON public.service_jobs
  FOR EACH ROW EXECUTE FUNCTION public.stamp_service_delivered();

ALTER TABLE public.service_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.service_jobs FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.service_jobs TO authenticated;
GRANT ALL ON public.service_jobs TO service_role;
DROP POLICY IF EXISTS service_jobs_read ON public.service_jobs;
CREATE POLICY service_jobs_read ON public.service_jobs FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR public.has_role_text(auth.uid(),'accountant')
         OR created_by = auth.uid());
DROP POLICY IF EXISTS service_jobs_insert ON public.service_jobs;
CREATE POLICY service_jobs_insert ON public.service_jobs FOR INSERT TO authenticated
  WITH CHECK (created_by = auth.uid());
DROP POLICY IF EXISTS service_jobs_update ON public.service_jobs;
CREATE POLICY service_jobs_update ON public.service_jobs FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin() OR created_by = auth.uid())
  WITH CHECK (public.is_manager_or_admin() OR created_by = auth.uid());
DROP POLICY IF EXISTS service_jobs_delete ON public.service_jobs;
CREATE POLICY service_jobs_delete ON public.service_jobs FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));

-- ---------------------------------------------------------------------------
-- 5. Product price history (admin read only; trigger-written).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.product_price_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  old_price numeric(12,2),
  new_price numeric(12,2),
  old_min_price numeric(12,2),
  new_min_price numeric(12,2),
  changed_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_price_history_product_idx
  ON public.product_price_history (product_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.capture_price_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NEW.price IS DISTINCT FROM OLD.price
     OR NEW.min_price IS DISTINCT FROM OLD.min_price THEN
    INSERT INTO public.product_price_history(
      product_id,old_price,new_price,old_min_price,new_min_price,changed_by)
    VALUES(NEW.id,OLD.price,NEW.price,OLD.min_price,NEW.min_price,auth.uid());
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.capture_price_history() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS products_price_history ON public.products;
CREATE TRIGGER products_price_history AFTER UPDATE OF price, min_price ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.capture_price_history();

ALTER TABLE public.product_price_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_price_history FROM PUBLIC, anon;
GRANT SELECT ON public.product_price_history TO authenticated;
GRANT ALL ON public.product_price_history TO service_role;
DROP POLICY IF EXISTS product_price_history_admin_read ON public.product_price_history;
CREATE POLICY product_price_history_admin_read ON public.product_price_history
  FOR SELECT TO authenticated USING (public.has_role(auth.uid(),'admin'));

-- ---------------------------------------------------------------------------
-- 6. Restrictive active-account policies + activity capture.
-- ---------------------------------------------------------------------------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payment_promises','emi_plans','emi_installments',
                           'service_jobs','product_price_history'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS active_account_required ON public.%I',t);
    EXECUTE format('CREATE POLICY active_account_required ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING (public.user_is_active(auth.uid())) WITH CHECK (public.user_is_active(auth.uid()))',t);
    EXECUTE format('DROP TRIGGER IF EXISTS capture_activity_history ON public.%I',t);
    EXECUTE format('CREATE TRIGGER capture_activity_history AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.capture_activity_history()',t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Backup coverage for the new tables (0031 definitions, extended).
--    Restore order: price history after products; promises/EMI/service
--    after retailers (+ payments for emi_installments.payment_id).
--    Older backups without the new keys still restore.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.business_snapshot() RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
SELECT jsonb_build_object('products',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM products t),'retailers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailers t),'imei_units',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM imei_units t),'sales',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sales t),'stock_movements',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM stock_movements t),'retailer_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_payments t),'deposits',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM deposits t),'dealer_blocks',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_blocks t),'dealer_risk_assessments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_risk_assessments t),'suppliers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM suppliers t),'purchases',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM purchases t),'supplier_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM supplier_payments t),'expenses',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM expenses t),'retailer_returns',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_returns t),'product_brands',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_brands t),'product_models',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_models t),'business_profile',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM business_profile t),'approval_requests',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_requests t),'approval_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_events t),'credit_limit_exceptions',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exceptions t),'credit_limit_exception_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exception_events t),'dealer_ai_access',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM dealer_ai_access t),'sr_commission_rules',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sr_commission_rules t),'sr_targets',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sr_targets t),'warranty_claims',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM warranty_claims t),'cheques',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM cheques t),'branches',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM branches t),'bank_accounts',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM bank_accounts t),'monthly_closings',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM monthly_closings t),'attendance',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM attendance t),'retailer_visits',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_visits t),'price_protection_claims',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM price_protection_claims t),'payment_promises',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM payment_promises t),'emi_plans',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM emi_plans t),'emi_installments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM emi_installments t),'service_jobs',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM service_jobs t),'product_price_history',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_price_history t)); $$;

CREATE OR REPLACE FUNCTION public.export_business_data() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; bid uuid; BEGIN
IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Owner only'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access,sr_commission_rules,sr_targets,warranty_claims,cheques,branches,bank_accounts,monthly_closings,attendance,retailer_visits,price_protection_claims,payment_promises,emi_plans,emi_installments,service_jobs,product_price_history IN SHARE MODE;
snap:=public.business_snapshot(); IF octet_length(snap::text)>20971520 THEN RAISE EXCEPTION 'Use Cloud export for data larger than 20 MB'; END IF;
INSERT INTO business_exports(actor,snapshot) VALUES(auth.uid(),snap) RETURNING id INTO bid;
RETURN jsonb_build_object('format','firoza-business-data','version',1,'source',bid,'exported_at',now(),'tables',snap); END; $$;
REVOKE ALL ON FUNCTION public.export_business_data() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.export_business_data() TO authenticated;

CREATE OR REPLACE FUNCTION public.reset_business_data(_confirmation text,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESET FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access,sr_commission_rules,sr_targets,warranty_claims,cheques,branches,bank_accounts,monthly_closings,attendance,retailer_visits,price_protection_claims,payment_promises,emi_plans,emi_installments,service_jobs,product_price_history IN ACCESS EXCLUSIVE MODE;
SELECT snapshot INTO snap FROM business_exports WHERE id=_backup_id AND actor=auth.uid() AND created_at>now()-interval '30 minutes';
IF snap IS NULL OR snap IS DISTINCT FROM public.business_snapshot() THEN RAISE EXCEPTION 'Download a fresh backup first; data may have changed'; END IF;
DELETE FROM emi_installments WHERE id IS NOT NULL; DELETE FROM emi_plans WHERE id IS NOT NULL; DELETE FROM payment_promises WHERE id IS NOT NULL; DELETE FROM service_jobs WHERE id IS NOT NULL; DELETE FROM product_price_history WHERE id IS NOT NULL;
DELETE FROM retailer_visits WHERE id IS NOT NULL; DELETE FROM attendance WHERE id IS NOT NULL; DELETE FROM price_protection_claims WHERE id IS NOT NULL; DELETE FROM monthly_closings WHERE id IS NOT NULL;
DELETE FROM cheques WHERE id IS NOT NULL; DELETE FROM warranty_claims WHERE id IS NOT NULL; DELETE FROM sr_targets WHERE id IS NOT NULL; DELETE FROM sr_commission_rules WHERE id IS NOT NULL;
DELETE FROM credit_limit_exception_events WHERE id IS NOT NULL; DELETE FROM credit_limit_exceptions WHERE id IS NOT NULL; DELETE FROM approval_events WHERE id IS NOT NULL; DELETE FROM approval_requests WHERE id IS NOT NULL;
DELETE FROM dealer_risk_assessments WHERE retailer_id IS NOT NULL; DELETE FROM dealer_blocks WHERE retailer_id IS NOT NULL; DELETE FROM retailer_returns WHERE id IS NOT NULL; DELETE FROM supplier_payments WHERE id IS NOT NULL; DELETE FROM expenses WHERE id IS NOT NULL;
DELETE FROM stock_movements WHERE id IS NOT NULL; DELETE FROM retailer_payments WHERE id IS NOT NULL; DELETE FROM deposits WHERE id IS NOT NULL; DELETE FROM sales WHERE id IS NOT NULL; DELETE FROM imei_units WHERE id IS NOT NULL; DELETE FROM purchases WHERE id IS NOT NULL; DELETE FROM retailers WHERE id IS NOT NULL; DELETE FROM products WHERE id IS NOT NULL; DELETE FROM suppliers WHERE id IS NOT NULL;
DELETE FROM product_models WHERE id IS NOT NULL; DELETE FROM product_brands WHERE id IS NOT NULL; DELETE FROM dealer_ai_access WHERE id IS NOT NULL;
DELETE FROM bank_accounts WHERE id IS NOT NULL;
UPDATE profiles SET branch_id=NULL WHERE branch_id IS NOT NULL;
DELETE FROM branches WHERE id IS NOT NULL;
INSERT INTO branches(name) VALUES('প্রধান শাখা');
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
-- Branches/bank accounts first (retailers and money rows reference them).
-- Reset seeded a fresh প্রধান শাখা; replace it when the backup has branches,
-- keep the seed for older backups without the key.
IF saved ? 'branches' THEN
  DELETE FROM branches WHERE id IS NOT NULL;
  INSERT INTO branches SELECT * FROM jsonb_populate_recordset(NULL::public.branches,saved->'branches');
  IF NOT EXISTS (SELECT 1 FROM branches) THEN INSERT INTO branches(name) VALUES('প্রধান শাখা'); END IF;
END IF;
INSERT INTO bank_accounts SELECT * FROM jsonb_populate_recordset(NULL::public.bank_accounts,coalesce(saved->'bank_accounts','[]'));
INSERT INTO product_brands SELECT * FROM jsonb_populate_recordset(NULL::public.product_brands,coalesce(saved->'product_brands','[]'));
INSERT INTO product_models SELECT * FROM jsonb_populate_recordset(NULL::public.product_models,coalesce(saved->'product_models','[]'));
INSERT INTO suppliers SELECT * FROM jsonb_populate_recordset(NULL::public.suppliers,saved->'suppliers');
INSERT INTO purchases SELECT * FROM jsonb_populate_recordset(NULL::public.purchases,saved->'purchases');
INSERT INTO products SELECT * FROM jsonb_populate_recordset(NULL::public.products,
  CASE WHEN saved ? 'product_brands' THEN saved->'products'
       ELSE (SELECT coalesce(jsonb_agg(elem || '{"brand_id":null,"model_id":null}'::jsonb),'[]') FROM jsonb_array_elements(saved->'products') elem) END);
-- Commission rules/targets after catalog+products (FKs); profiles survive reset.
INSERT INTO product_price_history SELECT * FROM jsonb_populate_recordset(NULL::public.product_price_history,coalesce(saved->'product_price_history','[]'));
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
INSERT INTO attendance SELECT * FROM jsonb_populate_recordset(NULL::public.attendance,coalesce(saved->'attendance','[]'));
INSERT INTO retailer_visits SELECT * FROM jsonb_populate_recordset(NULL::public.retailer_visits,coalesce(saved->'retailer_visits','[]'));
INSERT INTO price_protection_claims SELECT * FROM jsonb_populate_recordset(NULL::public.price_protection_claims,coalesce(saved->'price_protection_claims','[]'));
INSERT INTO monthly_closings SELECT * FROM jsonb_populate_recordset(NULL::public.monthly_closings,coalesce(saved->'monthly_closings','[]'));
INSERT INTO payment_promises SELECT * FROM jsonb_populate_recordset(NULL::public.payment_promises,coalesce(saved->'payment_promises','[]'));
INSERT INTO emi_plans SELECT * FROM jsonb_populate_recordset(NULL::public.emi_plans,coalesce(saved->'emi_plans','[]'));
INSERT INTO emi_installments SELECT * FROM jsonb_populate_recordset(NULL::public.emi_installments,coalesce(saved->'emi_installments','[]'));
INSERT INTO service_jobs SELECT * FROM jsonb_populate_recordset(NULL::public.service_jobs,coalesce(saved->'service_jobs','[]'));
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
