import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, describe, it, expect } from "vitest";

const owner = "11111111-1111-4111-8111-111111111111";
const sr1 = "22222222-2222-4222-8222-222222222222";
const sr2 = "33333333-3333-4333-8333-333333333333";
const manager = "66666666-6666-4666-8666-666666666666";
const accountant = "88888888-8888-4888-8888-888888888888";
const shop = "44444444-4444-4444-8444-444444444444";
const otherShop = "44444444-4444-4444-8444-444444444445";
const product = "77777777-7777-4777-8777-777777777777";

// 0032: promise-to-pay, EMI over existing due, service jobs, manager +
// accountant roles, price history, backup coverage.
describe("0032 phase4 features (all migrations, PGlite)", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_user_meta_data jsonb DEFAULT '{}'); CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('app.user',true),'')::uuid $$; GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;`);
    const files = readdirSync("drizzle/migrations").filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) await db.exec(readFileSync(`drizzle/migrations/${f}`, "utf8"));
    // 0032 must be safe to re-run in the SQL editor.
    await db.exec(readFileSync("drizzle/migrations/0032_phase4_features.sql", "utf8"));
    await db.query(`INSERT INTO auth.users(id) VALUES('${owner}'),('${sr1}'),('${sr2}'),('${manager}'),('${accountant}')`);
    await db.query("SELECT set_config('app.user',$1,false)", [owner]);
    // New enum values are assignable through the unchanged access RPC.
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr1]);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr2]);
    await db.query("SELECT manage_user_access($1,'manager',true,'{}'::jsonb,'test seed',true)", [manager]);
    await db.query("SELECT manage_user_access($1,'accountant',true,'{}'::jsonb,'test seed',true)", [accountant]);
    await db.exec(`
      INSERT INTO products(id,name,is_smartphone,price,cost_price,min_price,stock_qty)
        VALUES('${product}','Button Phone',false,3000,2000,2500,50);
      INSERT INTO retailers(id,name,salesman_id,credit_limit,due_days) VALUES
        ('${shop}','Shop One','${sr1}',50000,30),
        ('${otherShop}','Shop Two','${sr2}',50000,30);
      INSERT INTO sales(salesman_id,retailer_id,total,paid,txn_date) VALUES
        ('${sr1}','${shop}',9000,0,(now() AT TIME ZONE 'Asia/Dhaka')::date-10);
      INSERT INTO dealer_risk_assessments(retailer_id,score,reason_bn,reason_en,action_bn,action_en,assessed_by,model,facts)
        VALUES('${shop}',80,'ঝুঁকি','risk','সতর্ক','warn','${owner}','test','{}'::jsonb);
      INSERT INTO bank_accounts(name,bank_name,account_no,opening_balance)
        VALUES('মূল হিসাব','BRAC','123',1000);
    `);
  }, 120000);
  afterAll(async () => { await db?.close(); });
  async function as(user: string) { await db.query("SELECT set_config('app.user',$1,false)", [user]); }
  async function one<T = any>(sql: string, params: any[] = []) { return (await db.query<T>(sql, params)).rows[0] as T; }
  async function asRole<T>(user: string, fn: () => Promise<T>): Promise<T> {
    await as(user);
    await db.exec("SET ROLE authenticated");
    try { return await fn(); } finally { await db.exec("RESET ROLE"); }
  }

  it("roles assigned; manager/accountant helpers resolve", async () => {
    const roles = (await db.query<any>("SELECT user_id, role::text AS role FROM user_roles")).rows;
    expect(roles.find((r) => r.user_id === manager).role).toBe("manager");
    expect(roles.find((r) => r.user_id === accountant).role).toBe("accountant");
    await as(manager);
    expect((await one<any>("SELECT is_manager_or_admin() AS v")).v).toBe(true);
    expect((await one<any>("SELECT is_accountant_or_admin() AS v")).v).toBe(false);
    await as(accountant);
    expect((await one<any>("SELECT is_manager_or_admin() AS v")).v).toBe(false);
    expect((await one<any>("SELECT is_accountant_or_admin() AS v")).v).toBe(true);
  });

  it("promises: SR CRUD on own retailers only, overdue summary scoped", async () => {
    const yesterday = (await one<any>(
      "SELECT ((now() AT TIME ZONE 'Asia/Dhaka')::date - 3)::text AS d")).d;
    await asRole(sr1, async () => {
      const row = await one<any>(
        "INSERT INTO payment_promises(retailer_id,amount,promise_date,note) VALUES($1,2000,$2,'শনিবার দেবে') RETURNING id,status",
        [shop, yesterday]);
      expect(row.status).toBe("pending");
      // Another SR's retailer is off limits.
      await expect(db.query(
        "INSERT INTO payment_promises(retailer_id,amount,promise_date) VALUES($1,100,$2)",
        [otherShop, yesterday])).rejects.toThrow(/row-level security/);
      const summary = (await db.query<any>("SELECT * FROM promise_summary()")).rows;
      expect(summary).toHaveLength(1);
      expect(summary[0].days_overdue).toBe(3);
      expect(Number(summary[0].amount)).toBe(2000);
    });
    await asRole(sr2, async () => {
      expect((await db.query<any>("SELECT id FROM payment_promises")).rows).toHaveLength(0);
      expect((await db.query<any>("SELECT * FROM promise_summary()")).rows).toHaveLength(0);
    });
    // Manager sees all; accountant reads but cannot write.
    await asRole(manager, async () => {
      expect((await db.query<any>("SELECT id FROM payment_promises")).rows).toHaveLength(1);
    });
    await asRole(accountant, async () => {
      expect((await db.query<any>("SELECT id FROM payment_promises")).rows).toHaveLength(1);
      await expect(db.query(
        "INSERT INTO payment_promises(retailer_id,amount,promise_date) VALUES($1,100,$2)",
        [shop, yesterday])).rejects.toThrow(/row-level security/);
    });
  });

  it("EMI: equal split with rounding on last, pay reduces due once, completes", async () => {
    await as(sr1);
    const dueBefore = Number((await one<any>("SELECT retailer_due($1) AS d", [shop])).d);
    expect(dueBefore).toBe(9000);
    const planId = (await one<any>(
      "SELECT create_emi_plan($1,1000,3,'2025-01-15','তিন কিস্তি') AS id", [shop])).id;
    const inst = (await db.query<any>(
      "SELECT * FROM emi_installments WHERE plan_id=$1 ORDER BY seq", [planId])).rows;
    expect(inst.map((i) => Number(i.amount))).toEqual([333.33, 333.33, 333.34]);
    expect(inst.map((i) => new Date(i.due_date).toISOString().slice(0, 10)))
      .toEqual(["2025-01-15", "2025-02-15", "2025-03-15"]);
    // Overpaying an installment is rejected before any payment is recorded.
    await expect(db.query("SELECT pay_emi_installment($1,400,'cash')", [inst[0].id]))
      .rejects.toThrow(/exceeds installment/);
    expect(Number((await one<any>("SELECT retailer_due($1) AS d", [shop])).d)).toBe(9000);
    // Partial then full payment of the first installment.
    await db.query("SELECT pay_emi_installment($1,100,'bkash')", [inst[0].id]);
    let row = await one<any>("SELECT * FROM emi_installments WHERE id=$1", [inst[0].id]);
    expect(row.status).toBe("partial");
    expect(Number(row.paid_amount)).toBe(100);
    await db.query("SELECT pay_emi_installment($1,233.33,'cash')", [inst[0].id]);
    row = await one<any>("SELECT * FROM emi_installments WHERE id=$1", [inst[0].id]);
    expect(row.status).toBe("paid");
    expect(row.payment_id).toBeTruthy();
    // Due fell by exactly the cash collected (333.33), not twice.
    expect(Number((await one<any>("SELECT retailer_due($1) AS d", [shop])).d))
      .toBeCloseTo(9000 - 333.33, 2);
    // Another SR cannot pay this retailer's installment.
    await as(sr2);
    await expect(db.query("SELECT pay_emi_installment($1,10,'cash')", [inst[1].id]))
      .rejects.toThrow(/not yours/);
    // Pay the rest; plan completes.
    await as(sr1);
    await db.query("SELECT pay_emi_installment($1,333.33,'cash')", [inst[1].id]);
    await db.query("SELECT pay_emi_installment($1,333.34,'bank')", [inst[2].id]);
    expect((await one<any>("SELECT status FROM emi_plans WHERE id=$1", [planId])).status)
      .toBe("completed");
    expect(Number((await one<any>("SELECT retailer_due($1) AS d", [shop])).d)).toBe(8000);
    await expect(db.query("SELECT pay_emi_installment($1,1,'cash')", [inst[2].id]))
      .rejects.toThrow(/not active/);
  });

  it("service jobs: lifecycle stamps delivered_at, own-row RLS", async () => {
    await asRole(sr1, async () => {
      const job = await one<any>(
        `INSERT INTO service_jobs(imei,retailer_id,customer_name,device,problem,estimated_cost)
         VALUES('356789012345678',$1,'করিম','ACME X1','ডিসপ্লে ভাঙা',1500) RETURNING id,status,delivered_at`,
        [shop]);
      expect(job.status).toBe("received");
      expect(job.delivered_at).toBeNull();
      const done = await one<any>(
        "UPDATE service_jobs SET status='delivered',actual_cost=1400 WHERE id=$1 RETURNING status,delivered_at",
        [job.id]);
      expect(done.delivered_at).toBeTruthy();
      const reopened = await one<any>(
        "UPDATE service_jobs SET status='repairing' WHERE id=$1 RETURNING delivered_at", [job.id]);
      expect(reopened.delivered_at).toBeNull();
    });
    await asRole(sr2, async () => {
      expect((await db.query<any>("SELECT id FROM service_jobs")).rows).toHaveLength(0);
    });
    await asRole(manager, async () => {
      expect((await db.query<any>("SELECT id FROM service_jobs")).rows).toHaveLength(1);
    });
  });

  it("manager decides approvals/credit; cost and dealer risk stay owner-only", async () => {
    await as(owner);
    const req = (await one<any>(
      `INSERT INTO approval_requests(request_type,salesman_id,created_by,payload,reason,status)
       VALUES('discount',$1,$1,'{}'::jsonb,'ছাড়ের অনুরোধ','pending_admin') RETURNING id`,
      [sr1])).id;
    const exc = (await one<any>(
      `INSERT INTO credit_limit_exceptions(retailer_id,salesman_id,requested_by,payload,current_due,over_limit_amount,reason)
       VALUES($1,$2,$2,'{}'::jsonb,8000,1000,'সীমা ছাড়') RETURNING id`,
      [shop, sr1])).id;
    await as(manager);
    expect((await one<any>("SELECT decide_workflow_request($1,true,'ঠিক আছে') AS r", [req])).r)
      .toBe("approved");
    await db.query("SELECT decide_credit_limit_exception($1,true,'ঠিক আছে')", [exc]);
    expect((await one<any>("SELECT status FROM credit_limit_exceptions WHERE id=$1", [exc])).status)
      .toBe("approved");
    // Manager views all in commission + credit scores.
    const commission = (await db.query<any>("SELECT * FROM sr_commission_report(NULL)")).rows;
    expect(commission.map((r) => r.salesman_id)).toContain(sr1);
    const scores = (await db.query<any>("SELECT * FROM retailer_credit_scores()")).rows;
    expect(scores.map((r) => r.retailer_id)).toContain(otherShop);
    // But cost_price is still NULL for manager, dealer risk invisible.
    const products = (await one<any>("SELECT products_for_caller() AS p")).p;
    expect(products.find((p: any) => p.id === product).cost_price).toBeNull();
    await asRole(manager, async () => {
      expect((await db.query<any>("SELECT retailer_id FROM dealer_risk_assessments")).rows)
        .toHaveLength(0);
      expect((await db.query<any>("SELECT id FROM approval_requests")).rows.length)
        .toBeGreaterThan(0);
    });
    // Accountant cannot decide.
    const req2 = (await one<any>(
      `INSERT INTO approval_requests(request_type,salesman_id,created_by,payload,reason,status)
       VALUES('discount',$1,$1,'{}'::jsonb,'আবার ছাড়','pending_admin') RETURNING id`,
      [sr1])).id;
    await as(accountant);
    await expect(db.query("SELECT decide_workflow_request($1,true,'ঠিক আছে')", [req2]))
      .rejects.toThrow(/Admin only/);
  });

  it("accountant: bank balances + profit + closings; SR loses bank balances", async () => {
    await as(accountant);
    const balances = (await db.query<any>("SELECT * FROM bank_balances()")).rows;
    expect(balances).toHaveLength(1);
    expect(Number(balances[0].balance)).toBe(1000);
    const profit = (await one<any>(
      "SELECT profit_summary('2020-01-01','2030-01-01') AS p")).p;
    expect(Number(profit.sales_total)).toBe(9000);
    await asRole(accountant, async () => {
      // No error (policy allows), even though no month is closed yet.
      expect((await db.query<any>("SELECT id FROM monthly_closings")).rows).toHaveLength(0);
    });
    await as(sr1);
    await expect(db.query("SELECT * FROM bank_balances()"))
      .rejects.toThrow(/manager or accountant/);
    await expect(db.query("SELECT profit_summary('2020-01-01','2030-01-01')"))
      .rejects.toThrow(/Owner only/);
  });

  it("price history: trigger records price/min changes, admin read only", async () => {
    await as(owner);
    await db.query("UPDATE products SET price=3200 WHERE id=$1", [product]);
    await db.query("UPDATE products SET min_price=2600 WHERE id=$1", [product]);
    await db.query("UPDATE products SET stock_qty=49 WHERE id=$1", [product]);
    const rows = (await db.query<any>(
      "SELECT * FROM product_price_history WHERE product_id=$1 ORDER BY changed_at", [product])).rows;
    expect(rows).toHaveLength(2);
    expect(Number(rows[0].old_price)).toBe(3000);
    expect(Number(rows[0].new_price)).toBe(3200);
    expect(Number(rows[1].old_min_price)).toBe(2500);
    expect(Number(rows[1].new_min_price)).toBe(2600);
    expect(rows[0].changed_by).toBe(owner);
    await asRole(sr1, async () => {
      expect((await db.query<any>("SELECT id FROM product_price_history")).rows).toHaveLength(0);
    });
    await asRole(manager, async () => {
      expect((await db.query<any>("SELECT id FROM product_price_history")).rows).toHaveLength(0);
    });
  });

  it("backup covers new tables and old backups restore", async () => {
    await as(owner);
    const exported = (await one<any>("SELECT export_business_data() AS e")).e;
    for (const key of ["payment_promises", "emi_plans", "emi_installments", "service_jobs", "product_price_history"]) {
      expect(exported.tables).toHaveProperty(key);
    }
    expect(exported.tables.emi_installments).toHaveLength(3);
    const safety = (await one<any>("SELECT export_business_data() AS e")).e;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify(exported), safety.source]);
    expect(Number((await one<any>("SELECT count(*)::int n FROM payment_promises")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM emi_plans")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM emi_installments")).n)).toBe(3);
    expect(Number((await one<any>("SELECT count(*)::int n FROM service_jobs")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM product_price_history")).n)).toBe(2);
    expect((await one<any>("SELECT status FROM emi_plans")).status).toBe("completed");
    // Simulate a pre-0032 backup: strip the new keys.
    const current = (await one<any>("SELECT export_business_data() AS e")).e;
    const oldTables = JSON.parse(JSON.stringify(current.tables));
    for (const key of ["payment_promises", "emi_plans", "emi_installments", "service_jobs", "product_price_history"]) {
      delete oldTables[key];
    }
    const oldId = (await one<any>(
      "INSERT INTO business_exports(actor,snapshot) VALUES($1,$2::jsonb) RETURNING id",
      [owner, JSON.stringify(oldTables)])).id;
    const safety2 = (await one<any>("SELECT export_business_data() AS e")).e;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify({ format: "firoza-business-data", version: 1, source: oldId,
        exported_at: new Date().toISOString(), tables: oldTables }), safety2.source]);
    expect(Number((await one<any>("SELECT count(*)::int n FROM emi_plans")).n)).toBe(0);
    expect(Number((await one<any>("SELECT count(*)::int n FROM retailers")).n)).toBe(2);
  });
});
