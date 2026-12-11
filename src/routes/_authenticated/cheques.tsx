import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useRetailers } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/cheques")({
  head: () => pageHead("চেক", "FIROZA ENTERPRISE retailer cheque tracking: pending, cleared and bounced."),
  component: Cheques,
});

type Cheque = { id: string; retailer_id: string; amount: number; bank_name: string; cheque_no: string; cheque_date: string; status: string; created_at: string };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const fmt = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { dateStyle: "medium" });

function Cheques() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: retailers = [] } = useRetailers();
  const [form, setForm] = useState({ retailer_id: "", amount: "", bank_name: "", cheque_no: "", cheque_date: todayDhaka() });
  const [busy, setBusy] = useState(false);
  const cheques = useQuery({
    queryKey: ["cheques"],
    queryFn: async (): Promise<Cheque[]> => {
      const { data, error } = await db.from("cheques").select("id,retailer_id,amount,bank_name,cheque_no,cheque_date,status,created_at").order("cheque_date", { ascending: true }).limit(500);
      if (error) throw error;
      return (data ?? []).map((c: Cheque) => ({ ...c, amount: Number(c.amount) }));
    },
  });
  async function record() {
    const amount = Number(form.amount);
    if (!form.retailer_id || !Number.isFinite(amount) || amount <= 0 || !form.bank_name.trim() || !form.cheque_no.trim() || !form.cheque_date) { toast.error(t("recordCheque")); return; }
    setBusy(true);
    const { error } = await rpc("record_cheque", { _retailer: form.retailer_id, _amount: amount, _bank_name: form.bank_name.trim(), _cheque_no: form.cheque_no.trim(), _cheque_date: form.cheque_date });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save")); setForm({ retailer_id: "", amount: "", bank_name: "", cheque_no: "", cheque_date: todayDhaka() });
    qc.invalidateQueries({ queryKey: ["cheques"] });
  }
  async function settle(c: Cheque, status: "cleared" | "bounced") {
    if (!window.confirm(`${t("confirmAction")} ${c.cheque_no} · ${money(c.amount)}`)) return;
    setBusy(true);
    const { error } = await rpc("settle_cheque", { _id: c.id, _status: status });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(status === "cleared" ? t("cleared") : t("bounced"));
    qc.invalidateQueries({ queryKey: ["cheques"] }); qc.invalidateQueries({ queryKey: ["retailer-ledgers"] });
  }
  const all = cheques.data ?? [];
  const pending = all.filter((c) => c.status === "pending");
  const history = all.filter((c) => c.status !== "pending").reverse();
  const retailerName = (id: string) => retailers.find((r: any) => r.id === id)?.name ?? "—";
  const statusLabel = (s: string) => s === "cleared" ? t("cleared") : s === "bounced" ? t("bounced") : s === "cancelled" ? t("cancelled") : t("pending");
  const card = (c: Cheque) => {
    const overdue = c.status === "pending" && c.cheque_date.slice(0, 10) < todayDhaka();
    return <article key={c.id} className={`space-y-2 rounded-lg border p-3 text-sm ${overdue ? "border-destructive/50 bg-destructive/5" : ""}`}>
      <div className="flex flex-wrap items-center justify-between gap-2"><b>{retailerName(c.retailer_id)} · {money(c.amount)}</b>
        <span className={`rounded-full px-2 py-1 text-xs font-semibold ${c.status === "cleared" ? "bg-success/15 text-success" : c.status === "bounced" ? "bg-destructive/15 text-destructive" : "bg-muted"}`}>{statusLabel(c.status)}</span></div>
      <p className="text-xs text-muted-foreground">{c.bank_name} · {t("chequeNo")} {c.cheque_no} · {t("chequeDate")} {fmt(c.cheque_date)}{overdue ? ` · ⚠ ${t("chequeOverdue")}` : ""}</p>
      {c.status === "pending" && <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => settle(c, "cleared")}>{t("markCleared")}</Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => settle(c, "bounced")}>{t("markBounced")}</Button>
      </div>}
    </article>;
  };
  return (
    <div className="space-y-5">
      <PageTitle>{t("cheques")}</PageTitle>
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-display text-lg font-bold">{t("recordCheque")}</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1"><Label>{t("retailer")}</Label>
            <Select value={form.retailer_id} onValueChange={(v) => setForm({ ...form, retailer_id: v })}><SelectTrigger><SelectValue placeholder={t("selectRetailer")} /></SelectTrigger>
            <SelectContent>{retailers.map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1"><Label htmlFor="cheque-amount">{t("amount")}</Label><Input id="cheque-amount" type="number" min="0" step="any" inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="cheque-bank">{t("bankName")}</Label><Input id="cheque-bank" value={form.bank_name} onChange={(e) => setForm({ ...form, bank_name: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="cheque-no">{t("chequeNo")}</Label><Input id="cheque-no" value={form.cheque_no} onChange={(e) => setForm({ ...form, cheque_no: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="cheque-date">{t("chequeDate")}</Label><Input id="cheque-date" type="date" value={form.cheque_date} onChange={(e) => setForm({ ...form, cheque_date: e.target.value })} /></div>
        </div>
        <Button disabled={busy} onClick={record}>{t("save")}</Button>
      </section>
      {cheques.isError ? <p role="alert" className="rounded-xl border border-destructive/30 p-4 text-sm text-destructive">{missing(cheques.error) ? t("updatePending") : (cheques.error as Error).message}</p>
      : cheques.isLoading ? <p className="text-sm text-muted-foreground">{t("loading")}</p>
      : <>
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-display text-lg font-bold">{t("pendingCheques")} ({pending.length}){pending.length ? ` · ${money(pending.reduce((s, c) => s + c.amount, 0))}` : ""}</h2>
          {pending.length ? pending.map(card) : <p className="text-sm text-muted-foreground">{t("noData")}</p>}
        </section>
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-display text-lg font-bold">{t("chequeHistory")}</h2>
          {history.length ? history.map(card) : <p className="text-sm text-muted-foreground">{t("noData")}</p>}
        </section>
      </>}
    </div>
  );
}
