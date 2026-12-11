import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, afterAll, describe, it, expect } from "vitest";

const owner = "11111111-1111-4111-8111-111111111111";
const sr = "22222222-2222-4222-8222-222222222222";
const stranger = "33333333-3333-4333-8333-333333333333";
const retailer = "44444444-4444-4444-8444-444444444444";

// 0027 audit security fixes, exercised against the full migration chain.
describe("0027 audit security fixes (all migrations, PGlite)", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_user_meta_data jsonb DEFAULT '{}'); CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('app.user',true),'')::uuid $$;`);
    const files = readdirSync("drizzle/migrations").filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) await db.exec(readFileSync(`drizzle/migrations/${f}`, "utf8"));
  }, 120000);
  afterAll(async () => { await db?.close(); });
  async function as(user: string | null) { await db.query("SELECT set_config('app.user',$1,false)", [user ?? ""]); }
  async function one<T = any>(sql: string, params: any[] = []) { return (await db.query<T>(sql, params)).rows[0] as T; }

  it("first user bootstraps as active admin; later signups are inactive with no role", async () => {
    await db.query(`INSERT INTO auth.users(id) VALUES('${owner}')`);
    expect(await one(`SELECT active FROM profiles WHERE id='${owner}'`)).toEqual({ active: true });
    expect((await one<{ role: string }>(`SELECT role FROM user_roles WHERE user_id='${owner}'`)).role).toBe("admin");

    await db.query(`INSERT INTO auth.users(id) VALUES('${sr}'),('${stranger}')`);
    for (const id of [sr, stranger]) {
      expect((await one<{ active: boolean }>(`SELECT active FROM profiles WHERE id='${id}'`)).active).toBe(false);
      expect((await one<{ n: number }>(`SELECT count(*)::int n FROM user_roles WHERE user_id='${id}'`)).n).toBe(0);
    }

    // The owner can still activate a pending account through the audited RPC
    // (this is also the path createSalesman now uses).
    await as(owner);
    await db.query("SELECT manage_user_access($1,'salesman',true,'{}'::jsonb,'Activate salesman',true)", [sr]);
    expect((await one<{ active: boolean }>(`SELECT active FROM profiles WHERE id='${sr}'`)).active).toBe(true);
    expect((await one<{ role: string }>(`SELECT role FROM user_roles WHERE user_id='${sr}'`)).role).toBe("salesman");
    // ...while the unapproved stranger stays locked out.
    expect((await one<{ ok: boolean }>(`SELECT public.user_can('${stranger}','sales') ok`)).ok).toBe(false);
  });

  it("non-admin cannot set or raise retailer credit terms; owner can", async () => {
    await as(sr);
    await db.query(`INSERT INTO retailers(id,name,salesman_id) VALUES('${retailer}','Shop','${sr}')`);
    // NULL credit_limit means unlimited, so setting any cap (or extending
    // due_days past the 30-day default) on insert is owner-only too.
    // SR-set terms are forced safe: cap 0 (NULL would be unlimited), due<=30.
    await db.query(`INSERT INTO retailers(name,salesman_id,credit_limit,due_days) VALUES('Sneaky','${sr}',999999,365)`);
    const sneaky = await one<{ credit_limit: string; due_days: number }>(`SELECT credit_limit, due_days FROM retailers WHERE name='Sneaky'`);
    expect(Number(sneaky.credit_limit)).toBe(0);
    expect(sneaky.due_days).toBe(30);
    const shop = await one<{ credit_limit: string }>(`SELECT credit_limit FROM retailers WHERE id='${retailer}'`);
    expect(Number(shop.credit_limit)).toBe(0);
    await expect(db.query(`UPDATE retailers SET credit_limit=999999 WHERE id='${retailer}'`))
      .rejects.toThrow("can only be changed by the owner");
    await expect(db.query(`UPDATE retailers SET due_days=365 WHERE id='${retailer}'`))
      .rejects.toThrow("can only be changed by the owner");
    // Ordinary retailer edits by the owning salesman still work.
    await db.query(`UPDATE retailers SET phone='01' WHERE id='${retailer}'`);

    await as(owner);
    await db.query(`UPDATE retailers SET credit_limit=5000, due_days=15 WHERE id='${retailer}'`);
    const row = await one<{ credit_limit: string; due_days: number }>(`SELECT credit_limit, due_days FROM retailers WHERE id='${retailer}'`);
    expect(Number(row.credit_limit)).toBe(5000);
    expect(row.due_days).toBe(15);
  });

  it("dealer-risk activity is not scoped to the retailer's salesman, and old leaks are scrubbed", async () => {
    await as(owner);
    await db.query(`INSERT INTO dealer_risk_assessments(retailer_id,score,reason_bn,reason_en,action_bn,action_en,assessed_by,model,facts)
      VALUES('${retailer}',90,'ঝুঁকি','risk','বন্ধ','block','${owner}','test','{}')`);
    await db.query(`INSERT INTO dealer_blocks(retailer_id,blocked,confirmed_by) VALUES('${retailer}',true,'${owner}')`);
    const rows = (await db.query<{ entity: string; salesman_id: string | null }>(
      `SELECT entity, salesman_id FROM activity_history WHERE entity IN ('dealer_risk_assessments','dealer_blocks') ORDER BY entity`)).rows;
    expect(rows).toEqual([
      { entity: "dealer_blocks", salesman_id: null },
      { entity: "dealer_risk_assessments", salesman_id: null },
    ]);

    // A row leaked before 0027 is nulled when the migration is (re-)applied,
    // which also proves the migration is safe to re-run.
    await db.query(`INSERT INTO activity_history(event_type,entity,actor_id,salesman_id) VALUES('INSERT','dealer_risk_assessments','${owner}','${sr}')`);
    await db.exec(readFileSync("drizzle/migrations/0027_audit_security_fixes.sql", "utf8"));
    expect((await one<{ n: number }>(
      `SELECT count(*)::int n FROM activity_history WHERE entity LIKE 'dealer_%' AND salesman_id IS NOT NULL`)).n).toBe(0);
  });

  it("inactive-account restrictive policies cover the post-0011 tables", async () => {
    const rows = (await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_policies WHERE schemaname='public' AND policyname='active_account_required'
       AND tablename IN ('product_brands','product_models','approval_requests','approval_events',
                         'credit_limit_exceptions','credit_limit_exception_events','activity_history','sr_locations')
       ORDER BY tablename`)).rows;
    expect(rows.map((r) => r.tablename)).toEqual([
      "activity_history", "approval_events", "approval_requests", "credit_limit_exception_events",
      "credit_limit_exceptions", "product_brands", "product_models", "sr_locations",
    ]);
  });

  it("business reset clears approval and credit-exception rows instead of FK-failing", async () => {
    await as(owner);
    const req = (await one<{ id: string }>(
      `INSERT INTO approval_requests(request_type,salesman_id,created_by,payload,status)
       VALUES('stock_return','${sr}','${owner}','{}','pending_admin') RETURNING id`)).id;
    await db.query(`INSERT INTO approval_events(request_id,actor_id,action) VALUES($1,'${owner}','requested')`, [req]);
    await db.query(`INSERT INTO credit_limit_exceptions(retailer_id,salesman_id,requested_by,payload,current_due,over_limit_amount,reason)
      VALUES('${retailer}','${sr}','${sr}','{}',0,100,'test')`);

    const backup = (await one<{ export_business_data: { source: string } }>("SELECT export_business_data()")).export_business_data;
    await db.query("SELECT reset_business_data('RESET FIROZA',$1)", [backup.source]);

    for (const table of ["retailers", "approval_requests", "approval_events", "credit_limit_exceptions", "credit_limit_exception_events"]) {
      expect((await one<{ n: number }>(`SELECT count(*)::int n FROM ${table}`)).n, table).toBe(0);
    }
    // Accounts survive a business reset.
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM profiles")).n).toBe(3);
  });
});
