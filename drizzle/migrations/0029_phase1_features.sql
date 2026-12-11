-- 0029: Phase-1 features — floor price, discount approval, slow-moving stock.
--  * products.min_price: owner-set floor. Non-admin sales below it (or with
--    a discount over 10% of the subtotal) need an approved 'discount'
--    approval_request bound to the exact cart, consumed once — the same
--    pattern as credit-limit exceptions (0021). Enforcement lives in
--    record_sale_v2 AND record_sale (direct calls cannot bypass it;
--    record_sale_v2 passes the validated approval via a transaction-local
--    setting, exactly like app.credit_exception_id).
--  * slow_moving_stock(days): admin-only ageing list, no cost exposed.
-- Deploy together with the matching client. Idempotent: safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. Floor price column + read grant (0028 column grants: new columns are
--    not readable until granted) + products_for_caller already returns
--    to_jsonb(p), so min_price flows to the client automatically.
-- ---------------------------------------------------------------------------
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS min_price numeric(12,2);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='products_min_price_nonneg') THEN
    ALTER TABLE public.products ADD CONSTRAINT products_min_price_nonneg CHECK (min_price IS NULL OR min_price >= 0);
  END IF;
END $$;
GRANT SELECT (min_price) ON public.products TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. Discount approvals reuse approval_requests with a new request_type and
--    two new statuses ('approved' = ready to consume, 'consumed' = used).
-- ---------------------------------------------------------------------------
ALTER TABLE public.approval_requests DROP CONSTRAINT IF EXISTS approval_requests_request_type_check;
ALTER TABLE public.approval_requests ADD CONSTRAINT approval_requests_request_type_check
  CHECK (request_type IN ('stock_issue','stock_return','cash_deposit','discount'));
ALTER TABLE public.approval_requests DROP CONSTRAINT IF EXISTS approval_requests_status_check;
ALTER TABLE public.approval_requests ADD CONSTRAINT approval_requests_status_check
  CHECK (status IN ('pending_sr','awaiting_admin_finalize','pending_admin','approved','consumed','completed','rejected'));

