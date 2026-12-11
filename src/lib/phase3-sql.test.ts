import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, describe, it, expect } from "vitest";

const owner = "11111111-1111-4111-8111-111111111111";
const sr1 = "22222222-2222-4222-8222-222222222222";
const sr2 = "33333333-3333-4333-8333-333333333333";
const brand = "55555555-5555-4555-8555-555555555555";
const product = "77777777-7777-4777-8777-777777777777";
const good = "44444444-4444-4444-8444-444444444444";
const bad = "44444444-4444-4444-8444-444444444445";
const supplier = "99999999-9999-4999-8999-999999999999";

// 0031: branches, bank/closing, attendance/visits, credit score, price
// protection, portal tokens, backup coverage.
describe("0031 phase3 features (all migrations, PGlite)", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_user_meta_data jsonb DEFAULT '{}'); CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('app.user',true),'')::uuid $$; GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;`);
    const files = readdirSync("drizzle/migrations").filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) await db.exec(readFileSync(`drizzle/migrations/${f}`, "utf8"));
    // 0031 must be safe to re-run in the SQL editor.
    await db.exec(readFileSync("drizzle/migrations/0031_phase3_features.sql", "utf8"));
    await db.query(`INSERT INTO auth.users(id) VALUES('${owner}'),('${sr1}'),('${sr2}')`);
    await db.query("SELECT set_config('app.user',$1,false)", [owner]);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr1]);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr2]);
    await db.exec(`
      INSERT INTO product_brands(id,name) VALUES('${brand}','ACME');
      INSERT INTO products(id,name,is_smartphone,price,stock_qty,brand_id)
        VALUES('${product}','ACME X1',true,10000,0,'${brand}');
      INSERT INTO suppliers(id,name) VALUES('${supplier}','Supplier One');
      INSERT INTO retailers(id,name,salesman_id,credit_limit,due_days,created_at) VALUES
        ('${good}','Good Shop','${sr1}',20000,30,now()-interval '120 days'),
        ('${bad}','Bad Shop','${sr1}',5000,30,now()-interval '10 days');
      -- Good payer: fully paid recent sale. Defaulter: old unpaid, over limit.
      INSERT INTO sales(salesman_id,retailer_id,total,paid,txn_date) VALUES
        ('${sr1}','${good}',10000,6000,(now() AT TIME ZONE 'Asia/Dhaka')::date-5),
        ('${sr1}','${bad}',10000,0,(now() AT TIME ZONE 'Asia/Dhaka')::date-120);
      INSERT INTO retailer_payments(salesman_id,retailer_id,amount,method,txn_date) VALUES
        ('${sr1}','${good}',4000,'cash',(now() AT TIME ZONE 'Asia/Dhaka')::date-2);
      INSERT INTO cheques(retailer_id,amount,bank_name,cheque_no,cheque_date,status,received_by)
        VALUES('${bad}',3000,'BRAC','B-1',(now() AT TIME ZONE 'Asia/Dhaka')::date-60,'bounced','${sr1}');
      -- Dedicated month for closing summary.
      INSERT INTO sales(salesman_id,retailer_id,total,paid,txn_date)
        VALUES('${sr1}','${good}',1000,400,'2025-03-10');
      INSERT INTO retailer_payments(salesman_id,retailer_id,amount,method,txn_date)
        VALUES('${sr1}','${good}',100,'cash','2025-03-12');
      INSERT INTO retailer_returns(retailer_id,salesman_id,total,txn_date)
        VALUES('${good}','${sr1}',50,'2025-03-15');
      INSERT INTO purchases(supplier_id,total,paid,txn_date,created_by)
        VALUES('${supplier}',800,0,'2025-03-05','${owner}');
      INSERT INTO supplier_payments(supplier_id,amount,method,txn_date,created_by)
        VALUES('${supplier}',300,'bank','2025-03-20','${owner}');
      INSERT INTO expenses(category,amount,txn_date,created_by)
        VALUES('ভাড়া',70,'2025-03-21','${owner}');
      INSERT INTO deposits(salesman_id,amount,method,txn_date,received_by)
        VALUES('${sr1}',200,'cash','2025-03-22','${owner}');
    `);
  }, 120000);
  afterAll(async () => { await db?.close(); });
  async function as(user: string) { await db.query("SELECT set_config('app.user',$1,false)", [user]); }
  async function one<T = any>(sql: string, params: any[] = []) { return (await db.query<T>(sql, params)).rows[0] as T; }

  it("branches: seeded once, assignable to profile and retailer", async () => {
    const rows = (await db.query<any>("SELECT * FROM branches")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("প্রধান শাখা");
    await db.query("UPDATE profiles SET branch_id=$1 WHERE id=$2", [rows[0].id, sr1]);
    await db.query("UPDATE retailers SET branch_id=$1 WHERE id=$2", [rows[0].id, good]);
    expect((await one<any>("SELECT branch_id FROM retailers WHERE id=$1", [good])).branch_id).toBe(rows[0].id);
    // SR can read branches but not write them.
    await as(sr1);
    await db.exec("SET ROLE authenticated");
    try {
      expect((await db.query<any>("SELECT id FROM branches")).rows).toHaveLength(1);
      await expect(db.query("INSERT INTO branches(name) VALUES('X')")).rejects.toThrow(/row-level security/);
    } finally { await db.exec("RESET ROLE"); }
  });

  it("bank balance counts only linked rows", async () => {
    await as(owner);
    const acct = (await one<any>(
      "INSERT INTO bank_accounts(name,bank_name,account_no,opening_balance) VALUES('মূল হিসাব','BRAC','123',1000) RETURNING id")).id;
    await db.exec(`
      INSERT INTO deposits(salesman_id,amount,method,bank_account_id) VALUES('${sr1}',500,'bank','${acct}');
      INSERT INTO deposits(salesman_id,amount,method) VALUES('${sr1}',999,'bank');
      INSERT INTO retailer_payments(salesman_id,retailer_id,amount,method,bank_account_id)
        VALUES('${sr1}','${good}',300,'bank','${acct}');
      INSERT INTO supplier_payments(supplier_id,amount,method,bank_account_id,created_by)
        VALUES('${supplier}',200,'bank','${acct}','${owner}');
      INSERT INTO expenses(category,amount,bank_account_id,created_by)
        VALUES('বিদ্যুৎ',100,'${acct}','${owner}');
    `);
    const bal = await one<any>("SELECT * FROM bank_balances()");
    expect(Number(bal.total_in)).toBe(800);
    expect(Number(bal.total_out)).toBe(300);
    expect(Number(bal.balance)).toBe(1500);
  });

  it("close month: summary math, re-close rejected, reopen works", async () => {
    await as(owner);
    const s = (await one<any>("SELECT close_month('2025-03-01','মার্চ') AS s")).s;
    expect(Number(s.sales_total)).toBe(1000);
    expect(Number(s.returns_total)).toBe(50);
    expect(Number(s.collections)).toBe(500); // 400 at sale + 100 later
    expect(Number(s.purchases_total)).toBe(800);
    expect(Number(s.net)).toBe(130); // 500 - 300 - 70
    await expect(db.query("SELECT close_month('2025-03-15','')")).rejects.toThrow(/already closed/);
    await as(sr1);
    await expect(db.query("SELECT close_month('2025-04-01','')")).rejects.toThrow(/Admin only/);
    await as(owner);
    await db.query("SELECT reopen_month('2025-03-01')");
    expect(Number((await one<any>("SELECT count(*)::int n FROM monthly_closings")).n)).toBe(0);
    await db.query("SELECT close_month('2025-03-01','আবার')");
  });

  it("attendance: check-in idempotent per day, check-out stamps once", async () => {
    await as(sr1);
    const a = (await one<any>("SELECT (attendance_check_in(23.9,90.4)).*"));
    const b = (await one<any>("SELECT (attendance_check_in(NULL,NULL)).*"));
    expect(b.id).toBe(a.id);
    expect(Number(b.lat)).toBeCloseTo(23.9);
    const out = (await one<any>("SELECT (attendance_check_out()).*"));
    expect(out.check_out).toBeTruthy();
    const out2 = (await one<any>("SELECT (attendance_check_out()).*"));
    expect(new Date(out2.check_out).getTime()).toBe(new Date(out.check_out).getTime());
    await as(sr2);
    await expect(db.query("SELECT attendance_check_out()")).rejects.toThrow(/No check-in/);
    // Visit with proof URLs, own-row RLS.
    await as(sr1);
    await db.query(
      "INSERT INTO retailer_visits(salesman_id,retailer_id,note,photo_url,signature_url) VALUES($1,$2,'দোকান পরিদর্শন','proofs/x.jpg','proofs/s.png')",
      [sr1, good]);
    await db.exec("SET ROLE authenticated");
    try {
      expect((await db.query<any>("SELECT id FROM retailer_visits")).rows).toHaveLength(1);
      expect((await db.query<any>("SELECT id FROM attendance")).rows).toHaveLength(1);
    } finally { await db.exec("RESET ROLE"); }
    await as(sr2);
    await db.exec("SET ROLE authenticated");
    try {
      expect((await db.query<any>("SELECT id FROM retailer_visits")).rows).toHaveLength(0);
    } finally { await db.exec("RESET ROLE"); }
  });

  it("credit score: good payer beats defaulter, SR scoped to own retailers", async () => {
    await as(owner);
    const rows = (await db.query<any>("SELECT * FROM retailer_credit_scores()")).rows;
    const g = rows.find((r) => r.retailer_id === good);
    const b = rows.find((r) => r.retailer_id === bad);
    expect(g.score).toBeGreaterThan(b.score);
    expect(g.grade).toBe("ভালো");
    expect(b.grade).toBe("ঝুঁকিপূর্ণ");
    expect(b.overdue_days).toBeGreaterThan(60);
    expect(b.reason).toContain("বাউন্স");
    expect(Number(b.due)).toBe(10000);
    await as(sr2); // owns no retailers
    expect((await db.query<any>("SELECT * FROM retailer_credit_scores()")).rows).toHaveLength(0);
  });

  it("price protection claim: amount computed, price rise rejected, admin only", async () => {
    await as(owner);
    const id = (await one<any>(
      "SELECT create_price_claim($1,$2,10000,9000,3,'2025-03-01','দাম কমেছে') AS id",
      [brand, product])).id;
    const claim = await one<any>("SELECT * FROM price_protection_claims WHERE id=$1", [id]);
    expect(Number(claim.claim_amount)).toBe(3000);
    expect(claim.status).toBe("draft");
    await expect(db.query("SELECT create_price_claim($1,$2,9000,10000,1,NULL,'')", [brand, product]))
      .rejects.toThrow(/higher/);
    await as(sr1);
    await expect(db.query("SELECT create_price_claim($1,$2,10000,9000,1,NULL,'')", [brand, product]))
      .rejects.toThrow(/Admin only/);
    await db.exec("SET ROLE authenticated");
    try {
      expect((await db.query<any>("SELECT id FROM price_protection_claims")).rows).toHaveLength(0);
    } finally { await db.exec("RESET ROLE"); }
  });

  it("portal token: statement for anon, wrong/revoked token rejected, hash only stored", async () => {
    await as(owner);
    const tok = (await one<any>("SELECT create_portal_token($1) AS tok", [good])).tok as string;
    expect(tok).toHaveLength(64);
    const stored = await one<any>("SELECT token_hash FROM retailer_portal_tokens WHERE retailer_id=$1 AND active", [good]);
    expect(stored.token_hash).not.toBe(tok);
    expect(stored.token_hash).toHaveLength(64);
    // Anonymous caller with the link sees only this retailer's statement.
    await db.query("SELECT set_config('app.user','',false)");
    await db.exec("SET ROLE anon");
    try {
      const st = (await one<any>("SELECT portal_statement($1) AS st", [tok])).st;
      expect(st.retailer_name).toBe("Good Shop");
      expect(st.business_name).toBeTruthy();
      expect(Number(st.total_purchases)).toBe(11000);
      expect(st.recent_sales.length).toBeGreaterThan(0);
      await expect(db.query("SELECT portal_statement($1)", ["0".repeat(64)]))
        .rejects.toThrow(/Invalid portal link/);
      // No direct table access for anon.
      await expect(db.query("SELECT id FROM retailer_portal_tokens")).rejects.toThrow(/permission denied/);
    } finally { await db.exec("RESET ROLE"); }
    expect((await one<any>("SELECT last_used_at FROM retailer_portal_tokens WHERE retailer_id=$1 AND active", [good])).last_used_at).toBeTruthy();
    // SR cannot mint tokens; revoke kills the link.
    await as(sr1);
    await expect(db.query("SELECT create_portal_token($1)", [good])).rejects.toThrow(/Admin only/);
    await as(owner);
    await db.query("SELECT revoke_portal_token($1)", [good]);
    await expect(db.query("SELECT portal_statement($1)", [tok])).rejects.toThrow(/Invalid portal link/);
  });

  it("backup covers new tables (not portal tokens) and old backups restore", async () => {
    await as(owner);
    await db.query("SELECT create_portal_token($1)", [good]);
    const exported = (await one<any>("SELECT export_business_data() AS e")).e;
    for (const key of ["branches", "bank_accounts", "monthly_closings", "attendance", "retailer_visits", "price_protection_claims"]) {
      expect(exported.tables).toHaveProperty(key);
    }
    expect(exported.tables).not.toHaveProperty("retailer_portal_tokens");
    expect(exported.tables.branches).toHaveLength(1);
    const safety = (await one<any>("SELECT export_business_data() AS e")).e;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify(exported), safety.source]);
    expect(Number((await one<any>("SELECT count(*)::int n FROM branches")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM bank_accounts")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM monthly_closings")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM attendance")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM retailer_visits")).n)).toBe(1);
    expect(Number((await one<any>("SELECT count(*)::int n FROM price_protection_claims")).n)).toBe(1);
    // Retailer branch link survived; portal tokens did not (secrets).
    expect((await one<any>("SELECT branch_id FROM retailers WHERE id=$1", [good])).branch_id).toBeTruthy();
    // Simulate a pre-0031 backup: no new keys, no branch/bank link columns.
    const current = (await one<any>("SELECT export_business_data() AS e")).e;
    const oldTables = JSON.parse(JSON.stringify(current.tables));
    for (const key of ["branches", "bank_accounts", "monthly_closings", "attendance", "retailer_visits", "price_protection_claims"]) delete oldTables[key];
    for (const r of oldTables.retailers) delete r.branch_id;
    for (const key of ["deposits", "retailer_payments", "supplier_payments", "expenses"]) {
      for (const r of oldTables[key]) delete r.bank_account_id;
    }
    const oldId = (await one<any>(
      "INSERT INTO business_exports(actor,snapshot) VALUES($1,$2::jsonb) RETURNING id",
      [owner, JSON.stringify(oldTables)])).id;
    const safety2 = (await one<any>("SELECT export_business_data() AS e")).e;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify({ format: "firoza-business-data", version: 1, source: oldId,
        exported_at: new Date().toISOString(), tables: oldTables }), safety2.source]);
    // Branch seed is back, phase-3 tables empty, retailers restored unassigned.
    const branches = (await db.query<any>("SELECT name FROM branches")).rows;
    expect(branches).toHaveLength(1);
    expect(branches[0].name).toBe("প্রধান শাখা");
    expect(Number((await one<any>("SELECT count(*)::int n FROM bank_accounts")).n)).toBe(0);
    expect((await one<any>("SELECT branch_id FROM retailers WHERE id=$1", [good])).branch_id).toBeNull();
  });
});
