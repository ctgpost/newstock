import { describe, it, expect } from "vitest";
import { BUSINESS_TABLES, parseBusinessBackup, RESET_PHRASE, RESTORE_PHRASE } from "./settings-data";
const valid = () => ({ format: "firoza-business-data", version: 1, source: "11111111-1111-4111-8111-111111111111", exported_at: "2026-11-02T00:00:00Z", tables: Object.fromEntries(BUSINESS_TABLES.map((t) => [t, []])) });
describe("business backup safeguards", () => {
  it("includes business lists, sales, stock and money entries but not login accounts", () => {
    const backup = parseBusinessBackup(JSON.stringify(valid()));
    expect(Object.keys(backup.tables)).toEqual(["products", "retailers", "imei_units", "sales", "stock_movements", "retailer_payments", "deposits", "dealer_blocks", "dealer_risk_assessments", "suppliers", "purchases", "supplier_payments", "expenses", "retailer_returns", "product_brands", "product_models", "business_profile", "approval_requests", "approval_events", "credit_limit_exceptions", "credit_limit_exception_events", "dealer_ai_access", "sr_commission_rules", "sr_targets", "warranty_claims", "cheques", "branches", "bank_accounts", "monthly_closings", "attendance", "retailer_visits", "price_protection_claims", "payment_promises", "emi_plans", "emi_installments", "service_jobs", "product_price_history"]);
    expect(() => parseBusinessBackup(JSON.stringify({ ...valid(), tables: { ...valid().tables, user_roles: [] } }))).toThrow();
  });
  it("rejects incomplete snapshots rather than silently losing lists", () => {
    expect(() => parseBusinessBackup(JSON.stringify({ ...valid(), tables: { products: [] } }))).toThrow();
  });
  it("requires distinct typed reset and restore confirmations", () => {
    expect(RESET_PHRASE).toBe("RESET FIROZA"); expect(RESTORE_PHRASE).toBe("RESTORE FIROZA");
  });
});