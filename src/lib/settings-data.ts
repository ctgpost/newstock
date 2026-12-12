import { z } from "zod";

export const BUSINESS_TABLES = ["products", "retailers", "imei_units", "sales", "stock_movements", "retailer_payments", "deposits", "dealer_blocks", "dealer_risk_assessments", "suppliers", "purchases", "supplier_payments", "expenses", "retailer_returns", "product_brands", "product_models", "business_profile", "approval_requests", "approval_events", "credit_limit_exceptions", "credit_limit_exception_events", "dealer_ai_access", "sr_commission_rules", "sr_targets", "warranty_claims", "cheques", "branches", "bank_accounts", "monthly_closings", "attendance", "retailer_visits", "price_protection_claims", "payment_promises", "emi_plans", "emi_installments", "service_jobs", "product_price_history"] as const;
export const RESET_PHRASE = "RESET FIROZA";
export const RESTORE_PHRASE = "RESTORE FIROZA";
export const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const row = z.record(z.string(), z.unknown());
export const backupSchema = z.object({
  format: z.literal("firoza-business-data"),
  version: z.literal(1),
  source: z.string().uuid(),
  exported_at: z.string().datetime({ offset: true }),
  tables: z.object({
    products: z.array(row), retailers: z.array(row), imei_units: z.array(row),
    sales: z.array(row), stock_movements: z.array(row), retailer_payments: z.array(row),
    deposits: z.array(row), dealer_blocks: z.array(row), dealer_risk_assessments: z.array(row),
    // Added with the accounting tables (0011); defaulted so older backups still parse.
    suppliers: z.array(row).default([]), purchases: z.array(row).default([]),
    supplier_payments: z.array(row).default([]), expenses: z.array(row).default([]),
    retailer_returns: z.array(row).default([]),
    // Added in 0028 (catalog, letterhead, workflow tables); defaulted so
    // older 14-table backups still parse.
    product_brands: z.array(row).default([]), product_models: z.array(row).default([]),
    business_profile: z.array(row).default([]),
    approval_requests: z.array(row).default([]), approval_events: z.array(row).default([]),
    credit_limit_exceptions: z.array(row).default([]),
    credit_limit_exception_events: z.array(row).default([]),
    dealer_ai_access: z.array(row).default([]),
    // Added in 0030 (commission/target, warranty, cheques); defaulted so
    // older backups still parse.
    sr_commission_rules: z.array(row).default([]), sr_targets: z.array(row).default([]),
    warranty_claims: z.array(row).default([]), cheques: z.array(row).default([]),
    // Added in 0031 (branches, bank, closing, attendance/visits, price
    // claims); portal tokens are secrets and never backed up.
    branches: z.array(row).default([]), bank_accounts: z.array(row).default([]),
    monthly_closings: z.array(row).default([]), attendance: z.array(row).default([]),
    retailer_visits: z.array(row).default([]),
    price_protection_claims: z.array(row).default([]),
    // Added in 0032 (promises, EMI, service jobs, price history);
    // defaulted so older backups still parse.
    payment_promises: z.array(row).default([]), emi_plans: z.array(row).default([]),
    emi_installments: z.array(row).default([]), service_jobs: z.array(row).default([]),
    product_price_history: z.array(row).default([]),
  }).strict(),
}).strict();
export type BusinessBackup = z.infer<typeof backupSchema>;
export function parseBusinessBackup(text: string): BusinessBackup {
  if (new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) throw new Error("Backup exceeds 20 MB");
  return backupSchema.parse(JSON.parse(text));
}
export function backupCounts(backup: BusinessBackup) {
  return BUSINESS_TABLES.map((table) => ({ table, count: backup.tables[table].length }));
}
export const recordSchema = z.object({
  table: z.enum(["products", "retailers", "profiles", "sales", "retailer_payments", "deposits", "stock_movements", "imei_units", "purchases", "supplier_payments", "expenses", "retailer_returns"]),
  id: z.string().uuid(), action: z.enum(["update", "delete"]),
  values: z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean(), z.null()])).default({}), reason: z.string().trim().min(3).max(500),
});