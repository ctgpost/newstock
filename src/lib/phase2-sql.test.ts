import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, describe, it, expect } from "vitest";

const owner = "11111111-1111-4111-8111-111111111111";
const sr1 = "22222222-2222-4222-8222-222222222222";
const sr2 = "33333333-3333-4333-8333-333333333333";
const brand = "55555555-5555-4555-8555-555555555555";
const model = "66666666-6666-4666-8666-666666666666";
const phone = "77777777-7777-4777-8777-777777777777"; // smartphone 10000, brand+model
const button = "77777777-7777-4777-8777-777777777778"; // button 1000, brand only
const other = "77777777-7777-4777-8777-777777777779"; // button 2000, no brand
const retailer1 = "44444444-4444-4444-8444-444444444444";
const retailer2 = "44444444-4444-4444-8444-444444444445";
let opSeq = 0;
const op = () => `b0000000-0000-4000-8000-${String(++opSeq).padStart(12, "0")}`;

// 0030: commission/target, warranty, cheques, SR transfer, backup coverage.
describe("0030 phase2 features (all migrations, PGlite)", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_user_meta_data jsonb DEFAULT '{}'); CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('app.user',true),'')::uuid $$; GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;`);
    const files = readdirSync("drizzle/migrations").filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) await db.exec(readFileSync(`drizzle/migrations/${f}`, "utf8"));
    // 0030 must be safe to re-run in the SQL editor.
    await db.exec(readFileSync("drizzle/migrations/0030_phase2_features.sql", "utf8"));
    await db.query(`INSERT INTO auth.users(id) VALUES('${owner}'),('${sr1}'),('${sr2}')`);
    await db.query("SELECT set_config('app.user',$1,false)", [owner]);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr1]);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr2]);
    await db.exec(`
      UPDATE profiles SET full_name='Owner' WHERE id='${owner}';
      UPDATE profiles SET full_name='SR One' WHERE id='${sr1}';
      UPDATE profiles SET full_name='SR Two' WHERE id='${sr2}';
      INSERT INTO product_brands(id,name,warranty_months) VALUES('${brand}','ACME',6);
      INSERT INTO product_models(id,brand_id,name) VALUES('${model}','${brand}','X1');
      INSERT INTO products(id,name,is_smartphone,price,stock_qty,brand_id,model_id) VALUES
        ('${phone}','ACME X1',true,10000,0,'${brand}','${model}'),
        ('${button}','ACME Button',false,1000,0,'${brand}',NULL),
        ('${other}','Other Button',false,2000,0,NULL,NULL);
      INSERT INTO retailers(id,name,salesman_id,credit_limit) VALUES
        ('${retailer1}','Shop One','${sr1}',NULL),
        ('${retailer2}','Shop Two','${sr2}',NULL);
      INSERT INTO imei_units(product_id,imei,status,salesman_id) VALUES
        ('${phone}','111111111111111','with_salesman','${sr1}'),
        ('${phone}','222222222222222','with_salesman','${sr1}'),
        ('${phone}','333333333333333','sold',NULL);
      UPDATE imei_units SET retailer_id='${retailer1}' WHERE imei='333333333333333';
      INSERT INTO stock_movements(salesman_id,product_id,kind,qty,unit_price,txn_date) VALUES
        ('${sr1}','${button}','issue',20,1000,(now() AT TIME ZONE 'Asia/Dhaka')::date),
        ('${sr1}','${other}','issue',5,2000,(now() AT TIME ZONE 'Asia/Dhaka')::date),
        ('${sr2}','${button}','issue',5,1000,(now() AT TIME ZONE 'Asia/Dhaka')::date);
      -- Old sale (2024) for the out-of-warranty IMEI.
      INSERT INTO sales(id,salesman_id,retailer_id,total,paid,txn_date)
      VALUES('88888888-8888-4888-8888-888888888888','${sr1}','${retailer1}',10000,10000,'2024-01-15');
      INSERT INTO stock_movements(salesman_id,product_id,kind,qty,unit_price,imei,sale_id,retailer_id,txn_date)
      VALUES('${sr1}','${phone}','sale',1,10000,'333333333333333','88888888-8888-4888-8888-888888888888','${retailer1}','2024-01-15');
      -- Rules: global 2%, sr1-global 3%, brand 5%, model fixed 100,
      -- product 10%, sr1-product fixed 500 (most specific for sr1 phone).
      INSERT INTO sr_commission_rules(rate_type,rate) VALUES('percent',2);
      INSERT INTO sr_commission_rules(salesman_id,rate_type,rate) VALUES('${sr1}','percent',3);
      INSERT INTO sr_commission_rules(brand_id,rate_type,rate) VALUES('${brand}','percent',5);
      INSERT INTO sr_commission_rules(model_id,rate_type,rate) VALUES('${model}','fixed',100);
      INSERT INTO sr_commission_rules(product_id,rate_type,rate) VALUES('${phone}','percent',10);
      INSERT INTO sr_commission_rules(salesman_id,product_id,rate_type,rate) VALUES('${sr1}','${phone}','fixed',500);
      INSERT INTO sr_targets(salesman_id,month,target_amount,bonus_amount) VALUES
        ('${sr1}',date_trunc('month',(now() AT TIME ZONE 'Asia/Dhaka')::date)::date,12000,1000),
        ('${sr2}',date_trunc('month',(now() AT TIME ZONE 'Asia/Dhaka')::date)::date,5000,500);
    `);
    // sr1 sales this month: phone 10000 -10% discount, 2x button, 1x other.
    await db.query("SELECT set_config('app.user',$1,false)", [sr1]);
    await db.query("SELECT record_sale_v2($1,$2::jsonb,0,'fixed',1000,NULL,NULL,$3,NULL)",
      [retailer1, JSON.stringify([{ product_id: phone, qty: 1, unit_price: 10000, imeis: ["111111111111111"] }]), op()]);
    await db.query("SELECT record_sale_v2($1,$2::jsonb,0,'fixed',0,NULL,NULL,$3,NULL)",
      [retailer1, JSON.stringify([{ product_id: button, qty: 2, unit_price: 1000 }, { product_id: other, qty: 1, unit_price: 2000 }]), op()]);
    // Return 1 button: net sales 13000-1000, commission -50 (brand 5%).
    await db.query("SELECT record_retailer_return($1,$2::jsonb,NULL,$3)",
      [retailer1, JSON.stringify([{ product_id: button, qty: 1, unit_price: 1000 }]), op()]);
  }, 120000);
  afterAll(async () => { await db?.close(); });
  async function as(user: string) { await db.query("SELECT set_config('app.user',$1,false)", [user]); }
  async function one<T = any>(sql: string, params: any[] = []) { return (await db.query<T>(sql, params)).rows[0] as T; }

  it("commission: specificity, discount spread, return subtraction, target bonus", async () => {
    await as(owner);
    const rows = (await db.query<any>("SELECT * FROM sr_commission_report(NULL)")).rows;
    const one1 = rows.find((r) => r.salesman_id === sr1);
    const two = rows.find((r) => r.salesman_id === sr2);
    // phone fixed 500 (sr1-product) + button 2*1000*5% - return 1000*5% + other 2000*3%
    expect(Number(one1.net_sales)).toBe(12000);
    expect(Number(one1.commission_amount)).toBe(500 + 100 - 50 + 60);
    expect(Number(one1.target_amount)).toBe(12000);
    expect(Number(one1.achievement_pct)).toBe(100);
    expect(Number(one1.bonus_amount)).toBe(1000);
    expect(Number(one1.total_payable)).toBe(1610);
    expect(Number(two.net_sales)).toBe(0);
    expect(Number(two.bonus_amount)).toBe(0);
    // SR sees only their own row.
    await as(sr1);
    const mine = (await db.query<any>("SELECT * FROM sr_commission_report(NULL)")).rows;
    expect(mine).toHaveLength(1);
    expect(mine[0].salesman_id).toBe(sr1);
  });

  it("warranty lookup: in/out of warranty, unknown IMEI, claim scoping", async () => {
    await as(sr1);
    const fresh = await one<any>("SELECT * FROM warranty_lookup('111111111111111')");
    expect(fresh.found).toBe(true);
    expect(fresh.in_warranty).toBe(true);
    expect(fresh.warranty_months).toBe(6);
    expect(fresh.retailer_name).toBe("Shop One");
    const old = await one<any>("SELECT * FROM warranty_lookup('333333333333333')");
    expect(old.in_warranty).toBe(false);
    expect(new Date(old.expiry_date).toISOString().slice(0,10)).toBe("2024-07-15");
    const missing = await one<any>("SELECT * FROM warranty_lookup('999999999999999')");
    expect(missing.found).toBe(false);
    await db.query(
      "INSERT INTO warranty_claims(imei,retailer_id,customer_name,problem,created_by) VALUES('111111111111111',$1,'Karim','Display',$2)",
      [retailer1, sr1]);
    const withClaim = await one<any>("SELECT * FROM warranty_lookup('111111111111111')");
    expect(withClaim.claims).toHaveLength(1);
    // Another SR does not see sr1's claim (customer phone privacy).
    await as(sr2);
    const scoped = await one<any>("SELECT * FROM warranty_lookup('111111111111111')");
    expect(scoped.claims).toHaveLength(0);
  });

  it("cheque: pending is not payment, clear pays once, bounce does not", async () => {
    await as(sr1);
    const due0 = Number((await one<{ retailer_due: string }>("SELECT retailer_due($1)", [retailer1])).retailer_due);
    expect(due0).toBe(12000);
    const cheque = (await one<{ record_cheque: string }>(
      "SELECT record_cheque($1,5000,'BRAC Bank','CHQ-1',(now() AT TIME ZONE 'Asia/Dhaka')::date,'', $2)",
      [retailer1, op()])).record_cheque;
    expect(Number((await one<{ retailer_due: string }>("SELECT retailer_due($1)", [retailer1])).retailer_due)).toBe(12000);
    const payment = (await one<{ settle_cheque: string }>("SELECT settle_cheque($1,'cleared')", [cheque])).settle_cheque;
    expect(payment).toBeTruthy();
    expect(Number((await one<{ retailer_due: string }>("SELECT retailer_due($1)", [retailer1])).retailer_due)).toBe(7000);
    await expect(db.query("SELECT settle_cheque($1,'cleared')", [cheque])).rejects.toThrow(/already settled/);
    const bounce = (await one<{ record_cheque: string }>(
      "SELECT record_cheque($1,2000,'BRAC Bank','CHQ-2',(now() AT TIME ZONE 'Asia/Dhaka')::date,'', $2)",
      [retailer1, op()])).record_cheque;
    expect((await one<{ settle_cheque: string | null }>("SELECT settle_cheque($1,'bounced')", [bounce])).settle_cheque).toBeNull();
    expect(Number((await one<{ retailer_due: string }>("SELECT retailer_due($1)", [retailer1])).retailer_due)).toBe(7000);
    await expect(db.query("SELECT settle_cheque($1,'bounced')", [bounce])).rejects.toThrow(/already settled/);
    // Another SR cannot settle sr1's cheque.
    const third = (await one<{ record_cheque: string }>(
      "SELECT record_cheque($1,1000,'BRAC Bank','CHQ-3',(now() AT TIME ZONE 'Asia/Dhaka')::date,'', $2)",
      [retailer1, op()])).record_cheque;
    await as(sr2);
    await expect(db.query("SELECT settle_cheque($1,'cleared')", [third])).rejects.toThrow(/receiver or admin/);
  });

  it("RLS: SR cannot see others' rules, targets, cheques or claims", async () => {
    await as(sr2);
    await db.exec("SET ROLE authenticated");
    try {
      const rules = (await db.query<any>("SELECT salesman_id FROM sr_commission_rules")).rows;
      expect(rules.every((r) => r.salesman_id === null || r.salesman_id === sr2)).toBe(true);
      expect(rules.length).toBeGreaterThan(0); // global/brand/model/product visible
      const targets = (await db.query<any>("SELECT salesman_id FROM sr_targets")).rows;
      expect(targets).toHaveLength(1);
      expect(targets[0].salesman_id).toBe(sr2);
      expect((await db.query<any>("SELECT id FROM cheques")).rows).toHaveLength(0);
      expect((await db.query<any>("SELECT id FROM warranty_claims")).rows).toHaveLength(0);
      // SR cannot write commission rules.
      await expect(db.query("INSERT INTO sr_commission_rules(rate_type,rate) VALUES('percent',50)"))
        .rejects.toThrow(/row-level security/);
    } finally { await db.exec("RESET ROLE"); }
  });

  it("transfer: moves IMEI + qty stock on admin approval; others' stock rejected", async () => {
    await as(sr1);
    const req = (await one<{ request_stock_transfer: string }>(
      "SELECT request_stock_transfer($1,$2::jsonb,'বাজারে লাগবে',$3)",
      [sr2, JSON.stringify([
        { product_id: phone, imeis: ["222222222222222"] },
        { product_id: button, qty: 3 },
      ]), op()])).request_stock_transfer;
    // Not moved until admin decides.
    expect((await one<{ salesman_id: string }>(
      "SELECT salesman_id FROM imei_units WHERE imei='222222222222222'")).salesman_id).toBe(sr1);
    await as(owner);
    const batch = (await one<{ decide_workflow_request: string }>(
      "SELECT decide_workflow_request($1,true,'ঠিক আছে')", [req])).decide_workflow_request;
    expect(batch).toMatch(/^CH-/);
    expect((await one<{ salesman_id: string }>(
      "SELECT salesman_id FROM imei_units WHERE imei='222222222222222'")).salesman_id).toBe(sr2);
    expect(Number((await one<{ holding_qty: number }>("SELECT holding_qty($1,$2)", [sr1, button])).holding_qty)).toBe(16);
    expect(Number((await one<{ holding_qty: number }>("SELECT holding_qty($1,$2)", [sr2, button])).holding_qty)).toBe(8);
    // sr1 cannot request stock that is now sr2's.
    await as(sr1);
    await expect(db.query("SELECT request_stock_transfer($1,$2::jsonb,'',$3)",
      [sr2, JSON.stringify([{ product_id: phone, imeis: ["222222222222222"] }]), op()]))
      .rejects.toThrow(/not with you/);
    // Availability re-validated at finalize: request all 16, return them, approve fails.
    const stale = (await one<{ request_stock_transfer: string }>(
      "SELECT request_stock_transfer($1,$2::jsonb,'',$3)",
      [sr2, JSON.stringify([{ product_id: button, qty: 16 }]), op()])).request_stock_transfer;
    await as(owner);
    await db.query("SELECT return_stock($1,$2::jsonb,NULL,$3)",
      [sr1, JSON.stringify([{ product_id: button, qty: 16 }]), op()]);
    await expect(db.query("SELECT decide_workflow_request($1,true,'ঠিক আছে')", [stale]))
      .rejects.toThrow(/Not enough/);
    expect((await one<{ status: string }>(
      `SELECT status FROM approval_requests WHERE id='${stale}'`)).status).toBe("pending_admin");
  });

  it("backup covers new tables and old backups still restore", async () => {
    await as(owner);
    const exported = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    for (const key of ["sr_commission_rules", "sr_targets", "warranty_claims", "cheques"]) {
      expect(exported.tables).toHaveProperty(key);
    }
    expect(exported.tables.sr_commission_rules).toHaveLength(6);
    expect(exported.tables.cheques).toHaveLength(3);
    const safety = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify(exported), safety.source]);
    expect(Number((await one<{ n: number }>("SELECT count(*)::int n FROM sr_commission_rules")).n)).toBe(6);
    expect(Number((await one<{ n: number }>("SELECT count(*)::int n FROM cheques")).n)).toBe(3);
    expect(Number((await one<{ n: number }>("SELECT count(*)::int n FROM warranty_claims")).n)).toBe(1);
    // Simulate a pre-0030 backup: stored snapshot without the new keys.
    const current = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    const oldTables = { ...current.tables };
    for (const key of ["sr_commission_rules", "sr_targets", "warranty_claims", "cheques"]) delete oldTables[key];
    const oldId = (await one<{ id: string }>(
      "INSERT INTO business_exports(actor,snapshot) VALUES($1,$2::jsonb) RETURNING id",
      [owner, JSON.stringify(oldTables)])).id;
    const safety2 = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify({ format: "firoza-business-data", version: 1, source: oldId,
        exported_at: new Date().toISOString(), tables: oldTables }), safety2.source]);
    expect(Number((await one<{ n: number }>("SELECT count(*)::int n FROM sr_commission_rules")).n)).toBe(0);
    expect(Number((await one<{ n: number }>("SELECT count(*)::int n FROM cheques")).n)).toBe(0);
  });
});
