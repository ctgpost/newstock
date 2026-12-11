-- 0031: Phase-3 features — branches foundation, bank accounts + monthly
-- closing, SR attendance/retailer visits, rule-based retailer credit score,
-- brand price-protection claims, retailer portal statement tokens, private
-- proof-photo storage bucket, and backup coverage for the new tables.
--  * Branches are an assignment/reporting foundation only: stock stays in
--    the single warehouse for now, profiles/retailers just carry branch_id.
--  * Bank balances count only rows explicitly linked via bank_account_id
--    (added to deposits/retailer_payments/supplier_payments/expenses);
--    unlinked historic rows never guess an account.
--  * Monthly closing is a snapshot/report only — it does NOT lock
--    transactions in the closed month.
--  * Portal tokens are stored only as sha256 hashes (core sha256(), no
--    pgcrypto dependency), returned in plaintext exactly once, and are
--    deliberately excluded from backups and activity history (secrets).
--    portal_statement() is the only anon-callable function and exposes
--    just that retailer's own statement.
-- Deploy together with the matching client. Idempotent: safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. Branches foundation.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  address text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.branches(name)
SELECT 'প্রধান শাখা' WHERE NOT EXISTS (SELECT 1 FROM public.branches);

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL;
ALTER TABLE public.retailers ADD COLUMN IF NOT EXISTS branch_id uuid REFERENCES public.branches(id) ON DELETE SET NULL;

ALTER TABLE public.branches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.branches FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.branches TO authenticated;
GRANT ALL ON public.branches TO service_role;
DROP POLICY IF EXISTS branches_read ON public.branches;
CREATE POLICY branches_read ON public.branches FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS branches_admin_insert ON public.branches;
CREATE POLICY branches_admin_insert ON public.branches FOR INSERT TO authenticated
  WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS branches_admin_update ON public.branches;
CREATE POLICY branches_admin_update ON public.branches FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(),'admin')) WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS branches_admin_delete ON public.branches;
CREATE POLICY branches_admin_delete ON public.branches FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));

-- ---------------------------------------------------------------------------
-- 2. Bank accounts, linked money rows, balances, monthly closing.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  bank_name text NOT NULL DEFAULT '',
  account_no text NOT NULL DEFAULT '',
  opening_balance numeric(12,2) NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.deposits ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES public.bank_accounts(id) ON DELETE SET NULL;
ALTER TABLE public.retailer_payments ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES public.bank_accounts(id) ON DELETE SET NULL;
ALTER TABLE public.supplier_payments ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES public.bank_accounts(id) ON DELETE SET NULL;
ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES public.bank_accounts(id) ON DELETE SET NULL;

ALTER TABLE public.bank_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bank_accounts FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bank_accounts TO authenticated;
GRANT ALL ON public.bank_accounts TO service_role;
DROP POLICY IF EXISTS bank_accounts_read ON public.bank_accounts;
CREATE POLICY bank_accounts_read ON public.bank_accounts FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS bank_accounts_admin_insert ON public.bank_accounts;
CREATE POLICY bank_accounts_admin_insert ON public.bank_accounts FOR INSERT TO authenticated
  WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS bank_accounts_admin_update ON public.bank_accounts;
CREATE POLICY bank_accounts_admin_update ON public.bank_accounts FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(),'admin')) WITH CHECK (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS bank_accounts_admin_delete ON public.bank_accounts;
CREATE POLICY bank_accounts_admin_delete ON public.bank_accounts FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));

