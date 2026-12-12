import { z } from "zod";
export const ACTION_PERMISSIONS = ["sales", "returns", "retailer_manage", "collect_payment"] as const;
export type ActionPermission = typeof ACTION_PERMISSIONS[number];
export type AccessPermissions = Record<ActionPermission, boolean>;
export const DEFAULT_PERMISSIONS: AccessPermissions = { sales: true, returns: true, retailer_manage: true, collect_payment: true };
// Mirror of the DB app_role enum (0032). Role capabilities are enforced in
// PostgreSQL (RLS + RPC gates); this map is for UI show/hide only.
//  - manager: decide approvals/credit exceptions, all-SR commission and
//    credit-score views, bank balances, monthly closings.
//  - accountant: bank balances, monthly closings, profit summary,
//    read-only operational data. No writes, no approvals.
//  - cost_price, dealer risk, backup/reset and user access stay admin-only
//    for every other role.
export const APP_ROLES = ["admin", "salesman", "manager", "accountant"] as const;
export type AppRole = typeof APP_ROLES[number];
export const ROLE_CAPABILITIES: Record<AppRole, { approve: boolean; reports: boolean; bank: boolean }> = {
  admin: { approve: true, reports: true, bank: true },
  manager: { approve: true, reports: true, bank: true },
  accountant: { approve: false, reports: true, bank: true },
  salesman: { approve: false, reports: false, bank: false },
};
export const accessSchema = z.object({ userId: z.string().uuid(), role: z.enum(APP_ROLES), active: z.boolean(), permissions: z.object({ sales: z.boolean(), returns: z.boolean(), retailer_manage: z.boolean(), collect_payment: z.boolean() }).strict(), reason: z.string().trim().min(3).max(500), confirmed: z.literal(true) });
