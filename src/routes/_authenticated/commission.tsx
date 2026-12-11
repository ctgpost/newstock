import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useMe, useProducts, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

export const Route = createFileRoute("/_authenticated/commission")({
  head: () => pageHead("কমিশন ও টার্গেট", "FIROZA ENTERPRISE SR commission, target and bonus report."),
  component: Commission,
});

type Row = { salesman_id: string; name: string; net_sales: number; commission_amount: number; target_amount: number | null; achievement_pct: number | null; bonus_amount: number; total_payable: number };
type Rule = { id: string; salesman_id: string | null; brand_id: string | null; model_id: string | null; product_id: string | null; rate_type: "percent" | "fixed"; rate: number; active: boolean };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const thisMonth = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }).slice(0, 7);

function Commission() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: salesmen = [] } = useSalesmen();
  const { data: products = [] } = useProducts();
  const [month, setMonth] = useState(thisMonth());
  const report = useQuery({
    queryKey: ["sr-commission", month],
    queryFn: async (): Promise<Row[]> => {
      const { data, error } = await rpc<Row[]>("sr_commission_report", { _month: `${month}-01` });
      if (error) throw new Error(error.message);
      return (data ?? []).map((r) => ({ ...r, net_sales: Number(r.net_sales), commission_amount: Number(r.commission_amount), target_amount: r.target_amount == null ? null : Number(r.target_amount), achievement_pct: r.achievement_pct == null ? null : Number(r.achievement_pct), bonus_amount: Number(r.bonus_amount ?? 0), total_payable: Number(r.total_payable) }));
    },
  });
  const rules = useQuery({
    queryKey: ["sr-commission-rules"], enabled: !!me?.isAdmin,
    queryFn: async (): Promise<Rule[]> => {
      const { data, error } = await db.from("sr_commission_rules").select("id,salesman_id,brand_id,model_id,product_id,rate_type,rate,active").order("created_at", { ascending: false });
      if (error) throw error;
      return (data ?? []).map((r: Rule) => ({ ...r, rate: Number(r.rate) }));
    },
  });
  const catalog = useQuery({
    queryKey: ["brand-model-catalog"], enabled: !!me?.isAdmin,
    queryFn: async () => {
      const [b, m] = await Promise.all([db.from("product_brands").select("id,name").order("name"), db.from("product_models").select("id,brand_id,name").order("name")]);
      if (b.error) throw b.error; if (m.error) throw m.error;
      return { brands: (b.data ?? []) as { id: string; name: string }[], models: (m.data ?? []) as { id: string; brand_id: string; name: string }[] };
    },
  });
  const [rule, setRule] = useState({ salesman_id: "", brand_id: "", model_id: "", product_id: "", rate_type: "percent", rate: "" });
  const [target, setTarget] = useState({ salesman_id: "", target_amount: "", bonus_amount: "" });
  const [busy, setBusy] = useState(false);
  const nameOf = (id: string | null, list: { id: string; name?: string; full_name?: string }[]) => id ? list.find((x) => x.id === id)?.name ?? list.find((x) => x.id === id)?.full_name ?? "—" : "—";
  const pick = (label: string, value: string, set: (v: string) => void, options: { id: string; name: string }[], allLabel: string) => (
    <div className="space-y-1"><Label>{label}</Label>
      <Select value={value || "all"} onValueChange={(v) => set(v === "all" ? "" : v)}>
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="all">{allLabel}</SelectItem>{options.map((o) => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}</SelectContent>
      </Select></div>
  );
  async function addRule() {
    const rate = Number(rule.rate);
    if (!Number.isFinite(rate) || rate < 0) { toast.error(t("rate")); return; }
    setBusy(true);
    const { error } = await db.from("sr_commission_rules").insert({ salesman_id: rule.salesman_id || null, brand_id: rule.brand_id || null, model_id: rule.model_id || null, product_id: rule.product_id || null, rate_type: rule.rate_type, rate, active: true });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save")); setRule({ ...rule, rate: "" });
    qc.invalidateQueries({ queryKey: ["sr-commission-rules"] }); qc.invalidateQueries({ queryKey: ["sr-commission"] });
  }
  async function toggleRule(r: Rule) {
    const { error } = await db.from("sr_commission_rules").update({ active: !r.active }).eq("id", r.id);
    if (error) { toast.error(error.message); return; }
    qc.invalidateQueries({ queryKey: ["sr-commission-rules"] }); qc.invalidateQueries({ queryKey: ["sr-commission"] });
  }
  async function saveTarget() {
    const amount = Number(target.target_amount), bonus = Number(target.bonus_amount || 0);
    if (!target.salesman_id || !Number.isFinite(amount) || amount < 0 || !Number.isFinite(bonus) || bonus < 0) { toast.error(t("targetAmount")); return; }
    setBusy(true);
    const { error } = await db.from("sr_targets").upsert({ salesman_id: target.salesman_id, month: `${month}-01`, target_amount: amount, bonus_amount: bonus }, { onConflict: "salesman_id,month" });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save")); qc.invalidateQueries({ queryKey: ["sr-commission"] });
  }
  const rows = report.data ?? [];
  return (
    <div className="space-y-5">
      <PageTitle>{t("commission")}</PageTitle>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1"><Label htmlFor="commission-month">{t("month")}</Label><Input id="commission-month" type="month" value={month} onChange={(e) => setMonth(e.target.value || thisMonth())} /></div>
      </div>
      {report.isError ? <p role="alert" className="rounded-xl border border-destructive/30 p-4 text-sm text-destructive">{missing(report.error) ? t("updatePending") : (report.error as Error).message}</p>
      : report.isLoading ? <p className="text-sm text-muted-foreground">{t("loading")}</p>
      : !rows.length ? <p className="rounded-xl border p-4 text-sm text-muted-foreground">{t("noData")}</p>
      : <div className="overflow-x-auto rounded-xl border bg-card"><table className="w-full min-w-[720px] text-sm">
          <thead><tr className="border-b text-left text-xs text-muted-foreground"><th className="p-3">SR</th><th className="p-3">{t("netSales")}</th><th className="p-3">{t("commissionAmount")}</th><th className="p-3">{t("target")}</th><th className="p-3">{t("achievement")}</th><th className="p-3">{t("bonus")}</th><th className="p-3">{t("totalPayable")}</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.salesman_id} className="border-b last:border-0">
            <td className="p-3 font-semibold">{r.name}</td><td className="p-3">{money(r.net_sales)}</td><td className="p-3">{money(r.commission_amount)}</td>
            <td className="p-3">{r.target_amount == null ? "—" : money(r.target_amount)}</td>
            <td className="p-3">{r.achievement_pct == null ? "—" : <div className="min-w-28 space-y-1"><div className="h-2 overflow-hidden rounded-full bg-muted"><div className={`h-full ${r.achievement_pct >= 100 ? "bg-success" : "bg-primary"}`} style={{ width: `${Math.min(100, Math.max(0, r.achievement_pct))}%` }} /></div><span className="text-xs">{r.achievement_pct.toFixed(1)}%</span></div>}</td>
            <td className="p-3">{money(r.bonus_amount)}</td><td className="p-3 font-bold">{money(r.total_payable)}</td></tr>)}</tbody>
        </table></div>}
      {me?.isAdmin && <>
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-display text-lg font-bold">{t("commissionRules")}</h2>
          <p className="text-xs text-muted-foreground">{t("ruleHelp")}</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {pick("SR", rule.salesman_id, (v) => setRule({ ...rule, salesman_id: v }), salesmen.map((s: any) => ({ id: s.id, name: s.full_name })), t("allSalesmen"))}
            {pick(t("allBrands").replace(/^সব |^All /, ""), rule.brand_id, (v) => setRule({ ...rule, brand_id: v, model_id: "" }), catalog.data?.brands ?? [], t("allBrands"))}
            {pick("Model", rule.model_id, (v) => setRule({ ...rule, model_id: v }), (catalog.data?.models ?? []).filter((m) => !rule.brand_id || m.brand_id === rule.brand_id), t("allModels"))}
            {pick(t("products"), rule.product_id, (v) => setRule({ ...rule, product_id: v }), products, t("allProducts"))}
            <div className="space-y-1"><Label>{t("rateType")}</Label>
              <Select value={rule.rate_type} onValueChange={(v) => setRule({ ...rule, rate_type: v })}><SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="percent">{t("ratePercent")}</SelectItem><SelectItem value="fixed">{t("rateFixed")}</SelectItem></SelectContent></Select></div>
            <div className="space-y-1"><Label htmlFor="rule-rate">{t("rate")}</Label><Input id="rule-rate" type="number" min="0" step="any" inputMode="decimal" value={rule.rate} onChange={(e) => setRule({ ...rule, rate: e.target.value })} /></div>
          </div>
          <Button disabled={busy} onClick={addRule}>{t("addRule")}</Button>
          {rules.isError ? <p className="text-sm text-destructive">{missing(rules.error) ? t("updatePending") : (rules.error as Error).message}</p>
          : (rules.data ?? []).map((r) => <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
              <span>{[nameOf(r.salesman_id, salesmen as any), nameOf(r.brand_id, catalog.data?.brands ?? []), nameOf(r.model_id, catalog.data?.models ?? []), nameOf(r.product_id, products)].filter((x) => x !== "—").join(" · ") || t("allSalesmen")} — <b>{r.rate_type === "percent" ? `${r.rate}%` : money(r.rate)}</b></span>
              <label className="flex items-center gap-2 text-xs">{r.active ? t("active") : t("inactive")}<Switch checked={r.active} onCheckedChange={() => toggleRule(r)} /></label>
            </div>)}
        </section>
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-display text-lg font-bold">{t("setTarget")} · {month}</h2>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1"><Label>SR</Label>
              <Select value={target.salesman_id} onValueChange={(v) => setTarget({ ...target, salesman_id: v })}><SelectTrigger><SelectValue placeholder="SR" /></SelectTrigger>
              <SelectContent>{salesmen.map((s: any) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}</SelectContent></Select></div>
            <div className="space-y-1"><Label htmlFor="target-amount">{t("targetAmount")}</Label><Input id="target-amount" type="number" min="0" step="any" inputMode="decimal" value={target.target_amount} onChange={(e) => setTarget({ ...target, target_amount: e.target.value })} /></div>
            <div className="space-y-1"><Label htmlFor="bonus-amount">{t("bonusAmount")}</Label><Input id="bonus-amount" type="number" min="0" step="any" inputMode="decimal" value={target.bonus_amount} onChange={(e) => setTarget({ ...target, bonus_amount: e.target.value })} /></div>
          </div>
          <Button disabled={busy} onClick={saveTarget}>{t("save")}</Button>
        </section>
      </>}
    </div>
  );
}