-- Balance = opening + linked deposits + linked retailer payments
--           - linked supplier payments - linked expenses.
CREATE OR REPLACE FUNCTION public.bank_balances()
RETURNS TABLE(bank_account_id uuid, name text, bank_name text, account_no text,
              opening_balance numeric, total_in numeric, total_out numeric, balance numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  RETURN QUERY
  SELECT b.id, b.name, b.bank_name, b.account_no, b.opening_balance,
    round(coalesce((SELECT sum(amount) FROM public.deposits d WHERE d.bank_account_id=b.id),0)
        + coalesce((SELECT sum(amount) FROM public.retailer_payments p WHERE p.bank_account_id=b.id),0),2),
    round(coalesce((SELECT sum(amount) FROM public.supplier_payments s WHERE s.bank_account_id=b.id),0)
        + coalesce((SELECT sum(amount) FROM public.expenses e WHERE e.bank_account_id=b.id),0),2),
    round(b.opening_balance
        + coalesce((SELECT sum(amount) FROM public.deposits d WHERE d.bank_account_id=b.id),0)
        + coalesce((SELECT sum(amount) FROM public.retailer_payments p WHERE p.bank_account_id=b.id),0)
        - coalesce((SELECT sum(amount) FROM public.supplier_payments s WHERE s.bank_account_id=b.id),0)
        - coalesce((SELECT sum(amount) FROM public.expenses e WHERE e.bank_account_id=b.id),0),2)
    FROM public.bank_accounts b WHERE b.active ORDER BY b.name, b.id;
END $$;
REVOKE ALL ON FUNCTION public.bank_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bank_balances() TO authenticated;

CREATE TABLE IF NOT EXISTS public.monthly_closings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  month date NOT NULL UNIQUE CHECK (extract(day FROM month) = 1),
  summary jsonb NOT NULL,
  closed_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  closed_at timestamptz NOT NULL DEFAULT now(),
  note text NOT NULL DEFAULT ''
);
ALTER TABLE public.monthly_closings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.monthly_closings FROM PUBLIC, anon;
GRANT SELECT ON public.monthly_closings TO authenticated;
GRANT ALL ON public.monthly_closings TO service_role;
DROP POLICY IF EXISTS monthly_closings_admin_read ON public.monthly_closings;
CREATE POLICY monthly_closings_admin_read ON public.monthly_closings FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin'));

-- Snapshot/report only: closing a month does NOT lock its transactions.
-- collections = cash taken at sale (sales.paid) + later retailer payments.
-- net = collections - supplier payments - expenses.
CREATE OR REPLACE FUNCTION public.close_month(_month date, _note text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE m date := date_trunc('month', coalesce(_month,(now() AT TIME ZONE 'Asia/Dhaka')::date))::date;
        s jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF EXISTS (SELECT 1 FROM public.monthly_closings WHERE month = m) THEN
    RAISE EXCEPTION 'Month already closed';
  END IF;
  s := jsonb_build_object(
    'month', m,
    'sales_total', coalesce((SELECT sum(total) FROM public.sales WHERE txn_date>=m AND txn_date<m+interval '1 month'),0),
    'sales_count', (SELECT count(*) FROM public.sales WHERE txn_date>=m AND txn_date<m+interval '1 month'),
    'returns_total', coalesce((SELECT sum(total) FROM public.retailer_returns WHERE txn_date>=m AND txn_date<m+interval '1 month'),0),
    'collections', coalesce((SELECT sum(paid) FROM public.sales WHERE txn_date>=m AND txn_date<m+interval '1 month'),0)
                 + coalesce((SELECT sum(amount) FROM public.retailer_payments WHERE txn_date>=m AND txn_date<m+interval '1 month'),0),
    'deposits_total', coalesce((SELECT sum(amount) FROM public.deposits WHERE txn_date>=m AND txn_date<m+interval '1 month'),0),
    'purchases_total', coalesce((SELECT sum(total) FROM public.purchases WHERE txn_date>=m AND txn_date<m+interval '1 month'),0),
    'supplier_payments_total', coalesce((SELECT sum(amount) FROM public.supplier_payments WHERE txn_date>=m AND txn_date<m+interval '1 month'),0),
    'expenses_total', coalesce((SELECT sum(amount) FROM public.expenses WHERE txn_date>=m AND txn_date<m+interval '1 month'),0));
  s := s || jsonb_build_object('net',
    (s->>'collections')::numeric - (s->>'supplier_payments_total')::numeric - (s->>'expenses_total')::numeric);
  INSERT INTO public.monthly_closings(month,summary,closed_by,note)
  VALUES(m,s,auth.uid(),coalesce(_note,''));
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.close_month(date,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_month(date,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.reopen_month(_month date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE m date := date_trunc('month', coalesce(_month,(now() AT TIME ZONE 'Asia/Dhaka')::date))::date;
BEGIN
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  DELETE FROM public.monthly_closings WHERE month = m;
  IF NOT FOUND THEN RAISE EXCEPTION 'Month is not closed'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.reopen_month(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reopen_month(date) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. SR attendance + retailer visits (photo/signature proof URLs).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  salesman_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  date date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Dhaka')::date),
  check_in timestamptz NOT NULL DEFAULT now(),
  check_out timestamptz,
  lat numeric,
  lng numeric,
  UNIQUE (salesman_id, date)
);
CREATE TABLE IF NOT EXISTS public.retailer_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  salesman_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE DEFAULT auth.uid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id) ON DELETE CASCADE,
  visited_at timestamptz NOT NULL DEFAULT now(),
  lat numeric,
  lng numeric,
  note text NOT NULL DEFAULT '',
  photo_url text,
  signature_url text
);
CREATE INDEX IF NOT EXISTS retailer_visits_sr_idx ON public.retailer_visits (salesman_id, visited_at DESC);
CREATE INDEX IF NOT EXISTS retailer_visits_retailer_idx ON public.retailer_visits (retailer_id, visited_at DESC);

ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_visits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance, public.retailer_visits FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.attendance, public.retailer_visits TO authenticated;
GRANT ALL ON public.attendance, public.retailer_visits TO service_role;
DROP POLICY IF EXISTS attendance_read ON public.attendance;
CREATE POLICY attendance_read ON public.attendance FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid());
DROP POLICY IF EXISTS attendance_insert ON public.attendance;
CREATE POLICY attendance_insert ON public.attendance FOR INSERT TO authenticated
  WITH CHECK (salesman_id = auth.uid());
DROP POLICY IF EXISTS attendance_update ON public.attendance;
CREATE POLICY attendance_update ON public.attendance FOR UPDATE TO authenticated
  USING (salesman_id = auth.uid()) WITH CHECK (salesman_id = auth.uid());
DROP POLICY IF EXISTS attendance_admin_delete ON public.attendance;
CREATE POLICY attendance_admin_delete ON public.attendance FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin'));
DROP POLICY IF EXISTS retailer_visits_read ON public.retailer_visits;
CREATE POLICY retailer_visits_read ON public.retailer_visits FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid());
DROP POLICY IF EXISTS retailer_visits_insert ON public.retailer_visits;
CREATE POLICY retailer_visits_insert ON public.retailer_visits FOR INSERT TO authenticated
  WITH CHECK (salesman_id = auth.uid());
