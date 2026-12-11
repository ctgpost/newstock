import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, describe, it, expect } from "vitest";

const owner = "11111111-1111-4111-8111-111111111111";
const sr = "22222222-2222-4222-8222-222222222222";
const retailer = "44444444-4444-4444-8444-444444444444";
const ownerRetailer = "44444444-4444-4444-8444-444444444445";
const button = "77777777-7777-4777-8777-777777777777"; // price 3000, floor 2500
const oldStock = "77777777-7777-4777-8777-777777777778";
const freshStock = "77777777-7777-4777-8777-777777777779";
let opSeq = 0;
const op = () => `a0000000-0000-4000-8000-${String(++opSeq).padStart(12, "0")}`;

// 0029: floor price, discount approval, slow-moving stock.
describe("0029 phase1 features (all migrations, PGlite)", () => {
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
      INSERT INTO products(id,name,is_smartphone,price,min_price,stock_qty) VALUES
        ('${button}','Button Phone',false,3000,2500,0),
        ('${oldStock}','Old Model',false,5000,NULL,3),
        ('${freshStock}','Fresh Model',false,5000,NULL,3);
      INSERT INTO retailers(id,name,salesman_id,credit_limit) VALUES
        ('${retailer}','Shop','${sr}',NULL),
        ('${ownerRetailer}','Owner Shop','${owner}',NULL);
      INSERT INTO stock_movements(salesman_id,product_id,kind,qty,unit_price,txn_date) VALUES
        ('${owner}','${oldStock}','purchase',3,4000,(now() AT TIME ZONE 'Asia/Dhaka')::date-60),
        ('${owner}','${freshStock}','purchase',3,4000,(now() AT TIME ZONE 'Asia/Dhaka')::date-2),
        ('${owner}','${button}','issue',2,3000,(now() AT TIME ZONE 'Asia/Dhaka')::date);
    `);
    await db.query("SELECT receive_stock($1,10,'opening','seed',NULL,NULL)", [button]);
    await db.query("SELECT issue_stock($1,$2::jsonb,NULL,$3)",
      [sr, JSON.stringify([{ product_id: button, qty: 10 }]), op()]);
  }, 120000);
  afterAll(async () => { await db?.close(); });
  async function as(user: string) { await db.query("SELECT set_config('app.user',$1,false)", [user]); }
  async function one<T = any>(sql: string, params: any[] = []) { return (await db.query<T>(sql, params)).rows[0] as T; }
  const sale = (unitPrice: number, paid: number, mode = "fixed", value = 0, approval: string | null = null, who = retailer) =>
    db.query("SELECT record_sale_v2($1,$2::jsonb,$3,$4,$5,NULL,NULL,$6,$7)",
      [who, JSON.stringify([{ product_id: button, qty: 1, unit_price: unitPrice }]), paid, mode, value, op(), approval]);

  it("min_price is readable by SR, cost_price still is not", async () => {
    await as(sr);
    await db.exec("SET ROLE authenticated");
    try {
      const rows = (await db.query<{ min_price: string }>(`SELECT min_price FROM products WHERE id='${button}'`)).rows;
      expect(Number(rows[0]?.min_price)).toBe(2500);
      await expect(db.query("SELECT cost_price FROM products")).rejects.toThrow(/permission denied/);
    } finally { await db.exec("RESET ROLE"); }
    const view = (await one<{ products_for_caller: any[] }>("SELECT products_for_caller()")).products_for_caller;
    expect(Number(view.find((p) => p.id === button).min_price)).toBe(2500);
  });

  it("below-floor SR sale is rejected without approval, including direct record_sale", async () => {
    await as(sr);
    await expect(sale(2400, 2400)).rejects.toThrow(/Discount approval required/);
    await expect(db.query("SELECT record_sale($1,$2::jsonb,2400,0,NULL,$3)",
      [retailer, JSON.stringify([{ product_id: button, qty: 1, unit_price: 2400 }]), op()]))
      .rejects.toThrow(/Discount approval required/);
    // At/above the floor with no discount sells normally.
    await expect(sale(2500, 2500)).resolves.toBeTruthy();
  });

  it("approved discount approval allows the exact cart once; reuse is rejected", async () => {
    await as(sr);
    const req = (await one<{ request_discount_approval: string }>(
      "SELECT request_discount_approval($1,$2::jsonb,2400,'fixed',0,NULL,'পুরনো স্টক ছাড়তে হবে')",
      [retailer, JSON.stringify([{ product_id: button, qty: 1, unit_price: 2400 }])])).request_discount_approval;
    // Still blocked while pending.
    await expect(sale(2400, 2400, "fixed", 0, req)).rejects.toThrow(/not found or already used/);
    await as(owner);
    expect((await one<{ decide_workflow_request: string }>(
      "SELECT decide_workflow_request($1,true,'ঠিক আছে')", [req])).decide_workflow_request).toBe("approved");
    await as(sr);
    await expect(sale(2400, 2400, "fixed", 0, req)).resolves.toBeTruthy();
    expect((await one<{ status: string }>(
      `SELECT status FROM approval_requests WHERE id='${req}'`)).status).toBe("consumed");
    await expect(sale(2400, 2400, "fixed", 0, req)).rejects.toThrow(/not found or already used/);
  });

  it("discount over 10% needs approval; small discount does not", async () => {
    await as(sr);
    await expect(sale(3000, 2600, "fixed", 400)).rejects.toThrow(/Discount approval required/);
    await expect(sale(3000, 2400, "percent", 20)).rejects.toThrow(/Discount approval required/);
    await expect(db.query(
      "SELECT request_discount_approval($1,$2::jsonb,2800,'fixed',200,NULL,'ছোট ছাড়')",
      [retailer, JSON.stringify([{ product_id: button, qty: 1, unit_price: 3000 }])]))
      .rejects.toThrow(/not required/);
    await expect(sale(3000, 2700, "fixed", 300)).resolves.toBeTruthy(); // exactly 10%
  });

  it("admin bypasses floor and discount approval", async () => {
    await as(owner);
    await expect(sale(2000, 1500, "fixed", 500, null, ownerRetailer)).resolves.toBeTruthy();
  });

  it("slow_moving_stock returns only old stock and is admin-only", async () => {
    await as(sr);
    await expect(db.query("SELECT * FROM slow_moving_stock(30)")).rejects.toThrow(/Admin only/);
    await as(owner);
    const rows = (await db.query<any>("SELECT * FROM slow_moving_stock(30)")).rows;
    const old = rows.find((r) => r.product_id === oldStock);
    expect(old).toBeTruthy();
    expect(old.warehouse_qty).toBe(3);
    expect(old.total_qty).toBe(3);
    expect(old.days).toBeGreaterThanOrEqual(59);
    expect(rows.find((r) => r.product_id === freshStock)).toBeUndefined();
    expect(rows.find((r) => r.product_id === button)).toBeUndefined();
  });
});
