import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useMe } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

export const Route = createFileRoute("/_authenticated/bank")({
  head: () => pageHead("ব্যাংক ও মাসিক ক্লোজিং", "FIROZA ENTERPRISE bank accounts, balances and monthly closing."),
  component: Bank,
});

type Account = { id: string; name: string; bank_name: string | null; account_no: string | null; opening_balance: number; active: boolean };
type Closing = { id?: string; month: string; note?: string | null; closed_at?: string | null; summary?: any; [k: string]: any };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const thisMonth = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }).slice(0, 7);
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function summaryText(s: any): string {
  if (!s || typeof s !== "object") return "";
  return Object.entries(s)
    .filter(([, v]) => typeof v === "number" || (typeof v === "string" && v !== "" && Number.isFinite(Number(v))))
    .map(([k, v]) => `${k}: ${money(num(v))}`)
    .join(" · ");
}

function Bank() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const [form, setForm] = useState({ name: "", bank_name: "", account_no: "", opening_balance: "" });
  const [editId, setEditId] = useState<string | null>(null);
  const [month, setMonth] = useState(thisMonth());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const accounts = useQuery({
    queryKey: ["bank-accounts"],
    queryFn: async (): Promise<Account[]> => {
      const { data, error } = await db.from("bank_accounts").select("id,name,bank_name,account_no,opening_balance,active").order("name");
      if (error) throw error;
      return (data ?? []).map((a: Account) => ({ ...a, opening_balance: num(a.opening_balance) }));
    },
  });
  const balances = useQuery({
    queryKey: ["bank-balances"],
    enabled: !accounts.isError,
    queryFn: async (): Promise<Record<string, number>> => {
      const { data, error } = await rpc<any>("bank_balances", {});
      if (error) throw error;
      const rows = Array.isArray(data) ? data : data ? [data] : [];
      const out: Record<string, number> = {};
      for (const r of rows) {
        const id = r.account_id ?? r.id;
        if (id) out[id] = num(r.balance ?? r.current_balance ?? r.closing_balance);
      }
      return out;
    },
  });
  const closings = useQuery({
    queryKey: ["monthly-closings"],
    enabled: !accounts.isError,
    queryFn: async (): Promise<Closing[]> => {
      const { data, error } = await db.from("monthly_closings").select("*").order("month", { ascending: false }).limit(60);
      if (error) throw error;
      return data ?? [];
    },
  });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim() || busy) return;
    setBusy(true);
    const payload = { name: form.name.trim(), bank_name: form.bank_name.trim() || null, account_no: form.account_no.trim() || null, opening_balance: num(form.opening_balance) };
    const { error } = editId ? await db.from("bank_accounts").update(payload).eq("id", editId) : await db.from("bank_accounts").insert(payload);
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    setForm({ name: "", bank_name: "", account_no: "", opening_balance: "" }); setEditId(null);
    qc.invalidateQueries({ queryKey: ["bank-accounts"] }); qc.invalidateQueries({ queryKey: ["bank-balances"] });
  }
  async function toggleActive(a: Account, active: boolean) {
    const { error } = await db.from("bank_accounts").update({ active }).eq("id", a.id);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    qc.invalidateQueries({ queryKey: ["bank-accounts"] });
  }
  async function close() {
    if (!month || busy) return;
    if (!window.confirm(`${t("confirmAction")} ${month}`)) return;
    setBusy(true);
    const { error } = await rpc("close_month", { _month: `${month}-01`, _note: note.trim() || null });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("closed")); setNote("");
    qc.invalidateQueries({ queryKey: ["monthly-closings"] });
  }
  async function reopen(c: Closing) {
    if (!window.confirm(`${t("confirmAction")} ${String(c.month).slice(0, 7)}`)) return;
    setBusy(true);
    const { error } = await rpc("reopen_month", { _month: String(c.month).slice(0, 10).length === 7 ? `${String(c.month).slice(0, 7)}-01` : String(c.month).slice(0, 10) });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("done"));
    qc.invalidateQueries({ queryKey: ["monthly-closings"] });
  }

  if (accounts.isError && missing(accounts.error)) {
    return <div className="space-y-4"><PageTitle>{t("bank")}</PageTitle><p className="rounded-xl border bg-card p-4 text-sm">{t("updatePending")}</p></div>;
  }
  if (me && !me.isAdmin) {
    return <div className="space-y-4"><PageTitle>{t("bank")}</PageTitle><p className="rounded-xl border bg-card p-4 text-sm">শুধু অ্যাডমিনের জন্য।</p></div>;
  }
  const list = accounts.data ?? [];
  return (
    <div className="space-y-6">
      <PageTitle>{t("bank")}</PageTitle>
      <section className="space-y-3">
        <h2 className="font-display font-bold">{t("bankAccounts")}</h2>
        <form onSubmit={save} className="grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-5">
          <div className="space-y-1"><Label htmlFor="bk-name">{t("accountName")}</Label>
            <Input id="bk-name" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="bk-bank">{t("bankName")}</Label>
            <Input id="bk-bank" value={form.bank_name} onChange={(e) => setForm({ ...form, bank_name: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="bk-no">{t("accountNo")}</Label>
            <Input id="bk-no" value={form.account_no} onChange={(e) => setForm({ ...form, account_no: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="bk-open">{t("openingBalance")}</Label>
            <Input id="bk-open" type="number" value={form.opening_balance} onChange={(e) => setForm({ ...form, opening_balance: e.target.value })} /></div>
          <div className="flex items-end gap-2">
            <Button disabled={busy}>{editId ? t("save") : t("addAccount")}</Button>
            {editId && <Button type="button" variant="secondary" onClick={() => { setEditId(null); setForm({ name: "", bank_name: "", account_no: "", opening_balance: "" }); }}>{t("cancel")}</Button>}
          </div>
        </form>
        {list.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
            <div className="min-w-0 flex-1">
              <div className="font-display font-bold">{a.name} {!a.active && <span className="text-xs font-normal text-destructive">({t("inactive")})</span>}</div>
              <div className="truncate text-xs text-muted-foreground">{[a.bank_name, a.account_no].filter(Boolean).join(" · ")}</div>
            </div>
            <span className="text-sm">{t("openingBalance")}: {money(a.opening_balance)}</span>
            <span className="font-bold">{t("balance")}: {balances.data?.[a.id] != null ? money(balances.data[a.id]) : "—"}</span>
            <label className="flex items-center gap-2 text-sm">{t("active")}
              <Switch checked={a.active} onCheckedChange={(v) => toggleActive(a, v)} aria-label={t("active")} /></label>
            <Button size="sm" variant="secondary" onClick={() => { setEditId(a.id); setForm({ name: a.name, bank_name: a.bank_name ?? "", account_no: a.account_no ?? "", opening_balance: String(a.opening_balance) }); }}>{t("edit")}</Button>
          </div>
        ))}
        {!accounts.isPending && list.length === 0 && <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{t("bankAccounts")} — 0</p>}
      </section>
      <section className="space-y-3">
        <h2 className="font-display font-bold">{t("monthlyClosing")}</h2>
        <div className="grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-3">
          <div className="space-y-1"><Label htmlFor="mc-month">{t("date")}</Label>
            <Input id="mc-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="mc-note">{t("note")}</Label>
            <Input id="mc-note" value={note} onChange={(e) => setNote(e.target.value)} /></div>
          <div className="flex items-end"><Button disabled={busy || !month} onClick={close}>{t("closeMonth")}</Button></div>
        </div>
        {(closings.data ?? []).map((c) => (
          <div key={c.id ?? c.month} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
            <div className="min-w-0 flex-1">
              <div className="font-display font-bold">{String(c.month).slice(0, 7)} <span className="text-xs font-normal text-muted-foreground">({t("closed")})</span></div>
              <div className="text-xs text-muted-foreground">{[summaryText(c.summary), c.note].filter(Boolean).join(" · ")}</div>
            </div>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => reopen(c)}>{t("reopen")}</Button>
          </div>
        ))}
        {closings.isError && missing(closings.error) && <p className="rounded-lg bg-muted p-3 text-sm">{t("updatePending")}</p>}
      </section>
    </div>
  );
}