DROP POLICY IF EXISTS retailer_visits_update ON public.retailer_visits;
CREATE POLICY retailer_visits_update ON public.retailer_visits FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid())
  WITH CHECK (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid());
DROP POLICY IF EXISTS retailer_visits_delete ON public.retailer_visits;
CREATE POLICY retailer_visits_delete ON public.retailer_visits FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR salesman_id = auth.uid());

-- Idempotent per Dhaka day: a second check-in returns today's row.
CREATE OR REPLACE FUNCTION public.attendance_check_in(_lat numeric DEFAULT NULL, _lng numeric DEFAULT NULL)
RETURNS public.attendance LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE a public.attendance%rowtype;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  INSERT INTO public.attendance(salesman_id,lat,lng) VALUES(auth.uid(),_lat,_lng)
  ON CONFLICT (salesman_id,date) DO UPDATE SET lat=coalesce(EXCLUDED.lat,public.attendance.lat),
    lng=coalesce(EXCLUDED.lng,public.attendance.lng)
  RETURNING * INTO a;
  RETURN a;
END $$;
REVOKE ALL ON FUNCTION public.attendance_check_in(numeric,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_check_in(numeric,numeric) TO authenticated;

CREATE OR REPLACE FUNCTION public.attendance_check_out()
RETURNS public.attendance LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE a public.attendance%rowtype;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  UPDATE public.attendance SET check_out = coalesce(check_out, now())
   WHERE salesman_id = auth.uid() AND date = (now() AT TIME ZONE 'Asia/Dhaka')::date
  RETURNING * INTO a;
  IF a.id IS NULL THEN RAISE EXCEPTION 'No check-in today'; END IF;
  RETURN a;
END $$;
REVOKE ALL ON FUNCTION public.attendance_check_out() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_check_out() TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Rule-based retailer credit score (no AI, own history only).
--    payment ratio 50 + overdue age 20 + due-vs-limit 15 + tenure 15
--    - 10 per bounced cheque (max -20), clamped 0..100.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.retailer_credit_scores()
RETURNS TABLE(retailer_id uuid, name text, score integer, grade text,
              due numeric, overdue_days integer, total_purchases numeric,
              total_paid numeric, payment_ratio numeric, reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE is_admin boolean; today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'Active authenticated account required';
  END IF;
  is_admin := public.has_role(auth.uid(),'admin');
  RETURN QUERY
  WITH base AS (
    SELECT r.id, r.name, r.credit_limit, r.due_days, r.created_at,
      coalesce((SELECT sum(total) FROM public.sales s WHERE s.retailer_id=r.id),0) AS purchases,
      coalesce((SELECT sum(paid) FROM public.sales s WHERE s.retailer_id=r.id),0)
        + coalesce((SELECT sum(amount) FROM public.retailer_payments p WHERE p.retailer_id=r.id),0) AS paid,
      coalesce((SELECT sum(total) FROM public.retailer_returns rr WHERE rr.retailer_id=r.id),0) AS returns,
      -- Oldest still-unpaid invoice, FIFO: walk sales newest-first until
      -- the cumulative unpaid covers the current due.
      (SELECT x.txn_date FROM (
         SELECT s.txn_date,
                sum(s.total - s.paid) OVER (ORDER BY s.txn_date DESC, s.created_at DESC, s.id DESC) AS cum_unpaid,
                coalesce((SELECT sum(s2.total-s2.paid) FROM public.sales s2 WHERE s2.retailer_id=r.id),0)
                  - coalesce((SELECT sum(p2.amount) FROM public.retailer_payments p2 WHERE p2.retailer_id=r.id),0)
                  - coalesce((SELECT sum(rr2.total) FROM public.retailer_returns rr2 WHERE rr2.retailer_id=r.id),0) AS due_now
           FROM public.sales s WHERE s.retailer_id=r.id) x
        WHERE x.cum_unpaid >= x.due_now AND x.due_now > 0
        ORDER BY x.txn_date DESC LIMIT 1) AS first_sale,
      (SELECT count(*) FROM public.cheques c WHERE c.retailer_id=r.id AND c.status='bounced') AS bounces
      FROM public.retailers r
     WHERE is_admin OR r.salesman_id = auth.uid()
  ), calc AS (
    SELECT b.*,
      round(b.purchases - b.paid - b.returns,2) AS due_amt,
      CASE WHEN b.purchases > 0 THEN least(1, b.paid / b.purchases) ELSE 1 END AS ratio,
      CASE WHEN b.purchases - b.paid - b.returns > 0 AND b.first_sale IS NOT NULL
           THEN greatest(0, today - b.first_sale - b.due_days) ELSE 0 END AS overdue
      FROM base b
  ), scored AS (
    SELECT c.*,
      greatest(0, least(100, round(
          c.ratio * 50
        + CASE WHEN c.overdue = 0 THEN 20 ELSE greatest(0, 20 - c.overdue * 20.0/90) END
        + CASE WHEN c.credit_limit IS NULL OR c.credit_limit = 0 THEN 7
               WHEN c.due_amt <= 0 THEN 15
               ELSE greatest(0, 15 * (1 - c.due_amt / c.credit_limit)) END
        + least(15, greatest(0, extract(epoch FROM (now() - c.created_at)) / 86400 / 30))
        - least(20, c.bounces * 10)
      )))::integer AS sc
      FROM calc c
  )
  SELECT s.id, s.name, s.sc,
    CASE WHEN s.sc >= 70 THEN 'ভালো' WHEN s.sc >= 45 THEN 'মাঝারি' ELSE 'ঝুঁকিপূর্ণ' END,
    s.due_amt, s.overdue, round(s.purchases,2), round(s.paid,2), round(s.ratio,4),
    'পরিশোধের হার ' || round(s.ratio*100)::text || '%'
      || CASE WHEN s.overdue > 0 THEN ', বাকি ' || s.overdue::text || ' দিন মেয়াদোত্তীর্ণ' ELSE ', মেয়াদোত্তীর্ণ বাকি নেই' END
      || CASE WHEN s.bounces > 0 THEN ', ' || s.bounces::text || 'টি চেক বাউন্স' ELSE '' END
      || CASE WHEN s.credit_limit IS NOT NULL AND s.credit_limit > 0 AND s.due_amt > s.credit_limit
              THEN ', ক্রেডিট সীমা ছাড়িয়েছে' ELSE '' END
    FROM scored s ORDER BY s.sc DESC, s.name;
END $$;
REVOKE ALL ON FUNCTION public.retailer_credit_scores() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_credit_scores() TO authenticated;

-- ---------------------------------------------------------------------------
-- 5. Brand price-protection claims (admin only).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.price_protection_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id uuid NOT NULL REFERENCES public.product_brands(id),
  product_id uuid REFERENCES public.products(id) ON DELETE SET NULL,
  old_price numeric(12,2) NOT NULL CHECK (old_price >= 0),
  new_price numeric(12,2) NOT NULL CHECK (new_price >= 0),
  qty integer NOT NULL CHECK (qty > 0),
  claim_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (claim_amount >= 0),
  stock_date date,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','submitted','approved','rejected','paid')),
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT price_protection_claims_price_drop CHECK (old_price > new_price)
);
-- Keep claim_amount consistent however the row is written.
CREATE OR REPLACE FUNCTION public.stamp_price_claim_amount() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  NEW.claim_amount := round((NEW.old_price - NEW.new_price) * NEW.qty, 2);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.stamp_price_claim_amount() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS price_protection_claims_amount ON public.price_protection_claims;
CREATE TRIGGER price_protection_claims_amount BEFORE INSERT OR UPDATE ON public.price_protection_claims
  FOR EACH ROW EXECUTE FUNCTION public.stamp_price_claim_amount();

ALTER TABLE public.price_protection_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.price_protection_claims FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.price_protection_claims TO authenticated;
GRANT ALL ON public.price_protection_claims TO service_role;
DROP POLICY IF EXISTS price_protection_claims_admin ON public.price_protection_claims;
CREATE POLICY price_protection_claims_admin ON public.price_protection_claims FOR ALL TO authenticated
  USING (public.has_role(auth.uid(),'admin')) WITH CHECK (public.has_role(auth.uid(),'admin'));

CREATE OR REPLACE FUNCTION public.create_price_claim(
  _brand uuid,_product uuid,_old numeric,_new numeric,_qty integer,
  _stock_date date DEFAULT NULL,_notes text DEFAULT ''
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE cid uuid;
BEGIN
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF coalesce(_old,0) <= coalesce(_new,-1) THEN
    RAISE EXCEPTION 'Old price must be higher than new price';
  END IF;
  IF coalesce(_qty,0) <= 0 THEN RAISE EXCEPTION 'Positive quantity required'; END IF;
  INSERT INTO public.price_protection_claims(brand_id,product_id,old_price,new_price,qty,stock_date,notes,created_by)
  VALUES(_brand,_product,_old,_new,_qty,_stock_date,coalesce(_notes,''),auth.uid())
  RETURNING id INTO cid;
  RETURN cid;
END $$;
REVOKE ALL ON FUNCTION public.create_price_claim(uuid,uuid,numeric,numeric,integer,date,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_price_claim(uuid,uuid,numeric,numeric,integer,date,text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. Retailer portal tokens. Hash-only storage, plaintext returned once,
--    no direct table access for anyone (RPC only), never in backups or
--    activity history.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.retailer_portal_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  retailer_id uuid NOT NULL REFERENCES public.retailers(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS retailer_portal_tokens_retailer_idx
  ON public.retailer_portal_tokens (retailer_id) WHERE active;
ALTER TABLE public.retailer_portal_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retailer_portal_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.retailer_portal_tokens TO service_role;
-- No policies on purpose: even admin reads go through the RPCs below.

CREATE OR REPLACE FUNCTION public.create_portal_token(_retailer uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE tok text;
BEGIN
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.retailers WHERE id = _retailer) THEN
    RAISE EXCEPTION 'Retailer not found';
  END IF;
  -- One live token per retailer: issuing a new one revokes the old.
  UPDATE public.retailer_portal_tokens SET active=false
   WHERE retailer_id = _retailer AND active;
  tok := replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-','');
  INSERT INTO public.retailer_portal_tokens(retailer_id,token_hash,created_by)
  VALUES(_retailer, encode(sha256(convert_to(tok,'UTF8')),'hex'), auth.uid());
  RETURN tok;
END $$;
REVOKE ALL ON FUNCTION public.create_portal_token(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_portal_token(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.revoke_portal_token(_retailer uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin only'; END IF;
  UPDATE public.retailer_portal_tokens SET active=false
   WHERE retailer_id = _retailer AND active;
END $$;
REVOKE ALL ON FUNCTION public.revoke_portal_token(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_portal_token(uuid) TO authenticated;

-- The only anon-callable function: a retailer sees their own statement.
CREATE OR REPLACE FUNCTION public.portal_statement(_token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE t public.retailer_portal_tokens%rowtype; r public.retailers%rowtype;
BEGIN
  IF length(trim(coalesce(_token,''))) < 32 THEN RAISE EXCEPTION 'Invalid portal link'; END IF;
  SELECT * INTO t FROM public.retailer_portal_tokens
   WHERE token_hash = encode(sha256(convert_to(trim(_token),'UTF8')),'hex') AND active;
  IF t.id IS NULL THEN RAISE EXCEPTION 'Invalid portal link'; END IF;
  SELECT * INTO r FROM public.retailers WHERE id = t.retailer_id;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Invalid portal link'; END IF;
  UPDATE public.retailer_portal_tokens SET last_used_at = now() WHERE id = t.id;
  RETURN jsonb_build_object(
    'business_name', coalesce((SELECT nullif(name,'') FROM public.business_profile WHERE id), 'FIROZA ENTERPRISE'),
    'retailer_name', r.name,
    'due', round(coalesce((SELECT sum(total-paid) FROM public.sales WHERE retailer_id=r.id),0)
               - coalesce((SELECT sum(amount) FROM public.retailer_payments WHERE retailer_id=r.id),0)
               - coalesce((SELECT sum(total) FROM public.retailer_returns WHERE retailer_id=r.id),0),2),
    'total_purchases', coalesce((SELECT sum(total) FROM public.sales WHERE retailer_id=r.id),0),
    'total_paid', coalesce((SELECT sum(paid) FROM public.sales WHERE retailer_id=r.id),0)
                + coalesce((SELECT sum(amount) FROM public.retailer_payments WHERE retailer_id=r.id),0),
    'recent_sales', coalesce((SELECT jsonb_agg(x ORDER BY x.txn_date DESC) FROM (
        SELECT invoice_no, txn_date, total, paid FROM public.sales
         WHERE retailer_id=r.id ORDER BY txn_date DESC, created_at DESC LIMIT 20) x),'[]'::jsonb),
    'recent_payments', coalesce((SELECT jsonb_agg(x ORDER BY x.txn_date DESC) FROM (
        SELECT receipt_no, txn_date, amount, method FROM public.retailer_payments
         WHERE retailer_id=r.id ORDER BY txn_date DESC, created_at DESC LIMIT 20) x),'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.portal_statement(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.portal_statement(text) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7. Private 'proofs' storage bucket (delivery photo / signature).
--    Guarded: PGlite and non-Supabase Postgres have no storage schema.
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'storage')
     AND to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $q$INSERT INTO storage.buckets(id,name,public) VALUES('proofs','proofs',false)
              ON CONFLICT (id) DO NOTHING$q$;
    IF to_regclass('storage.objects') IS NOT NULL THEN
      EXECUTE 'DROP POLICY IF EXISTS proofs_own_insert ON storage.objects';
      EXECUTE $q$CREATE POLICY proofs_own_insert ON storage.objects FOR INSERT TO authenticated
        WITH CHECK (bucket_id='proofs' AND (storage.foldername(name))[1] = auth.uid()::text)$q$;
      EXECUTE 'DROP POLICY IF EXISTS proofs_own_read ON storage.objects';
      EXECUTE $q$CREATE POLICY proofs_own_read ON storage.objects FOR SELECT TO authenticated
        USING (bucket_id='proofs' AND ((storage.foldername(name))[1] = auth.uid()::text
               OR public.has_role(auth.uid(),'admin')))$q$;
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 8. Restrictive active-account policies + activity capture.
--    retailer_portal_tokens is deliberately excluded from activity history
--    (token hashes are secrets) and already has no authenticated access.
-- ---------------------------------------------------------------------------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['branches','bank_accounts','monthly_closings',
                           'attendance','retailer_visits','price_protection_claims'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS active_account_required ON public.%I',t);
    EXECUTE format('CREATE POLICY active_account_required ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING (public.user_is_active(auth.uid())) WITH CHECK (public.user_is_active(auth.uid()))',t);
    EXECUTE format('DROP TRIGGER IF EXISTS capture_activity_history ON public.%I',t);
    EXECUTE format('CREATE TRIGGER capture_activity_history AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.capture_activity_history()',t);
  END LOOP;
END $$;
-- ---------------------------------------------------------------------------
-- 9. Backup coverage for the new tables (0030 definitions, extended).
--    retailer_portal_tokens is deliberately NOT backed up (secrets: a
--    restored installation must issue fresh portal links). profiles are
--    not business data, so profile branch assignments do not survive a
--    reset/restore; retailer branch_id does (branches restore first).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.business_snapshot() RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
SELECT jsonb_build_object('products',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM products t),'retailers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailers t),'imei_units',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM imei_units t),'sales',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sales t),'stock_movements',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM stock_movements t),'retailer_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_payments t),'deposits',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM deposits t),'dealer_blocks',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_blocks t),'dealer_risk_assessments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY retailer_id),'[]') FROM dealer_risk_assessments t),'suppliers',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM suppliers t),'purchases',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM purchases t),'supplier_payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM supplier_payments t),'expenses',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM expenses t),'retailer_returns',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_returns t),'product_brands',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_brands t),'product_models',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM product_models t),'business_profile',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM business_profile t),'approval_requests',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_requests t),'approval_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM approval_events t),'credit_limit_exceptions',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exceptions t),'credit_limit_exception_events',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM credit_limit_exception_events t),'dealer_ai_access',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM dealer_ai_access t),'sr_commission_rules',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sr_commission_rules t),'sr_targets',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM sr_targets t),'warranty_claims',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM warranty_claims t),'cheques',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM cheques t),'branches',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM branches t),'bank_accounts',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM bank_accounts t),'monthly_closings',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM monthly_closings t),'attendance',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM attendance t),'retailer_visits',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM retailer_visits t),'price_protection_claims',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM price_protection_claims t)); $$;

CREATE OR REPLACE FUNCTION public.export_business_data() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; bid uuid; BEGIN
IF NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Owner only'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access,sr_commission_rules,sr_targets,warranty_claims,cheques,branches,bank_accounts,monthly_closings,attendance,retailer_visits,price_protection_claims IN SHARE MODE;
snap:=public.business_snapshot(); IF octet_length(snap::text)>20971520 THEN RAISE EXCEPTION 'Use Cloud export for data larger than 20 MB'; END IF;
INSERT INTO business_exports(actor,snapshot) VALUES(auth.uid(),snap) RETURNING id INTO bid;
RETURN jsonb_build_object('format','firoza-business-data','version',1,'source',bid,'exported_at',now(),'tables',snap); END; $$;
REVOKE ALL ON FUNCTION public.export_business_data() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.export_business_data() TO authenticated;

CREATE OR REPLACE FUNCTION public.reset_business_data(_confirmation text,_backup_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE snap jsonb; BEGIN
IF NOT public.has_role(auth.uid(),'admin') OR _confirmation IS DISTINCT FROM 'RESET FIROZA' THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
LOCK TABLE products,retailers,imei_units,sales,stock_movements,retailer_payments,deposits,dealer_blocks,dealer_risk_assessments,suppliers,purchases,supplier_payments,expenses,retailer_returns,product_brands,product_models,business_profile,approval_requests,approval_events,credit_limit_exceptions,credit_limit_exception_events,dealer_ai_access,sr_commission_rules,sr_targets,warranty_claims,cheques,branches,bank_accounts,monthly_closings,attendance,retailer_visits,price_protection_claims IN ACCESS EXCLUSIVE MODE;
SELECT snapshot INTO snap FROM business_exports WHERE id=_backup_id AND actor=auth.uid() AND created_at>now()-interval '30 minutes';
IF snap IS NULL OR snap IS DISTINCT FROM public.business_snapshot() THEN RAISE EXCEPTION 'Download a fresh backup first; data may have changed'; END IF;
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
