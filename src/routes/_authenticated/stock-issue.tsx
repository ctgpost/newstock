import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Printer } from "lucide-react";
import { useMe, useSalesmen, requireAdmin } from "@/lib/me";
import { runOrQueue, useOnline } from "@/lib/offline";
import { useBusiness } from "@/lib/business";
import { useT } from "@/lib/i18n";
import { PrintSheet, TableDoc } from "@/components/PrintDocs";
import { CartBuilder, type CartLine } from "@/components/CartBuilder";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PageTitle } from "@/components/Stat";
import { SearchHistoryBar } from "@/components/SearchHistoryBar";

export const Route = createFileRoute("/_authenticated/stock-issue")({
  beforeLoad: requireAdmin,
  head: () => pageHead("মাল দেওয়া", "FIROZA ENTERPRISE stock issue and validated smartphone IMEI transfers."),
  component: StockIssue,
});

const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

function StockIssue() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const online = useOnline();
  const { data: salesmen = [] } = useSalesmen();
  const [business] = useBusiness();
  const [sid, setSid] = useState("");
  const [salesmanSearch, setSalesmanSearch] = useState("");
  const visibleSalesmen = salesmen.filter((s) => s.active && `${s.full_name}`.toLowerCase().includes(salesmanSearch.toLowerCase()));
  const [cart, setCart] = useState<CartLine[]>([]);
  const [date, setDate] = useState(todayDhaka());
  const [busy, setBusy] = useState(false);
  // Snapshot of the last submitted issue, for the printable challan. The
  // final CH- number is only generated when the admin finalizes after SR
  // confirmation, so this sheet carries the request reference (or an
  // offline note) instead of a made-up challan number.
  const [lastChallan, setLastChallan] = useState<{ ref: string | null; offline: boolean; salesmanName: string; date: string; lines: { name: string; qty: number; imeis: string[] }[] } | null>(null);
  const [printDoc, setPrintDoc] = useState<ReactNode | null>(null);

  async function submit() {
    if (busy || !sid || !cart.length || !me) return;
    setBusy(true);
    try {
      const result = await runOrQueue({ kind: "issue_stock", payload: { _salesman: sid, _items: cart.map((l) => ({ product_id: l.product_id, qty: l.qty, imeis: l.imeis })), _date: date || null } }, !online, me.id);
      if (result.s === "error") { toast.error(result.error); return; }
      toast.success(result.s === "queued" ? t("savedOffline") : "পণ্য বরাদ্দের অনুরোধ পাঠানো হয়েছে। এস আর পণ্য বুঝে পাওয়ার বিষয়টি নিশ্চিত করলে অ্যাডমিন স্টক চূড়ান্ত করবেন।");
      setLastChallan({
        ref: result.s === "done" && typeof result.data === "string" ? result.data.slice(0, 8).toUpperCase() : null,
        offline: result.s === "queued",
        salesmanName: salesmen.find((x) => x.id === sid)?.full_name ?? "",
        date: date || todayDhaka(),
        lines: cart.map((l) => ({ name: l.name, qty: l.qty, imeis: [...l.imeis] })),
      });
      setCart([]);
      qc.invalidateQueries();
    } finally {
      setBusy(false);
    }
  }

  function printChallan() {
    if (!lastChallan) return;
    const rows = lastChallan.lines.map((l, i) => [i + 1, l.imeis.length ? `${l.name} — IMEI: ${l.imeis.join(", ")}` : l.name, l.qty]);
    const total = lastChallan.lines.reduce((sum, l) => sum + l.qty, 0);
    const refLabel = lastChallan.offline ? t("challanOffline") : `${t("challanPending")}${lastChallan.ref ? ` · Ref ${lastChallan.ref}` : ""}`;
    setPrintDoc(
      <div>
        <TableDoc b={business} appName={t("appName")} title={`${t("challan")} · ${lastChallan.salesmanName} · ${lastChallan.date}`}
          head={["#", t("products"), t("qty")]} rows={rows} />
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginTop: 10 }}>
          <span>{refLabel}</span>
          <b>{t("totalUnits")}: {total}</b>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 56, fontSize: 12 }}>
          <div style={{ borderTop: "1px solid #0f172a", paddingTop: 4, width: 170, textAlign: "center" }}>{t("issuedBy")}</div>
          <div style={{ borderTop: "1px solid #0f172a", paddingTop: 4, width: 170, textAlign: "center" }}>{t("receivedBy")}</div>
        </div>
      </div>,
    );
  }

  return (
    <div className="space-y-4">
      <PageTitle>{t("stockIssue")}</PageTitle>
      {lastChallan && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success bg-success/10 p-3">
          <span className="text-sm font-semibold">{t("challan")} · {lastChallan.salesmanName} · {lastChallan.offline ? t("challanOffline") : `${t("challanPending")}${lastChallan.ref ? ` · Ref ${lastChallan.ref}` : ""}`}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={printChallan}><Printer className="mr-1 h-4 w-4" />{t("print")}</Button>
            <Button size="sm" variant="ghost" onClick={() => setLastChallan(null)}>✕</Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-full space-y-2 sm:w-72"><SearchHistoryBar value={salesmanSearch} onChange={setSalesmanSearch} historyKey="stock-issue-salesman" placeholder="Search salesman..." /><Select value={sid} onValueChange={(v) => { setSid(v); setCart([]); }}>
          <SelectTrigger className="w-full sm:w-72"><SelectValue placeholder={t("selectSalesman")} /></SelectTrigger>
          <SelectContent>{visibleSalesmen.map((s) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}</SelectContent>
        </Select></div>
        <div className="space-y-1"><Label>{t("date")}</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
      </div>
      {sid && <CartBuilder mode="issue" salesmanId={sid} cart={cart} setCart={setCart} />}
      <Button size="lg" className="w-full" disabled={!sid || !cart.length || busy} onClick={submit}>{t("confirm")}</Button>
      {printDoc && <PrintSheet onDone={() => setPrintDoc(null)}>{printDoc}</PrintSheet>}
    </div>
  );
}
