import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useRetailers } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { money, formatInteger } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export const Route = createFileRoute("/_authenticated/emi")({
  head: () => pageHead("কিস্তি (EMI)", "FIROZA ENTERPRISE retailer installment plans and collections."),
  component: Emi,
});

const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const fmt = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { dateStyle: "medium" });
type Plan = { id: string; retailer_id: string; total: number; installments: number; start_date: string; note: string | null; status?: string; created_at: string };
type Installment = { id: string; plan_id: string; seq?: number; due_date: string; amount: number; paid_amount: number; status: string; paid_at: string | null };
const METHODS = ["cash", "bank", "bkash", "nagad", "other"] as const;

function Emi() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: retailers = [] } = useRetailers();
  const [form, setForm] = useState({ retailer_id: "", total: "", installments: "6", start_date: todayDhaka(), note: "" });
  const [busy, setBusy] = useState(false);
  const [paying, setPaying] = useState<Installment | null>(null);
  const [payForm, setPayForm] = useState({ amount: "", method: "cash" });

  const plans = useQuery({
    queryKey: ["emi-plans"],
    queryFn: async (): Promise<Plan[]> => {
      const { data, error } = await db.from("emi_plans").select("*").order("created_at", { ascending: false }).limit(500);
      if (error) throw error;
      return (data ?? []).map((p: any) => ({ ...p, total: Number(p.total ?? p.total_amount ?? 0), installments: Number(p.installments ?? p.installment_count ?? 0) }));
    },
  });
  const installments = useQuery({
    queryKey: ["emi-installments"],
    queryFn: async (): Promise<Installment[]> => {
      const { data, error } = await db.from("emi_installments").select("*").order("due_date", { ascending: true }).limit(2000);
      if (error) throw error;
      return (data ?? []).map((i: any) => ({ ...i, amount: Number(i.amount), paid_amount: Number(i.paid_amount ?? 0) }));
    },
  });
  const retailerName = (id: string) => retailers.find((r: any) => r.id === id)?.name ?? "—";
  const updatePending = missing(plans.error) || missing(installments.error);

  async function create() {
    const total = Number(form.total); const count = Number(form.installments);
    if (!form.retailer_id || !Number.isFinite(total) || total <= 0 || !Number.isInteger(count) || count < 1 || count > 60 || !form.start_date) { toast.error(t("createEmiPlan")); return; }
    setBusy(true);
    const { error } = await rpc("create_emi_plan", { _retailer: form.retailer_id, _total: total, _installments: count, _start_date: form.start_date, _note: form.note.trim() || null });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    setForm({ retailer_id: "", total: "", installments: "6", start_date: todayDhaka(), note: "" });
    qc.invalidateQueries({ queryKey: ["emi-plans"] }); qc.invalidateQueries({ queryKey: ["emi-installments"] });
  }
  async function pay() {
    if (!paying) return;
    const amount = Number(payForm.amount);
    if (!Number.isFinite(amount) || amount <= 0) { toast.error(t("payInstallment")); return; }
    setBusy(true);
    const { error } = await rpc("pay_emi_installment", { _installment: paying.id, _amount: amount, _method: payForm.method });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("done")); setPaying(null);
    qc.invalidateQueries({ queryKey: ["emi-plans"] }); qc.invalidateQueries({ queryKey: ["emi-installments"] });
    qc.invalidateQueries({ queryKey: ["retailer-ledgers"] }); qc.invalidateQueries({ queryKey: ["due-ageing"] });
  }

  return (
    <div className="space-y-5">
      <PageTitle>{t("emi")}</PageTitle>
      {updatePending && <p className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">{t("updatePending")}</p>}
      <section className="space-y-3">
        <h2 className="font-display text-lg font-bold">{t("createEmiPlan")}</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1"><Label>{t("retailers")}</Label>
            <Select value={form.retailer_id} onValueChange={(v) => setForm({ ...form, retailer_id: v })}>
              <SelectTrigger><SelectValue placeholder={t("retailers")} /></SelectTrigger>
              <SelectContent>{retailers.map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent>
            </Select></div>
          <div className="space-y-1"><Label htmlFor="emi-total">{t("total")}</Label><Input id="emi-total" inputMode="decimal" value={form.total} onChange={(e) => setForm({ ...form, total: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="emi-count">{t("installmentCount")}</Label><Input id="emi-count" inputMode="numeric" value={form.installments} onChange={(e) => setForm({ ...form, installments: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="emi-start">{t("startDate")}</Label><Input id="emi-start" type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="emi-note">{t("note")}</Label><Input id="emi-note" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></div>
        </div>
        <Button disabled={busy} onClick={create}>{t("createEmiPlan")}</Button>
      </section>

      <section className="space-y-3 border-t pt-5">
        <h2 className="font-display text-lg font-bold">{t("emiPlans")}</h2>
        {(plans.isLoading || installments.isLoading) && <p>{t("loading")}</p>}
        {plans.data && plans.data.length === 0 && !updatePending && <p className="text-muted-foreground">{t("noEmiPlans")}</p>}
        <div className="grid gap-3">
          {(plans.data ?? []).map((plan) => {
            const rows = (installments.data ?? []).filter((i) => i.plan_id === plan.id);
            const paidTotal = rows.reduce((s, i) => s + i.paid_amount, 0);
            const pct = plan.total > 0 ? Math.min(100, Math.round((paidTotal / plan.total) * 100)) : 0;
            return <article key={plan.id} className="space-y-3 rounded-lg border p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <b>{retailerName(plan.retailer_id)} · {money(plan.total)}</b>
                <span className="text-xs text-muted-foreground">{formatInteger(rows.length || plan.installments)} {t("installments")} · {t("startDate")} {fmt(plan.start_date)}{plan.note ? ` · ${plan.note}` : ""}</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                <div className={`h-full ${pct >= 100 ? "bg-success" : "bg-primary"}`} style={{ width: `${pct}%` }} />
              </div>
              <p className="text-xs text-muted-foreground">{t("paid")}: <b className="text-foreground">{money(paidTotal)}</b> · {t("remainingAmount")}: <b className="text-foreground">{money(Math.max(plan.total - paidTotal, 0))}</b> · {formatInteger(pct)}%</p>
              <div className="overflow-x-auto"><table className="w-full min-w-[34rem] text-sm">
                <thead><tr className="border-b text-left"><th className="py-1 pr-2">#</th><th className="py-1 pr-2">{t("dueDate")}</th><th className="py-1 pr-2 text-right">{t("amount")}</th><th className="py-1 pr-2 text-right">{t("paid")}</th><th className="py-1 pr-2">{t("pending")}</th><th className="py-1" /></tr></thead>
                <tbody>{rows.map((i, idx) => {
                  const remaining = Math.max(i.amount - i.paid_amount, 0);
                  const overdue = remaining > 0.004 && i.due_date.slice(0, 10) < todayDhaka();
                  const done = remaining <= 0.004;
                  return <tr key={i.id} className={`border-b ${overdue ? "bg-destructive/5" : ""}`}>
                    <td className="py-1.5 pr-2">{formatInteger(i.seq ?? idx + 1)}</td>
                    <td className="py-1.5 pr-2">{fmt(i.due_date)}{overdue ? <span className="ml-1 text-xs font-semibold text-destructive">⚠ {t("installmentOverdue")}</span> : null}</td>
                    <td className="py-1.5 pr-2 text-right">{money(i.amount)}</td>
                    <td className="py-1.5 pr-2 text-right">{money(i.paid_amount)}</td>
                    <td className="py-1.5 pr-2"><span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${done ? "bg-success/15 text-success" : overdue ? "bg-destructive/15 text-destructive" : "bg-muted"}`}>{done ? t("done") : t("pending")}</span></td>
                    <td className="py-1.5 text-right">{!done && <Button size="sm" disabled={busy} onClick={() => { setPaying(i); setPayForm({ amount: String(remaining), method: "cash" }); }}>{t("payInstallment")}</Button>}</td>
                  </tr>;
                })}</tbody>
              </table></div>
            </article>;
          })}
        </div>
      </section>

      <Dialog open={paying !== null} onOpenChange={(o) => { if (!o && !busy) setPaying(null); }}>
        <DialogContent><DialogHeader><DialogTitle>{t("payInstallment")}</DialogTitle></DialogHeader>
          {paying && <div className="space-y-4">
            <p className="text-sm text-muted-foreground">{t("dueDate")} {fmt(paying.due_date)} · {t("amount")} {money(paying.amount)} · {t("remainingAmount")} {money(Math.max(paying.amount - paying.paid_amount, 0))}</p>
            <div className="space-y-1"><Label htmlFor="emi-pay-amount">{t("amount")}</Label><Input id="emi-pay-amount" inputMode="decimal" value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} /></div>
            <div className="space-y-1"><Label>{t("method")}</Label>
              <Select value={payForm.method} onValueChange={(v) => setPayForm({ ...payForm, method: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{METHODS.map((m) => <SelectItem key={m} value={m}>{m === "other" ? "অন্যান্য / Other" : t(m)}</SelectItem>)}</SelectContent>
              </Select></div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setPaying(null)}>{t("cancel")}</Button>
              <Button disabled={busy} onClick={pay}>{t("payInstallment")}</Button>
            </div>
          </div>}
        </DialogContent>
      </Dialog>
    </div>
  );
}
