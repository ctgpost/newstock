import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useRetailers } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { money, formatInteger } from "@/lib/imei";
import { normalizeBdPhone } from "@/components/PrintDocs";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/due-ageing")({
  head: () => pageHead("বাকির বয়স", "FIROZA ENTERPRISE due ageing buckets with promise-to-pay tracking."),
  component: DueAgeing,
});

const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const fmt = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { dateStyle: "medium" });
const BUCKETS = [[0, 7], [8, 15], [16, 30], [31, 60], [61, Infinity]] as const;
type PromiseRow = { id: string; retailer_id: string; amount: number; promise_date: string; status: string; note: string | null; created_at: string };

async function fetchAll(table: string, columns: string, order: [string, string, string]) {
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(columns).order(order[0]).order(order[1]).order(order[2]).range(from, from + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) return rows;
  }
}

function DueAgeing() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: retailers = [] } = useRetailers();
  const [form, setForm] = useState({ retailer_id: "", amount: "", promise_date: todayDhaka(), note: "" });
  const [busy, setBusy] = useState(false);

  // Same FIFO rule as the database overdue logic: invoice balance is
  // max(total - paid, 0); collections + returns settle oldest invoices first
  // (txn_date, created_at, id). RLS scopes rows to the caller.
  const ageing = useQuery({
    queryKey: ["due-ageing"],
    queryFn: async () => {
      const [sales, payments, returns] = await Promise.all([
        fetchAll("sales", "id,retailer_id,total,paid,txn_date,created_at", ["txn_date", "created_at", "id"]),
        fetchAll("retailer_payments", "id,retailer_id,amount,created_at", ["created_at", "created_at", "id"]),
        fetchAll("retailer_returns", "id,retailer_id,total,created_at", ["created_at", "created_at", "id"]),
      ]);
      const settled = new Map<string, number>();
      for (const p of payments) settled.set(p.retailer_id, (settled.get(p.retailer_id) ?? 0) + Number(p.amount));
      for (const r of returns) settled.set(r.retailer_id, (settled.get(r.retailer_id) ?? 0) + Number(r.total));
      const today = Date.parse(`${todayDhaka()}T00:00:00Z`);
      const byRetailer = new Map<string, { buckets: number[]; total: number; oldestDays: number }>();
      for (const s of sales) {
        let remaining = Math.max(Number(s.total) - Number(s.paid), 0);
        const pool = settled.get(s.retailer_id) ?? 0;
        const used = Math.min(pool, remaining);
        settled.set(s.retailer_id, pool - used);
        remaining -= used;
        if (remaining <= 0.004) continue;
        const age = Math.max(0, Math.floor((today - Date.parse(`${String(s.txn_date).slice(0, 10)}T00:00:00Z`)) / 86400000));
        const idx = BUCKETS.findIndex(([lo, hi]) => age >= lo && age <= hi);
        const row = byRetailer.get(s.retailer_id) ?? { buckets: [0, 0, 0, 0, 0], total: 0, oldestDays: 0 };
        row.buckets[idx] = (row.buckets[idx] ?? 0) + remaining; row.total += remaining; row.oldestDays = Math.max(row.oldestDays, age);
        byRetailer.set(s.retailer_id, row);
      }
      return [...byRetailer.entries()].map(([id, v]) => ({ id, ...v })).sort((a, b) => b.oldestDays - a.oldestDays || b.total - a.total);
    },
  });

  const promises = useQuery({
    queryKey: ["payment-promises"],
    queryFn: async (): Promise<PromiseRow[]> => {
      const { data, error } = await db.from("payment_promises").select("id,retailer_id,amount,promise_date,status,note,created_at").order("promise_date", { ascending: true }).limit(500);
      if (error) throw error;
      return (data ?? []).map((p: PromiseRow) => ({ ...p, amount: Number(p.amount) }));
    },
  });

  const retailerOf = (id: string) => retailers.find((r: any) => r.id === id);
  const totals = useMemo(() => (ageing.data ?? []).reduce((acc, r) => { r.buckets.forEach((v, i) => { acc[i] = (acc[i] ?? 0) + v; }); return acc; }, [0, 0, 0, 0, 0]), [ageing.data]);

  async function addPromise() {
    const amount = Number(form.amount);
    if (!form.retailer_id || !Number.isFinite(amount) || amount <= 0 || !form.promise_date) { toast.error(t("addPromise")); return; }
    setBusy(true);
    const { error } = await db.from("payment_promises").insert({ retailer_id: form.retailer_id, amount, promise_date: form.promise_date, note: form.note.trim() || null });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    setForm({ retailer_id: "", amount: "", promise_date: todayDhaka(), note: "" });
    qc.invalidateQueries({ queryKey: ["payment-promises"] });
  }
  async function setPromiseStatus(p: PromiseRow, status: "kept" | "broken" | "cancelled") {
    setBusy(true);
    const { error } = await db.from("payment_promises").update({ status }).eq("id", p.id);
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(status === "kept" ? t("promiseKept") : status === "broken" ? t("promiseBroken") : t("cancelled"));
    qc.invalidateQueries({ queryKey: ["payment-promises"] });
  }
  const waLink = (id: string, total: number) => {
    const r = retailerOf(id); const phone = r?.phone ? normalizeBdPhone(r.phone) : null;
    if (!phone || !r) return null;
    const text = `আসসালামু আলাইকুম ${r.name}, FIROZA ENTERPRISE থেকে জানানো হচ্ছে — আপনার বর্তমান বাকি ${money(total)}। অনুগ্রহ করে পরিশোধের ব্যবস্থা করুন। ধন্যবাদ।`;
    return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  };
  const promiseStatus = (s: string) => s === "kept" ? t("promiseKept") : s === "broken" ? t("promiseBroken") : s === "cancelled" ? t("cancelled") : t("pending");
  const pendingPromises = (promises.data ?? []).filter((p) => p.status === "pending");
  const promiseHistory = (promises.data ?? []).filter((p) => p.status !== "pending").reverse();

  return (
    <div className="space-y-5">
      <PageTitle>{t("dueAgeing")}</PageTitle>
      <p className="text-sm text-muted-foreground">{t("dueAgeingHelp")}</p>
      {ageing.isLoading && <p>{t("loading")}</p>}
      {ageing.error && <div><p className="text-destructive">{t("loadFailed")}</p><Button onClick={() => void ageing.refetch()}>{t("retry")}</Button></div>}
      {ageing.data && (ageing.data.length === 0 ? <p className="text-muted-foreground">{t("noDue")}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[42rem] text-sm">
            <thead><tr className="border-b text-left">
              <th className="py-2 pr-2">{t("retailers")}</th>
              {BUCKETS.map(([lo, hi]) => <th key={lo} className={`py-2 pr-2 text-right ${lo >= 31 ? "text-destructive" : ""}`}>{hi === Infinity ? "60+" : `${lo}–${hi}`} {t("days")}</th>)}
              <th className="py-2 pr-2 text-right">{t("totalDue")}</th><th className="py-2" />
            </tr></thead>
            <tbody>
              {ageing.data.map((r) => { const link = waLink(r.id, r.total); return (
                <tr key={r.id} className="border-b">
                  <td className="py-2 pr-2"><b>{retailerOf(r.id)?.name ?? "—"}</b><div className="text-xs text-muted-foreground">{formatInteger(r.oldestDays)} {t("days")}</div></td>
                  {r.buckets.map((v, i) => <td key={i} className={`py-2 pr-2 text-right ${v > 0 && i >= 3 ? "font-semibold text-destructive" : ""}`}>{v > 0 ? money(v) : "—"}</td>)}
                  <td className="py-2 pr-2 text-right font-bold">{money(r.total)}</td>
                  <td className="py-2 text-right">{link && <Button asChild size="sm" variant="outline"><a href={link} target="_blank" rel="noreferrer">{t("remindWhatsApp")}</a></Button>}</td>
                </tr>); })}
              <tr className="font-bold"><td className="py-2 pr-2">{t("total")}</td>
                {totals.map((v, i) => <td key={i} className="py-2 pr-2 text-right">{money(v)}</td>)}
                <td className="py-2 pr-2 text-right">{money(totals.reduce((a, b) => a + b, 0))}</td><td /></tr>
            </tbody>
          </table>
        </div>
      ))}

      <section className="space-y-3 border-t pt-5">
        <h2 className="font-display text-lg font-bold">{t("promiseToPay")}</h2>
        {promises.error && missing(promises.error) && <p className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">{t("updatePending")}</p>}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1"><Label>{t("retailers")}</Label>
            <Select value={form.retailer_id} onValueChange={(v) => setForm({ ...form, retailer_id: v })}>
              <SelectTrigger><SelectValue placeholder={t("retailers")} /></SelectTrigger>
              <SelectContent>{retailers.map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent>
            </Select></div>
          <div className="space-y-1"><Label htmlFor="promise-amount">{t("amount")}</Label><Input id="promise-amount" inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="promise-date">{t("promiseDate")}</Label><Input id="promise-date" type="date" value={form.promise_date} onChange={(e) => setForm({ ...form, promise_date: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="promise-note">{t("note")}</Label><Input id="promise-note" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></div>
          <div className="flex items-end"><Button disabled={busy} onClick={addPromise}>{t("addPromise")}</Button></div>
        </div>
        <h3 className="font-semibold">{t("promises")}</h3>
        {pendingPromises.length === 0 && !promises.error && <p className="text-sm text-muted-foreground">{t("noData")}</p>}
        <div className="grid gap-2 sm:grid-cols-2">
          {[...pendingPromises, ...promiseHistory].map((p) => {
            const overdue = p.status === "pending" && p.promise_date.slice(0, 10) < todayDhaka();
            return <article key={p.id} className={`space-y-2 rounded-lg border p-3 text-sm ${overdue ? "border-destructive/50 bg-destructive/5" : ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-2"><b>{retailerOf(p.retailer_id)?.name ?? "—"} · {money(p.amount)}</b>
                <span className={`rounded-full px-2 py-1 text-xs font-semibold ${p.status === "kept" ? "bg-success/15 text-success" : p.status === "broken" ? "bg-destructive/15 text-destructive" : "bg-muted"}`}>{promiseStatus(p.status)}</span></div>
              <p className="text-xs text-muted-foreground">{t("promiseDate")}: {fmt(p.promise_date)}{overdue ? ` · ⚠ ${t("promiseOverdue")}` : ""}{p.note ? ` · ${p.note}` : ""}</p>
              {p.status === "pending" && <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => setPromiseStatus(p, "kept")}>{t("markKept")}</Button>
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => setPromiseStatus(p, "broken")}>{t("markBroken")}</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setPromiseStatus(p, "cancelled")}>{t("cancel")}</Button>
              </div>}
            </article>;
          })}
        </div>
      </section>
    </div>
  );
}
