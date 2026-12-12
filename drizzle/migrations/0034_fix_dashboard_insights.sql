-- 0034: distribution_insights() broke after 0028 revoked table-level SELECT
-- on cost-bearing tables (products/imei_units/stock_movements): the invoker
-- function reads cost_price for the admin-only warehouse value, so every
-- caller got "permission denied for table imei_units" and the dashboard
-- showed "তথ্য আনা যায়নি".
-- Fix: SECURITY DEFINER with explicit caller scoping replacing RLS scoping:
-- admin/manager see everything, everyone else only their own salesman rows.
-- Cost-derived outputs stay admin-only exactly as before.
-- Idempotent; safe to re-run.

CREATE OR REPLACE FUNCTION public.distribution_insights()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_all boolean;
  v_admin boolean;
  result jsonb;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_uid AND active) THEN
    RAISE EXCEPTION 'Active account required';
  END IF;
  v_admin := public.has_role(v_uid, 'admin');
  v_all := v_admin OR public.has_role_text(v_uid, 'manager');

  WITH payment_totals AS (
    SELECT retailer_id, sum(amount) amount FROM public.retailer_payments
    WHERE v_all OR salesman_id = v_uid GROUP BY retailer_id
  ),
  return_totals AS (
    SELECT retailer_id, sum(total) amount FROM public.retailer_returns
    WHERE v_all OR salesman_id = v_uid GROUP BY retailer_id
  ),
  invoice_balances AS (
    SELECT s.id, s.retailer_id, s.txn_date, greatest(s.total - s.paid, 0) balance,
      coalesce(p.amount, 0) payments, coalesce(rt.amount, 0) returns_total,
      coalesce(sum(greatest(s.total - s.paid, 0)) OVER (
        PARTITION BY s.retailer_id ORDER BY s.txn_date, s.created_at, s.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) prior_balance
    FROM public.sales s
    LEFT JOIN payment_totals p ON p.retailer_id = s.retailer_id
    LEFT JOIN return_totals rt ON rt.retailer_id = s.retailer_id
    WHERE v_all OR s.salesman_id = v_uid
  ),
  outstanding AS (
    SELECT *, greatest(balance - greatest(payments + returns_total - prior_balance, 0), 0) remaining
    FROM invoice_balances
  ),
  aged AS (
    SELECT o.retailer_id, sum(o.remaining) total_due,
      sum(o.remaining) FILTER (WHERE o.txn_date <= ((now() AT TIME ZONE 'Asia/Dhaka')::date - r.due_days)) overdue_amount,
      min(o.txn_date) FILTER (WHERE o.remaining > 0) oldest
    FROM outstanding o JOIN public.retailers r ON r.id = o.retailer_id
    GROUP BY o.retailer_id, r.due_days HAVING sum(o.remaining) > 0
  ),
  overdue AS (
    SELECT r.id, r.name, r.phone, r.address, r.salesman_id, p.full_name salesman_name,
      a.total_due, a.overdue_amount,
      (((now() AT TIME ZONE 'Asia/Dhaka')::date - a.oldest))::integer age_days
    FROM aged a
    JOIN public.retailers r ON r.id = a.retailer_id
    LEFT JOIN public.profiles p ON p.id = r.salesman_id
    WHERE a.overdue_amount > 0 ORDER BY a.oldest, r.name
  ),
  stock AS (
    SELECT p.id, p.name, p.model, p.price, p.low_stock_threshold,
      CASE WHEN p.is_smartphone
        THEN (SELECT count(*) FROM public.imei_units i WHERE i.product_id = p.id AND i.status = 'in_stock')
        ELSE p.stock_qty END qty,
      CASE WHEN p.is_smartphone
        THEN (SELECT coalesce(sum(i.cost_price), 0) FROM public.imei_units i WHERE i.product_id = p.id AND i.status = 'in_stock')
        ELSE p.stock_qty * p.cost_price END cost_value
    FROM public.products p
  ),
  moves AS (
    SELECT coalesce(sum(CASE WHEN kind IN ('issue','sale_return') THEN qty
                             WHEN kind IN ('sale','return','damage') THEN -qty ELSE 0 END), 0) held,
      coalesce(sum(CASE WHEN kind IN ('issue','sale_return') THEN qty * unit_price
                        WHEN kind IN ('sale','return','damage') THEN -qty * unit_price ELSE 0 END), 0) held_value,
      coalesce(sum(qty) FILTER (WHERE kind = 'return'), 0) returned,
      coalesce(sum(qty) FILTER (WHERE kind = 'damage'), 0) damaged
    FROM public.stock_movements
    WHERE v_all OR salesman_id = v_uid
  ),
  sales_kpis AS (
    SELECT coalesce(sum(total), 0) total, coalesce(sum(paid), 0) paid,
      coalesce(sum(total) FILTER (WHERE txn_date = (now() AT TIME ZONE 'Asia/Dhaka')::date), 0) today_sales,
      coalesce(sum(total) FILTER (WHERE date_trunc('month', txn_date) = date_trunc('month', (now() AT TIME ZONE 'Asia/Dhaka')::date)), 0) month_sales,
      count(*) invoices
    FROM public.sales
    WHERE v_all OR salesman_id = v_uid
  ),
  totals AS (
    SELECT coalesce((SELECT sum(amount) FROM public.retailer_payments WHERE v_all OR salesman_id = v_uid), 0) collected,
      coalesce((SELECT sum(amount) FROM public.deposits WHERE v_all OR salesman_id = v_uid), 0) deposited,
      coalesce((SELECT sum(total) FROM public.retailer_returns WHERE v_all OR salesman_id = v_uid), 0) returns_total
  )
  SELECT jsonb_build_object(
    'overdue', coalesce((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.age_days DESC, o.name) FROM overdue o), '[]'::jsonb),
    'overdueTotal', coalesce((SELECT sum(overdue_amount) FROM overdue), 0),
    'lowStock', CASE WHEN v_admin THEN coalesce((SELECT jsonb_agg(to_jsonb(st) ORDER BY st.qty, st.name) FROM stock st WHERE st.qty < st.low_stock_threshold), '[]'::jsonb) ELSE '[]'::jsonb END,
    'warehouseQty', CASE WHEN v_admin THEN (SELECT coalesce(sum(qty), 0) FROM stock) ELSE NULL END,
    'warehouseValue', CASE WHEN v_admin THEN (SELECT coalesce(sum(cost_value), 0) FROM stock) ELSE NULL END,
    'warehouseRetailValue', CASE WHEN v_admin THEN (SELECT coalesce(sum(qty * price), 0) FROM stock) ELSE NULL END,
    'todaySales', s.today_sales, 'monthSales', s.month_sales, 'salesTotal', s.total, 'invoiceCount', s.invoices,
    'collected', s.paid + t.collected, 'cashInHand', s.paid + t.collected - t.deposited, 'deposited', t.deposited,
    'retailerDue', s.total - s.paid - t.collected - t.returns_total, 'returnsTotal', t.returns_total,
    'heldQty', m.held, 'heldValue', m.held_value, 'returnedQty', m.returned, 'damagedQty', m.damaged,
    'retailerCount', (SELECT count(*) FROM public.retailers WHERE v_all OR salesman_id = v_uid),
    'activeSalesmen', (SELECT count(*) FROM public.profiles pr JOIN public.user_roles ur ON ur.user_id = pr.id WHERE ur.role = 'salesman' AND pr.active)
  ) INTO result
  FROM moves m CROSS JOIN sales_kpis s CROSS JOIN totals t;

  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.distribution_insights() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.distribution_insights() TO authenticated;

NOTIFY pgrst, 'reload schema';
