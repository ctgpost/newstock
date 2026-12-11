import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bell } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useMe } from "@/lib/me";
import { useDashboardInsights, isLowStock } from "@/lib/dashboard";
import { formatInteger, money } from "@/lib/imei";

/**
 * In-app notification bell (no push/SMS — those need a gateway; this reads
 * existing tables under the caller's RLS). Admin sees pending approvals,
 * credit exceptions, discount approvals, overdue retailers, low stock and
 * cheques due soon (graceful if the cheques table does not exist yet);
 * an SR sees own pending confirmations and own overdue retailers.
 */
type Item = { key: string; label: string; detail: string; to: string; count: number };

const dhakaDate = (offsetDays = 0) => {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
};

export function NotificationBell() {
  const { data: me } = useMe();
  const [open, setOpen] = useState(false);
  const insights = useDashboardInsights();
  const { data: counts } = useQuery({
    queryKey: ["notification-counts", me?.id, me?.isAdmin],
    enabled: !!me?.active,
    refetchInterval: 60000,
    queryFn: async () => {
      const db = supabase as any;
      const count = async (table: string, build: (q: any) => any): Promise<number> => {
        try {
          const { count: n, error } = await build(db.from(table).select("id", { count: "exact", head: true }));
          return error ? 0 : (n ?? 0);
        } catch { return 0; }
      };
      const [approvals, discountApprovals, creditExceptions, chequesDue] = await Promise.all([
        me?.isAdmin
          ? count("approval_requests", (q) => q.in("status", ["pending_admin", "awaiting_admin_finalize"]).neq("request_type", "discount"))
          : count("approval_requests", (q) => q.eq("status", "pending_sr")),
        me?.isAdmin
          ? count("approval_requests", (q) => q.eq("request_type", "discount").eq("status", "pending_admin"))
          : Promise.resolve(0),
        me?.isAdmin
          ? count("credit_limit_exceptions", (q) => q.eq("status", "pending"))
          : Promise.resolve(0),
        // Cheques may not exist on older databases — count() swallows errors.
        count("cheques", (q) => q.gte("cheque_date", dhakaDate()).lte("cheque_date", dhakaDate(3)).eq("status", "pending")),
      ]);
      return { approvals, discountApprovals, creditExceptions, chequesDue };
    },
  });
  if (!me?.active) return null;
  const overdue = insights.data?.overdue ?? [];
  const lowStock = me.isAdmin ? (insights.data?.lowStock ?? []).filter((p) => isLowStock(p.qty, p.low_stock_threshold)) : [];
  const items: Item[] = [
    ...(counts?.approvals ? [{ key: "approvals", label: me.isAdmin ? "অনুমোদনের অপেক্ষায়" : "আপনার নিশ্চিতকরণ বাকি", detail: `${formatInteger(counts.approvals)}টি অনুরোধ`, to: "/settlement", count: counts.approvals }] : []),
    ...(counts?.discountApprovals ? [{ key: "discount", label: "ছাড়ের অনুমোদন বাকি", detail: `${formatInteger(counts.discountApprovals)}টি অনুরোধ`, to: "/settlement", count: counts.discountApprovals }] : []),
    ...(counts?.creditExceptions ? [{ key: "credit", label: "ক্রেডিট সীমা ছাড়ের অনুরোধ", detail: `${formatInteger(counts.creditExceptions)}টি অপেক্ষমাণ`, to: "/sales", count: counts.creditExceptions }] : []),
    ...(counts?.chequesDue ? [{ key: "cheques", label: "চেকের তারিখ আসন্ন (৩ দিনের মধ্যে)", detail: `${formatInteger(counts.chequesDue)}টি চেক`, to: "/cheques", count: counts.chequesDue }] : []),
    ...(overdue.length ? [{ key: "overdue", label: "মেয়াদোত্তীর্ণ বাকি (৩০+ দিন)", detail: `${formatInteger(overdue.length)} দোকান · ${money(insights.data?.overdueTotal ?? 0)}`, to: "/cheques", count: overdue.length }] : []),
    ...(lowStock.length ? [{ key: "lowstock", label: "স্টক কম", detail: `${formatInteger(lowStock.length)}টি পণ্য সীমার নিচে`, to: "/products", count: lowStock.length }] : []),
  ];
  const total = items.reduce((a, i) => a + i.count, 0);
  return (
    <span className="relative inline-flex">
      <button type="button" aria-label={`বিজ্ঞপ্তি${total ? ` (${total}টি)` : ""}`} aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="relative inline-flex h-9 w-9 items-center justify-center rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80">
        <Bell className="h-4 w-4" />
        {total > 0 && <span className="absolute -right-1 -top-1 min-w-5 rounded-full bg-destructive px-1 text-center text-[10px] font-bold leading-5 text-destructive-foreground">{total > 99 ? "৯৯+" : formatInteger(total)}</span>}
      </button>
      {open && (
        <>
          <button type="button" aria-label="বন্ধ করুন" className="fixed inset-0 z-30 cursor-default" onClick={() => setOpen(false)} />
          <span className="absolute right-0 top-11 z-40 block w-72 max-w-[85vw] rounded-xl border bg-card p-2 text-card-foreground shadow-xl">
            <span className="block px-2 py-1 text-sm font-bold">বিজ্ঞপ্তি</span>
            {items.length === 0
              ? <span className="block px-2 py-3 text-sm text-muted-foreground">কোনো বিজ্ঞপ্তি নেই।</span>
              : items.map((i) => (
                <Link key={i.key} to={i.to} onClick={() => setOpen(false)} className="flex items-center justify-between gap-2 rounded-lg px-2 py-2 text-sm hover:bg-muted">
                  <span className="min-w-0"><span className="block font-semibold">{i.label}</span><span className="block text-xs text-muted-foreground">{i.detail}</span></span>
                  <span className="shrink-0 rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-bold text-destructive">{formatInteger(i.count)}</span>
                </Link>
              ))}
            <span className="block px-2 pb-1 pt-2 text-[11px] text-muted-foreground">Push/SMS বিজ্ঞপ্তি এখনো নেই — অ্যাপ খুললেই এখানে দেখা যাবে।</span>
          </span>
        </>
      )}
    </span>
  );
}
