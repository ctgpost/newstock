import { pageHead } from "@/lib/page-head";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useMe, useSalesmen, useSalesmanSummary } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { formatInteger, money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { DashboardAlerts } from "@/components/DashboardAlerts";
import { DashboardKpis } from "@/components/DashboardKpis";
import { DealerRiskList } from "@/components/DealerRiskList";
import { useDashboardInsights } from "@/lib/dashboard";
import { SalesmanSummary } from "@/components/SalesmanSummary";
import { SrLocationShare } from "@/components/SrLocationShare";
import { Button } from "@/components/ui/button";
import { FileSpreadsheet } from "lucide-react";
import { exportCsv } from "@/lib/export";
import { ActivityHistory } from "@/components/ActivityHistory";

export const Route = createFileRoute("/_authenticated/dashboard")({
  head: () => pageHead("ড্যাশবোর্ড", "FIROZA ENTERPRISE stock, sales, deposits and retailer balances."),
  component: Dashboard,
});

function Dashboard() {
  const { data: me } = useMe();
  const { t } = useT();
  const insights = useDashboardInsights();
  if (!me) return null;
  if (insights.isPending) return <p role="status">{t("loading")}</p>;
  if (insights.isError || !insights.data) return <div className="space-y-3"><p className="text-destructive">{t("loadFailed")}</p><Button onClick={() => insights.refetch()}>{t("retry")}</Button></div>;
  if (!me.isAdmin) {
    return (
      <div className="space-y-6">
        <PageTitle>{t("dashboard")}</PageTitle>
        <SrWorkGuide salesmanId={me.id} retailerCount={insights.data.retailerCount} />
        <DashboardAlerts data={insights.data} isAdmin={false} />
        <DashboardKpis data={insights.data} isAdmin={false} />
        <TrendChart />
        <SrLocationShare salesmanId={me.id} />
        <SalesmanSummary salesmanId={me.id} />
        <ActivityHistory />
      </div>
    );
  }
  return <AdminDash />;
}

function AdminDash() {
  const { t } = useT();
  const { data: insights } = useDashboardInsights();
  const { data: salesmen = [] } = useSalesmen();
  const { data: agg, isPending: aggPending, isError: aggError, error: aggErrorValue, refetch: retryAgg } = useQuery({
    queryKey: ["admin-agg"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("distribution_dashboard");
      if (error) throw error;
      return data as unknown as { inStock: number; withSales: number; damaged: number; salesTotal: number; due: number; deposited: number; salesBy: Record<string, number>; paidBy: Record<string, number>; collectedBy: Record<string, number>; depBy: Record<string, number> };
    },
  });
  function exportSummary() {
    const rows: (string | number)[][] = [[t("salesmen"), t("sales"), t("deposited"), t("cashInHand")]];
    for (const s of salesmen) {
      const cash = (agg?.paidBy[s.id] ?? 0) + (agg?.collectedBy[s.id] ?? 0) - (agg?.depBy[s.id] ?? 0);
      rows.push([s.full_name, Math.round(agg?.salesBy[s.id] ?? 0), Math.round(agg?.depBy[s.id] ?? 0), Math.round(cash)]);
    }
    rows.push([], [t("sales"), Math.round(agg?.salesTotal ?? 0)], [t("deposited"), Math.round(agg?.deposited ?? 0)], [t("retailerDue"), Math.round(agg?.due ?? 0)]);
    exportCsv("dashboard-summary.csv", rows, t("dashboard"));
  }
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:flex sm:justify-between">
        <PageTitle>{t("dashboard")}</PageTitle>
        <Button size="sm" variant="secondary" onClick={exportSummary} disabled={!agg}>
          <FileSpreadsheet className="mr-1 h-4 w-4" />{t("export")}
        </Button>
      </div>
      {insights && <DashboardKpis data={insights} isAdmin />}
      <TrendChart />
      <ActivityHistory />
      <div className="rounded-xl border bg-card p-4">
        <h2 className="mb-3 font-display font-bold">{t("salesmen")}</h2>
        {aggPending && <p role="status" className="mb-2 text-sm text-muted-foreground">{t("loading")}</p>}
        {aggError && <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-sm"><span className="text-destructive">{t("loadFailed")}: {(aggErrorValue as Error).message}</span><Button size="sm" variant="outline" onClick={() => retryAgg()}>{t("retry")}</Button></div>}
        <div className="grid gap-2">
          {salesmen.map((s) => {
            const cash = agg ? (agg.paidBy[s.id] ?? 0) + (agg.collectedBy[s.id] ?? 0) - (agg.depBy[s.id] ?? 0) : null;
            return (
              <Link key={s.id} to="/salesmen" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-sm transition-colors hover:bg-accent/40">
                <span className="font-semibold">{s.full_name}</span>
                <span>{t("sales")}: {agg ? money(agg.salesBy[s.id]) : "—"}</span>
                <span>{t("deposited")}: {agg ? money(agg.depBy[s.id]) : "—"}</span>
                <span className="font-bold text-accent-foreground">{t("cashInHand")}: {cash == null ? "—" : money(cash)}</span>
              </Link>
            );
          })}
          {salesmen.length === 0 && <p className="text-sm text-muted-foreground">{t("noData")}</p>}
        </div>
      </div>
      {insights && <><DashboardAlerts data={insights} isAdmin /><DealerRiskList /></>}
    </div>
  );
}


function SrWorkGuide({ salesmanId, retailerCount }: { salesmanId: string; retailerCount: number }) {
  const { t } = useT();
  const { data } = useSalesmanSummary(salesmanId);
  const tasks = [
    ...(data && data.products.length === 0 ? [{ title: t("srNoStockTitle"), detail: t("srNoStockHelp") }] : []),
    ...(retailerCount === 0 ? [{ title: t("srNoRetailerTitle"), detail: t("srNoRetailerHelp") }] : []),
    ...(data && data.cashInHand > 0 ? [{ title: t("srDepositTitle"), detail: t("srDepositHelp") }] : []),
    ...(data && data.products.some((p) => p.hand > 0) ? [{ title: t("srReturnTitle"), detail: t("srReturnHelp") }] : []),
  ];
  if (!tasks.length) return null;
  return <section className="space-y-3 rounded-xl border bg-card p-4">
    <h2 className="font-display font-bold">{t("srWorkTitle")}</h2>
    <div className="grid gap-2 sm:grid-cols-2">
      {tasks.map((task) => <div key={task.title} className="rounded-lg bg-muted p-3">
        <p className="font-semibold">{task.title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{task.detail}</p>
      </div>)}
    </div>
  </section>;
}

/** Last 14 days (Asia/Dhaka) daily sales vs collections, inline SVG bars,
 * with totals compared against the previous 14 days. RLS scopes SR data. */
function TrendChart() {
  const { data } = useQuery({
    queryKey: ["dashboard-trend-28d"],
    queryFn: async () => {
      const day = (offset: number) => new Date(Date.now() + offset * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
      const from = day(-27);
      const fetchAll = async (table: "sales" | "retailer_payments", columns: string) => {
        const rows: { txn_date: string; amount: number }[] = [];
        for (let offset = 0; offset < 20000; offset += 1000) {
          const { data, error } = await supabase.from(table).select(columns).gte("txn_date", from).order("txn_date", { ascending: true }).range(offset, offset + 999) as unknown as { data: Record<string, unknown>[] | null; error: { message: string } | null };
          if (error) throw new Error(error.message);
          const batch = (data ?? []).map((r) => ({ txn_date: String(r["txn_date"]), amount: Number(r["total"] ?? r["amount"] ?? 0) }));
          rows.push(...batch);
          if (batch.length < 1000) break;
        }
        return rows;
      };
      const [sales, pays] = await Promise.all([fetchAll("sales", "txn_date,total"), fetchAll("retailer_payments", "txn_date,amount")]);
      const days = Array.from({ length: 28 }, (_, i) => day(i - 27));
      const sum = (rows: { txn_date: string; amount: number }[], d: string) => rows.filter((r) => r.txn_date === d).reduce((a, r) => a + r.amount, 0);
      return days.map((d) => ({ date: d, sales: sum(sales, d), collections: sum(pays, d) }));
    },
  });
  if (!data) return null;
  const last = data.slice(14), prev = data.slice(0, 14);
  const total = (rows: typeof data, k: "sales" | "collections") => rows.reduce((a, r) => a + r[k], 0);
  const delta = (k: "sales" | "collections") => {
    const cur = total(last, k), old = total(prev, k);
    if (!old) return cur ? "আগের ১৪ দিনে ছিল না" : "পরিবর্তন নেই";
    const pct = ((cur - old) / old) * 100;
    return `${pct >= 0 ? "▲" : "▼"} ${formatInteger(Math.abs(Math.round(pct)))}% আগের ১৪ দিনের তুলনায়`;
  };
  const max = Math.max(1, ...last.flatMap((r) => [r.sales, r.collections]));
  const W = 560, H = 150, base = H - 22, slot = W / 14, bw = Math.min(14, slot / 2 - 2);
  return (
    <section className="rounded-xl border bg-card p-4">
      <h2 className="font-display font-bold">শেষ ১৪ দিনের বিক্রি ও আদায়</h2>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-primary" />বিক্রি {money(total(last, "sales"))} · {delta("sales")}</span>
        <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-emerald-600" />আদায় {money(total(last, "collections"))} · {delta("collections")}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-2 w-full" role="img" aria-label="শেষ ১৪ দিনের দৈনিক বিক্রি ও আদায়ের বার চার্ট">
        {last.map((r, i) => {
          const x = i * slot + slot / 2;
          const sh = (r.sales / max) * (base - 8), ch = (r.collections / max) * (base - 8);
          return (
            <g key={r.date}>
              <title>{`${r.date} · বিক্রি ${money(r.sales)} · আদায় ${money(r.collections)}`}</title>
              <rect x={x - bw - 1} y={base - sh} width={bw} height={sh} rx={2} className="fill-primary" />
              <rect x={x + 1} y={base - ch} width={bw} height={ch} rx={2} className="fill-emerald-600" />
              <text x={x} y={H - 6} textAnchor="middle" fontSize="10" className="fill-muted-foreground">{formatInteger(Number(r.date.slice(8)))}</text>
            </g>
          );
        })}
        <line x1={0} y1={base} x2={W} y2={base} className="stroke-border" />
      </svg>
    </section>
  );
}