-- Shared cart maths for request + sale validation: gross, discount amount,
-- and whether any line is priced below its floor.
CREATE OR REPLACE FUNCTION public.discount_cart_check(
 _items jsonb,_discount_mode text,_discount_value numeric
) RETURNS TABLE(gross numeric, disc numeric, below_min boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE it jsonb; p public.products%rowtype; price numeric; qty numeric;
BEGIN
  gross:=0; below_min:=false;
  IF coalesce(jsonb_typeof(_items),'')<>'array' OR jsonb_array_length(_items)=0 THEN
    RAISE EXCEPTION 'Sale items are required';
  END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(_items) LOOP
    SELECT * INTO p FROM public.products WHERE id=(it->>'product_id')::uuid;
    IF p.id IS NULL THEN RAISE EXCEPTION 'Product not found'; END IF;
    price:=coalesce((it->>'unit_price')::numeric,p.price);
    IF price<=0 THEN RAISE EXCEPTION 'Unit price must be positive'; END IF;
    IF p.min_price IS NOT NULL AND price<p.min_price THEN below_min:=true; END IF;
    IF p.is_smartphone THEN
      IF coalesce(jsonb_typeof(it->'imeis'),'')<>'array' OR jsonb_array_length(it->'imeis')<=0
         OR coalesce((it->>'qty')::numeric,0)<>jsonb_array_length(it->'imeis') THEN
        RAISE EXCEPTION 'Smartphone quantity must match scanned IMEIs';
      END IF;
      qty:=jsonb_array_length(it->'imeis');
    ELSE
      IF coalesce((it->>'qty')::numeric,0)<=0 OR (it->>'qty')::numeric<>trunc((it->>'qty')::numeric) THEN
        RAISE EXCEPTION 'Quantity must be a positive whole number';
      END IF;
      qty:=(it->>'qty')::numeric;
    END IF;
    gross:=gross+qty*price;
  END LOOP;
  IF _discount_mode='percent' THEN
    IF coalesce(_discount_value,0)<0 OR _discount_value>100 THEN RAISE EXCEPTION 'Percent discount must be 0 to 100'; END IF;
    disc:=round(gross*_discount_value/100,2);
  ELSIF _discount_mode='fixed' THEN
    disc:=coalesce(_discount_value,0);
    IF disc<0 OR disc>gross THEN RAISE EXCEPTION 'Discount exceeds sale total'; END IF;
  ELSE RAISE EXCEPTION 'Invalid discount mode'; END IF;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION public.discount_cart_check(jsonb,text,numeric) FROM PUBLIC, anon, authenticated;

-- SR requests approval for one exact cart (mirrors
-- request_credit_limit_exception). Admins never need this.
CREATE OR REPLACE FUNCTION public.request_discount_approval(
 _retailer uuid,_items jsonb,_paid numeric,_discount_mode text,_discount_value numeric,_date date,_reason text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c record; rid uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) OR NOT public.user_can(auth.uid(),'sales')
     OR length(trim(coalesce(_reason,'')))<3 THEN
    RAISE EXCEPTION 'Active sales permission and a request reason are required';
  END IF;
  IF public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin does not need discount approval'; END IF;
  PERFORM 1 FROM public.retailers WHERE id=_retailer AND salesman_id=auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Retailer not assigned to this SR'; END IF;
  SELECT * INTO c FROM public.discount_cart_check(_items,_discount_mode,_discount_value);
  IF coalesce(_paid,0)<0 OR _paid>c.gross-c.disc THEN RAISE EXCEPTION 'Invalid paid amount'; END IF;
  IF NOT c.below_min AND c.disc<=c.gross*0.10 THEN RAISE EXCEPTION 'Discount approval is not required'; END IF;
  INSERT INTO public.approval_requests(request_type,salesman_id,created_by,payload,reason,status)
  VALUES('discount',auth.uid(),auth.uid(),
    jsonb_build_object('retailer_id',_retailer,'items',_items,'paid',_paid,
      'discount_mode',_discount_mode,'discount_value',_discount_value,'date',_date,
      'gross',c.gross,'discount_amount',c.disc,'below_min_price',c.below_min),
    trim(_reason),'pending_admin')
  RETURNING id INTO rid;
  INSERT INTO public.approval_events(request_id,actor_id,action,reason,details)
  VALUES(rid,auth.uid(),'submitted',trim(_reason),
    jsonb_build_object('kind','discount','gross',c.gross,'discount_amount',c.disc,'below_min_price',c.below_min));
  RETURN rid;
END $$;
REVOKE ALL ON FUNCTION public.request_discount_approval(uuid,jsonb,numeric,text,numeric,date,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_discount_approval(uuid,jsonb,numeric,text,numeric,date,text) TO authenticated;

-- decide_workflow_request (0021) + discount: approval marks the request
-- 'approved' for one later sale instead of finalizing anything now.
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
  IF r.request_type='stock_return' THEN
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
-- 3. record_sale_v2 gains _discount_approval_id (default NULL). The old
--    8-arg signature is dropped so existing 8-named-arg calls (offline
--    replay, current client) resolve unambiguously to the new function.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.record_sale_v2(uuid,jsonb,numeric,text,numeric,date,uuid,uuid);
CREATE OR REPLACE FUNCTION public.record_sale_v2(
 _retailer uuid,_items jsonb,_paid numeric,_discount_mode text,_discount_value numeric,
 _date date,_exception_id uuid,_op uuid,_discount_approval_id uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c record; gross numeric; disc numeric; due numeric; due_after numeric;
 lim numeric; e public.credit_limit_exceptions%rowtype; sid uuid;
 a public.approval_requests%rowtype; needs_approval boolean;
BEGIN
  IF _op IS NOT NULL THEN SELECT id INTO sid FROM public.sales WHERE client_op_id=_op; IF sid IS NOT NULL THEN RETURN sid; END IF; END IF;
  SELECT * INTO c FROM public.discount_cart_check(_items,_discount_mode,_discount_value);
  gross:=c.gross; disc:=c.disc;
  IF coalesce(_paid,0)<0 OR _paid>gross-disc THEN RAISE EXCEPTION 'Invalid paid amount'; END IF;
  needs_approval := NOT public.has_role(auth.uid(),'admin') AND (c.below_min OR disc>gross*0.10);
  IF needs_approval AND _discount_approval_id IS NULL THEN
    RAISE EXCEPTION 'Discount approval required: price below floor or discount over 10%%';
  END IF;
  IF _discount_approval_id IS NOT NULL THEN
    SELECT * INTO a FROM public.approval_requests
     WHERE id=_discount_approval_id AND request_type='discount' AND salesman_id=auth.uid() FOR UPDATE;
    IF NOT FOUND OR a.status<>'approved' THEN RAISE EXCEPTION 'Approved discount request not found or already used'; END IF;
    IF (a.payload->>'retailer_id')::uuid<>_retailer OR a.payload->'items'<>_items
       OR (a.payload->>'paid')::numeric<>coalesce(_paid,0)
       OR a.payload->>'discount_mode'<>_discount_mode
       OR (a.payload->>'discount_value')::numeric<>coalesce(_discount_value,0)
       OR nullif(a.payload->>'date','')::date IS DISTINCT FROM _date THEN
      RAISE EXCEPTION 'Sale details differ from approved discount request';
    END IF;
    PERFORM set_config('app.discount_approval_id',_discount_approval_id::text,true);
  END IF;
  BEGIN
    IF _exception_id IS NOT NULL THEN
      SELECT * INTO e FROM public.credit_limit_exceptions WHERE id=_exception_id AND retailer_id=_retailer AND salesman_id=auth.uid() FOR UPDATE;
      IF NOT FOUND OR e.status<>'approved' OR e.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'Approved exception not found or already used'; END IF;
      IF e.payload<>jsonb_build_object('items',_items,'paid',_paid,'discount_mode',_discount_mode,'discount_value',_discount_value,'date',_date) THEN RAISE EXCEPTION 'Sale details differ from approved request'; END IF;
      SELECT credit_limit INTO lim FROM public.retailers WHERE id=_retailer AND salesman_id=auth.uid() FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Retailer not assigned to this SR'; END IF;
      due:=public.retailer_due(_retailer); due_after:=due+gross-disc-coalesce(_paid,0);
      IF lim IS NULL OR due_after-lim>e.over_limit_amount THEN RAISE EXCEPTION 'Retailer due changed; request a new approval'; END IF;
      PERFORM set_config('app.credit_exception_id',_exception_id::text,true);
      sid:=public.record_sale(_retailer,_items,_paid,disc,_date,_op);
      UPDATE public.credit_limit_exceptions SET status='consumed',consumed_at=now() WHERE id=_exception_id AND status='approved';
      PERFORM set_config('app.credit_exception_id','',true);
    ELSE
      sid:=public.record_sale(_retailer,_items,_paid,disc,_date,_op);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.discount_approval_id','',true);
    RAISE;
  END;
  IF _discount_approval_id IS NOT NULL THEN
    UPDATE public.approval_requests SET status='consumed',finalized_at=now(),result_ref=sid::text
     WHERE id=_discount_approval_id AND status='approved';
    INSERT INTO public.approval_events(request_id,actor_id,action,details)
    VALUES(_discount_approval_id,auth.uid(),'consumed',jsonb_build_object('sale_id',sid));
    PERFORM set_config('app.discount_approval_id','',true);
  END IF;
  RETURN sid;
END $$;
REVOKE ALL ON FUNCTION public.record_sale_v2(uuid,jsonb,numeric,text,numeric,date,uuid,uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_sale_v2(uuid,jsonb,numeric,text,numeric,date,uuid,uuid,uuid) TO authenticated;

-- record_sale (0021 definition) + floor/discount guard, so direct calls
-- (including the legacy offline kind) cannot bypass approval. The guard
-- accepts only the transaction-local approval id record_sale_v2 validated.
CREATE OR REPLACE FUNCTION public.record_sale(
 _retailer uuid,_items jsonb,_paid numeric,_discount numeric,_date date,_op uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE it jsonb; p record; im text; n int; sid uuid; tot numeric:=0; me uuid:=auth.uid();
 price numeric; disc numeric:=coalesce(_discount,0); lim numeric; due_after numeric; ucost numeric;
 exception_text text; ex public.credit_limit_exceptions%rowtype; expected_disc numeric;
 below_min boolean:=false; approval_text text; ap public.approval_requests%rowtype;
BEGIN
  PERFORM set_config('app.via_rpc','on',true);
  IF _op IS NOT NULL THEN SELECT id INTO sid FROM public.sales WHERE client_op_id=_op; IF sid IS NOT NULL THEN RETURN sid; END IF; END IF;
  IF disc<0 OR coalesce(_paid,0)<0 THEN RAISE EXCEPTION 'Invalid discount or paid amount'; END IF;
  IF jsonb_typeof(_items)<>'array' OR jsonb_array_length(_items)=0 THEN RAISE EXCEPTION 'Sale items are required'; END IF;
  SELECT credit_limit INTO lim FROM public.retailers WHERE id=_retailer AND salesman_id=me FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'retailer not yours'; END IF;
  INSERT INTO public.sales(salesman_id,retailer_id,total,paid,discount,invoice_no,client_op_id,txn_date)
  VALUES(me,_retailer,0,coalesce(_paid,0),disc,public.next_doc_no('invoice'),_op,coalesce(_date,(now() AT TIME ZONE 'Asia/Dhaka')::date)) RETURNING id INTO sid;
  FOR it IN SELECT * FROM jsonb_array_elements(_items) LOOP
    SELECT * INTO p FROM public.products WHERE id=(it->>'product_id')::uuid;
    IF p.id IS NULL THEN RAISE EXCEPTION 'Product not found'; END IF;
    price:=coalesce((it->>'unit_price')::numeric,p.price);
    IF price<=0 THEN RAISE EXCEPTION 'Unit price must be positive for %',p.name; END IF;
    IF p.min_price IS NOT NULL AND price<p.min_price THEN below_min:=true; END IF;
    IF p.is_smartphone THEN
      IF coalesce(jsonb_typeof(it->'imeis'),'')<>'array' OR jsonb_array_length(it->'imeis')<=0 THEN RAISE EXCEPTION 'Smartphone quantity must match scanned IMEIs'; END IF;
      FOR im IN SELECT jsonb_array_elements_text(it->'imeis') LOOP
        UPDATE public.imei_units SET status='sold',retailer_id=_retailer
         WHERE imei=im AND product_id=p.id AND status='with_salesman' AND salesman_id=me;
        GET DIAGNOSTICS n=row_count;
        IF n=0 THEN RAISE EXCEPTION 'IMEI % not with you',im; END IF;
        SELECT cost_price INTO ucost FROM public.imei_units WHERE imei=im;
        INSERT INTO public.stock_movements(salesman_id,product_id,kind,qty,unit_price,cost_price,imei,sale_id,retailer_id,txn_date)
        VALUES(me,p.id,'sale',1,price,coalesce(ucost,0),im,sid,_retailer,coalesce(_date,(now() AT TIME ZONE 'Asia/Dhaka')::date));
        tot:=tot+price;
      END LOOP;
    ELSE
      IF coalesce((it->>'qty')::numeric,0)<=0 OR (it->>'qty')::numeric<>trunc((it->>'qty')::numeric) THEN RAISE EXCEPTION 'Quantity must be a positive whole number'; END IF;
      n:=(it->>'qty')::int;
      IF n<=0 OR public.holding_qty(me,p.id)<n THEN RAISE EXCEPTION 'Not enough % in hand',p.name; END IF;
      INSERT INTO public.stock_movements(salesman_id,product_id,kind,qty,unit_price,cost_price,sale_id,retailer_id,txn_date)
      VALUES(me,p.id,'sale',n,price,p.cost_price,sid,_retailer,coalesce(_date,(now() AT TIME ZONE 'Asia/Dhaka')::date));
      tot:=tot+price*n;
    END IF;
  END LOOP;
  IF disc>tot THEN RAISE EXCEPTION 'Discount exceeds sale total'; END IF;
  -- Floor price / large-discount guard (admins exempt).
  IF NOT public.has_role(me,'admin') AND (below_min OR disc>tot*0.10) THEN
    approval_text:=nullif(current_setting('app.discount_approval_id',true),'');
    IF approval_text IS NULL THEN
      RAISE EXCEPTION 'Discount approval required: price below floor or discount over 10%%';
    END IF;
    SELECT * INTO ap FROM public.approval_requests
     WHERE id=approval_text::uuid AND request_type='discount' AND salesman_id=me
       AND status='approved' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Approved discount request not found or already used'; END IF;
    IF (ap.payload->>'retailer_id')::uuid<>_retailer OR ap.payload->'items'<>_items
       OR (ap.payload->>'paid')::numeric<>coalesce(_paid,0)
       OR nullif(ap.payload->>'date','')::date IS DISTINCT FROM _date
       OR abs((ap.payload->>'discount_amount')::numeric-disc)>0.01 THEN
      RAISE EXCEPTION 'Sale details differ from approved discount request';
    END IF;
  END IF;
  tot:=tot-disc;
  IF coalesce(_paid,0)>tot THEN RAISE EXCEPTION 'paid more than total'; END IF;
  IF lim IS NOT NULL THEN
    due_after:=public.retailer_due(_retailer)+(tot-coalesce(_paid,0));
    IF due_after>lim THEN
      exception_text:=nullif(current_setting('app.credit_exception_id',true),'');
      IF exception_text IS NULL THEN RAISE EXCEPTION 'Credit limit exceeded for this retailer'; END IF;
      SELECT * INTO ex FROM public.credit_limit_exceptions
       WHERE id=exception_text::uuid AND retailer_id=_retailer AND salesman_id=me
         AND status='approved' AND consumed_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Approved credit exception not found or already used'; END IF;
      IF ex.payload->'items'<>_items OR (ex.payload->>'paid')::numeric<>coalesce(_paid,0)
         OR nullif(ex.payload->>'date','')::date IS DISTINCT FROM _date THEN
        RAISE EXCEPTION 'Sale details differ from approved request';
      END IF;
      IF ex.payload->>'discount_mode'='percent' THEN
        expected_disc:=round((tot+disc)*(ex.payload->>'discount_value')::numeric/100,2);
      ELSIF ex.payload->>'discount_mode'='fixed' THEN
        expected_disc:=(ex.payload->>'discount_value')::numeric;
      ELSE RAISE EXCEPTION 'Invalid approved discount type'; END IF;
      IF abs(expected_disc-disc)>0.01 OR due_after-lim>ex.over_limit_amount THEN
        RAISE EXCEPTION 'Sale exceeds approved credit exception';
      END IF;
      UPDATE public.credit_limit_exceptions SET status='consumed',consumed_at=now() WHERE id=ex.id;
    END IF;
  END IF;
  UPDATE public.sales SET total=tot WHERE id=sid;
  RETURN sid;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Slow-moving stock: admin-only ageing over warehouse + SR holdings.
--    Oldest date = earliest unsold IMEI registration (smartphones) or
--    earliest purchase/opening movement still represented in stock
--    (button phones); no cost data is returned.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.slow_moving_stock(_days int DEFAULT 30)
RETURNS TABLE(product_id uuid, product_name text, model text, is_smartphone boolean,
              warehouse_qty int, sr_qty int, total_qty int, oldest_stock_date date, days int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_active(auth.uid()) OR NOT public.has_role(auth.uid(),'admin') THEN
    RAISE EXCEPTION 'Admin only';
  END IF;
  RETURN QUERY
  WITH sr_hold AS (
    SELECT m.product_id, sum(CASE WHEN m.kind IN ('issue','sale_return') THEN m.qty
                                  WHEN m.kind IN ('sale','return','damage') THEN -m.qty ELSE 0 END)::int AS qty
      FROM public.stock_movements m GROUP BY m.product_id
  ), aged AS (
    SELECT p.id, p.name, p.model, p.is_smartphone,
      CASE WHEN p.is_smartphone
           THEN (SELECT count(*)::int FROM public.imei_units i WHERE i.product_id=p.id AND i.status='in_stock')
           ELSE p.stock_qty END AS warehouse_qty,
      CASE WHEN p.is_smartphone
           THEN (SELECT count(*)::int FROM public.imei_units i WHERE i.product_id=p.id AND i.status='with_salesman')
           ELSE coalesce((SELECT qty FROM sr_hold s WHERE s.product_id=p.id),0) END AS sr_qty,
      CASE WHEN p.is_smartphone
           THEN (SELECT min(i.created_at)::date FROM public.imei_units i
                  WHERE i.product_id=p.id AND i.status IN ('in_stock','with_salesman'))
           ELSE (SELECT min(m.txn_date) FROM public.stock_movements m
                  WHERE m.product_id=p.id AND m.kind IN ('purchase','opening')) END AS oldest
      FROM public.products p
  )
  SELECT a.id, a.name, a.model, a.is_smartphone, a.warehouse_qty, a.sr_qty,
         a.warehouse_qty + a.sr_qty, a.oldest,
         ((now() AT TIME ZONE 'Asia/Dhaka')::date - a.oldest)
    FROM aged a
   WHERE a.warehouse_qty + a.sr_qty > 0 AND a.oldest IS NOT NULL
     AND ((now() AT TIME ZONE 'Asia/Dhaka')::date - a.oldest) >= greatest(coalesce(_days,30),0)
   ORDER BY a.oldest ASC, a.name;
END $$;
REVOKE ALL ON FUNCTION public.slow_moving_stock(int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.slow_moving_stock(int) TO authenticated;
