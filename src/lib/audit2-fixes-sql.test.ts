import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, describe, it, expect } from "vitest";

const owner = "11111111-1111-4111-8111-111111111111";
const sr = "22222222-2222-4222-8222-222222222222";
const brand = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const model = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const product = "66666666-6666-4666-8666-666666666666";
const retailer = "44444444-4444-4444-8444-444444444444";
const supplier = "55555555-5555-4555-8555-555555555555";

// 0028: cost_price privacy + backup coverage + SR location erasure.
describe("0028 cost and backup coverage (all migrations, PGlite)", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_user_meta_data jsonb DEFAULT '{}'); CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('app.user',true),'')::uuid $$; GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;`);
    const files = readdirSync("drizzle/migrations").filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) await db.exec(readFileSync(`drizzle/migrations/${f}`, "utf8"));
    await db.query(`INSERT INTO auth.users(id) VALUES('${owner}'),('${sr}')`);
    await db.query("SELECT set_config('app.user',$1,false)", [owner]);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'test seed',true)", [sr]);
    await db.exec(`
      INSERT INTO product_brands(id,name) VALUES('${brand}','ACME');
      INSERT INTO product_models(id,brand_id,name) VALUES('${model}','${brand}','X1');
      INSERT INTO products(id,name,model,brand_id,model_id,price,cost_price,is_smartphone,stock_qty)
        VALUES('${product}','ACME X1','X1','${brand}','${model}',20000,15000,false,0);
      INSERT INTO suppliers(id,name) VALUES('${supplier}','Distributor');
      INSERT INTO retailers(id,name,salesman_id,credit_limit) VALUES('${retailer}','Shop','${sr}',100000);
      UPDATE business_profile SET name='MY SHOP', address='Somewhere', phone='01';
    `);
  }, 120000);
  afterAll(async () => { await db?.close(); });
  async function as(user: string) { await db.query("SELECT set_config('app.user',$1,false)", [user]); }
  async function one<T = any>(sql: string, params: any[] = []) { return (await db.query<T>(sql, params)).rows[0] as T; }
  async function asAuthenticated(user: string) {
    await as(user);
    await db.exec("SET ROLE authenticated");
    try { return await one<{ products_for_caller: any[] }>("SELECT products_for_caller()"); }
    finally { await db.exec("RESET ROLE"); }
  }

  it("SR cannot read cost_price directly or via RPC; owner can via RPC only", async () => {
    // Direct table reads as the API role: cost column denied, other columns fine.
    await as(sr);
    await db.exec("SET ROLE authenticated");
    try {
      await expect(db.query("SELECT cost_price FROM products")).rejects.toThrow(/permission denied/);
      await expect(db.query("SELECT * FROM products")).rejects.toThrow(/permission denied/);
      await expect(db.query("SELECT cost_price FROM imei_units")).rejects.toThrow(/permission denied/);
      await expect(db.query("SELECT cost_price FROM stock_movements")).rejects.toThrow(/permission denied/);
      const rows = (await db.query<{ name: string; price: string }>("SELECT name, price FROM products")).rows;
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]?.price)).toBe(20000);
    } finally { await db.exec("RESET ROLE"); }

    const srView = (await asAuthenticated(sr)).products_for_caller;
    expect(srView).toHaveLength(1);
    expect(srView[0].cost_price).toBeNull();
    expect(Number(srView[0].price)).toBe(20000);

    // Owner is also 'authenticated' via PostgREST: direct cost read denied,
    // but the RPC returns the real cost.
    await as(owner);
    await db.exec("SET ROLE authenticated");
    try {
      await expect(db.query("SELECT cost_price FROM products")).rejects.toThrow(/permission denied/);
    } finally { await db.exec("RESET ROLE"); }
    const ownerView = (await asAuthenticated(owner)).products_for_caller;
    expect(Number(ownerView[0].cost_price)).toBe(15000);
  });

  it("purchase/sale RPCs still work and activity history carries no cost", async () => {
    await as(owner);
    await one("SELECT record_purchase($1,$2::jsonb,0,'2026-12-01',$3)",
      [supplier, JSON.stringify([{ product_id: product, cost_price: 14000, qty: 5 }]),
       "a0000000-0000-4000-8000-000000000801"]);
    const p = await one<{ stock_qty: number; cost_price: string }>(`SELECT stock_qty, cost_price FROM products WHERE id='${product}'`);
    expect(p.stock_qty).toBe(5);
    expect(Number(p.cost_price)).toBe(14000);
    const leaked = await one<{ n: number }>(
      "SELECT count(*)::int n FROM activity_history WHERE entity IN ('products','imei_units','stock_movements') AND (before_data ? 'cost_price' OR after_data ? 'cost_price')");
    expect(leaked.n).toBe(0);
  });

  it("SR can erase own last location coordinates", async () => {
    await as(sr);
    await db.exec("SET ROLE authenticated");
    try {
      await db.query(`INSERT INTO sr_locations(salesman_id,latitude,longitude,accuracy,speed,heading,is_sharing)
        VALUES('${sr}',23.8,90.4,5,1,90,true)`);
      await db.query(`UPDATE sr_locations SET is_sharing=false, latitude=NULL, longitude=NULL,
        accuracy=NULL, speed=NULL, heading=NULL WHERE salesman_id='${sr}'`);
      const row = (await db.query<{ latitude: number | null; is_sharing: boolean }>(
        `SELECT latitude, is_sharing FROM sr_locations WHERE salesman_id='${sr}'`)).rows[0];
      expect(row?.latitude).toBeNull();
      expect(row?.is_sharing).toBe(false);
    } finally { await db.exec("RESET ROLE"); }
  });

  it("snapshot covers catalog/profile/workflow tables and restore round-trips them", async () => {
    await as(owner);
    // A pending approval + credit exception + AI denial row to round-trip.
    const approval = (await one<{ submit_workflow_request: string }>(
      "SELECT submit_workflow_request('issue',$1,$2::jsonb,'seed',$3)",
      [sr, JSON.stringify({ items: [{ product_id: product, qty: 1 }] }),
       "a0000000-0000-4000-8000-000000000802"])).submit_workflow_request;
    await db.exec(`
      INSERT INTO credit_limit_exceptions(retailer_id,salesman_id,requested_by,payload,current_due,over_limit_amount,reason,status)
        VALUES('${retailer}','${sr}','${sr}','{}',0,5000,'seed','approved');
      INSERT INTO dealer_ai_access(id,denial_message,status) VALUES(true,'denied',403);
    `);
    const exported = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    for (const key of ["product_brands", "product_models", "business_profile", "approval_requests",
      "approval_events", "credit_limit_exceptions", "credit_limit_exception_events", "dealer_ai_access"]) {
      expect(exported.tables).toHaveProperty(key);
    }
    expect(exported.tables.product_brands).toHaveLength(9); // 8 seeded + ACME
    expect(exported.tables.business_profile[0].name).toBe("MY SHOP");

    const safety = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify(exported), safety.source]);

    expect((await one<{ n: number }>("SELECT count(*)::int n FROM product_brands")).n).toBe(9);
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM product_models")).n).toBe(1);
    const restored = await one<{ brand_id: string; stock_qty: number }>(
      `SELECT brand_id, stock_qty FROM products WHERE id='${product}'`);
    expect(restored.brand_id).toBe(brand);
    expect(restored.stock_qty).toBe(5);
    expect((await one<{ status: string }>(
      `SELECT status FROM approval_requests WHERE id='${approval}'`)).status).toBe("pending_sr");
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM approval_events")).n).toBeGreaterThan(0);
    expect((await one<{ status: string }>(
      "SELECT status FROM credit_limit_exceptions")).status).toBe("approved");
    expect((await one<{ name: string }>("SELECT name FROM business_profile")).name).toBe("MY SHOP");
    // AI denial state is recorded in the snapshot but never reapplied.
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM dealer_ai_access")).n).toBe(0);
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM profiles")).n).toBe(2);
  });

  it("old 14-table backup still restores (catalog references detached)", async () => {
    await as(owner);
    const current = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    // Simulate a pre-0028 export: only the 14 old keys, stored authentically.
    const oldTables: Record<string, unknown> = {};
    for (const key of ["products", "retailers", "imei_units", "sales", "stock_movements",
      "retailer_payments", "deposits", "dealer_blocks", "dealer_risk_assessments", "suppliers",
      "purchases", "supplier_payments", "expenses", "retailer_returns"]) {
      oldTables[key] = current.tables[key];
    }
    const oldId = (await one<{ id: string }>(
      "INSERT INTO business_exports(actor,snapshot) VALUES($1,$2::jsonb) RETURNING id",
      [owner, JSON.stringify(oldTables)])).id;
    const oldBackup = { format: "firoza-business-data", version: 1, source: oldId,
      exported_at: new Date().toISOString(), tables: oldTables };
    const safety = (await one<{ export_business_data: any }>("SELECT export_business_data()")).export_business_data;
    await db.query("SELECT restore_business_data('RESTORE FIROZA',$1::jsonb,$2)",
      [JSON.stringify(oldBackup), safety.source]);
    const p = await one<{ brand_id: string | null; name: string }>(
      `SELECT brand_id, name FROM products WHERE id='${product}'`);
    expect(p.name).toBe("ACME X1");
    expect(p.brand_id).toBeNull();
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM product_brands")).n).toBe(0);
    // Letterhead falls back to the seeded default for old backups.
    expect((await one<{ name: string }>("SELECT name FROM business_profile")).name).toBe("FIROZA ENTERPRISE");
  });
});
