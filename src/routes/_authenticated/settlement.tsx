import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { FileSpreadsheet, Printer } from "lucide-react";
import { useMe, useSalesmanSummary, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { formatDateTime, money } from "@/lib/imei";
import { exportCsv } from "@/lib/export";
import { useBusiness } from "@/lib/business";
import { rpc, type ProfitSummary } from "@/lib/rpc";
import { runOrQueue, useOnline } from "@/lib/offline";
import { supabase } from "@/integrations/supabase/client";
import { Label } from "@/components/ui/label";
import { MoneyReceiptDoc, PrintSheet, SettlementDoc } from "@/components/PrintDocs";
import { CartBuilder, type CartLine } from "@/components/CartBuilder";
import { SalesmanSummary } from "@/components/SalesmanSummary";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PageTitle } from "@/components/Stat";
import { SearchHistoryBar } from "@/components/SearchHistoryBar";
import { ApprovalInbox } from "@/components/ApprovalInbox";

export const Route = createFileRoute("/_authenticated/settlement")({
  head: () => pageHead("ফেরত ও জমা", "FIROZA ENTERPRISE returns, damage, deposits and settlement reports."),
  component: Settlement,
});

function Settlement() {
  const { t } = useT();
  const { data: me } = useMe();
  const { data: salesmen = [] } = useSalesmen();
  const [picked, setPicked] = useState("");
  const [salesmanSearch, setSalesmanSearch] = useState("");
  const visibleSalesmen = salesmen.filter((s) => s.full_name.toLowerCase().includes(salesmanSearch.toLowerCase()));
  if (!me) return null;
  const sid = me.isAdmin ? picked : me.id;
  const name = me.isAdmin ? (salesmen.find((s) => s.id === sid)?.full_name ?? "") : (me.profile?.full_name || me.email || "");
  return (
    <div className="space-y-6">
      <PageTitle>{t("settlement")}</PageTitle>
      <ApprovalInbox isAdmin={me.isAdmin} salesmanId={me.id} />
      {me.isAdmin && (
        <div className="space-y-2"><SearchHistoryBar value={salesmanSearch} onChange={setSalesmanSearch} historyKey="settlement-salesman" placeholder="Search salesman..." />
        <Select value={picked} onValueChange={setPicked}>
          <SelectTrigger className="w-full sm:w-72"><SelectValue placeholder={t("selectSalesman")} /></SelectTrigger>
          <SelectContent>{visibleSalesmen.map((s) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}</SelectContent>
        </Select></div>
      )}
      {sid && (
        <>
          <SalesmanSummary salesmanId={sid} />
          <ReportBox salesmanId={sid} salesmanName={name} />
          {!me.isAdmin && me.permissions.returns && <ReturnBox key={"r" + sid} salesmanId={sid} />}
          {!me.isAdmin && <DepositBox key={"d" + sid} salesmanId={sid} />}
          <DepositHistory salesmanId={sid} salesmanName={name} />
          {me.isAdmin && <ExpensesSection />}
          {me.isAdmin && <ProfitSection />}
        </>
      )}
    </div>
  );
}

function ReportBox({ salesmanId, salesmanName }: { salesmanId: string; salesmanName: string }) {
  const { t } = useT();
  const [business] = useBusiness();
  const [printDoc, setPrintDoc] = useState<ReactNode | null>(null);
  const { data } = useSalesmanSummary(salesmanId);
  if (!data) return null;

  function exportReport() {
    const d = data;
    if (!d) return;
    const rows: (string | number)[][] = [
      [t("settlementReport"), salesmanName],
      [],
      [t("products"), t("issued"), t("sold"), t("returned"), t("damaged"), t("inHand"), t("goodsValue")],
      ...d.products.map((p) => [p.name, p.issued, p.sold, p.returned, p.damaged, p.hand, Math.round(p.value)]),
      [],
      [t("sales"), Math.round(d.salesTotal)],
      [t("retailerDue"), Math.round(d.retailerDue)],
      [t("cashInHand"), Math.round(d.cashInHand)],
      [t("deposited"), Math.round(d.deposited)],
      [t("owesDealer"), Math.round(d.owesDealer)],
    ];
    exportCsv(`settlement-${salesmanName || "report"}.csv`, rows, t("settlementReport"));
  }

  function printReport() {
    const d = data;
    if (!d) return;
    setPrintDoc(
      <SettlementDoc b={business} appName={t("appName")} salesmanName={salesmanName} products={d.products}
        salesTotal={d.salesTotal} cashInHand={d.cashInHand} deposited={d.deposited}
        retailerDue={d.retailerDue} owesDealer={d.owesDealer} />,
    );
  }

  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="secondary" onClick={exportReport}><FileSpreadsheet className="mr-1 h-4 w-4" />{t("export")}</Button>
      <Button size="sm" variant="secondary" onClick={printReport}><Printer className="mr-1 h-4 w-4" />{t("print")}</Button>
      {printDoc && <PrintSheet onDone={() => setPrintDoc(null)}>{printDoc}</PrintSheet>}
    </div>
  );
}

const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

function ReturnBox({ salesmanId }: { salesmanId: string }) {
  const { t } = useT();
  const qc = useQueryClient();
  const online = useOnline();
  const { data: summary } = useSalesmanSummary(salesmanId);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [date, setDate] = useState(todayDhaka());
  const [busy, setBusy] = useState(false);
  const held = summary?.products.filter((p) => p.hand > 0).map((p) => p.product_id) ?? [];
  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await runOrQueue({ kind: "return_stock", payload: { _salesman: salesmanId, _items: cart.map((l) => ({ product_id: l.product_id, qty: l.qty, imeis: l.imeis, damaged: !!l.damaged })), _date: date || null } }, !online, salesmanId);
      if (result.s === "error") { navigator.vibrate?.(300); toast.error(result.error); return; }
      toast.success(result.s === "queued" ? t("savedOffline") : "ফেরত পণ্যের অনুরোধ Admin-এর অনুমোদনের জন্য পাঠানো হয়েছে।");
      setCart([]);
      qc.invalidateQueries();
    } finally { setBusy(false); }
  }
  return (
    <section className="space-y-3 rounded-2xl border-2 border-dashed p-4">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <h2 className="font-display text-lg font-bold">{t("srReturnTitle")}</h2>
        <div className="space-y-1"><Label>{t("date")}</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
      </div>
      {summary && summary.handImeis.length > 0 && (
        <p className="break-words text-xs text-muted-foreground">{t("inHand")} IMEI: {summary.handImeis.map((i) => i.imei).join(", ")}</p>
      )}
      {held.length === 0 ? <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{t("srNoReturnHelp")}</p> : <CartBuilder mode="return" salesmanId={salesmanId} cart={cart} setCart={setCart} onlyProductIds={held} />}
      <Button className="w-full" disabled={!cart.length || busy} onClick={submit}>{t("confirm")}</Button>
    </section>
  );
}

const METHODS = ["cash", "bank", "bkash", "nagad"] as const;

function DepositBox({ salesmanId }: { salesmanId: string }) {
  const { t } = useT();
  const qc = useQueryClient();
  const { data } = useSalesmanSummary(salesmanId);
  const [amt, setAmt] = useState("");
  const [note, setNote] = useState("");
  const [method, setMethod] = useState<string>("cash");
  const [date, setDate] = useState(todayDhaka());
  const [busy, setBusy] = useState(false);
  const online = useOnline();
  const cash = data?.cashInHand ?? 0;
  const n = Number(amt || 0);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || n <= 0) return;
    if (n > cash) { toast.error(`${t("cashInHand")}: ${money(cash)}`); return; }
    setBusy(true);
    try {
      const result = await runOrQueue({ kind: "deposit", payload: { _salesman: salesmanId, _amount: n, _method: method, _note: note || null, _date: date || null } }, !online, salesmanId);
      if (result.s === "error") { toast.error(result.error); return; }
      setAmt(""); setNote(""); toast.success(result.s === "queued" ? t("savedOffline") : "নগদ জমার অনুরোধ Admin-এর অনুমোদনের জন্য পাঠানো হয়েছে।");
      qc.invalidateQueries();
    } finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-2xl border bg-accent/10 p-4">
      <h2 className="font-display text-lg font-bold">{t("srDepositTitle")}</h2>
      <p className="text-sm">{t("cashInHand")}: <b>{money(cash)}</b></p>
      <div className="grid gap-2 sm:grid-cols-[10rem_9rem_9rem_minmax(0,1fr)_auto]">
        <Input className="w-full" type="number" placeholder={t("amount")} value={amt} onChange={(e) => setAmt(e.target.value)} />
        <Select value={method} onValueChange={setMethod}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>{METHODS.map((m) => <SelectItem key={m} value={m}>{t(m)}</SelectItem>)}</SelectContent>
        </Select>
        <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <Input className="flex-1" placeholder="Note" value={note} onChange={(e) => setNote(e.target.value)} />
        <Button disabled={busy}>{t("srDepositAction")}</Button>
      </div>
    </form>
  );
}

function ExpensesSection() {
  const { t } = useT();
  const qc = useQueryClient();
  const [category, setCategory] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [date, setDate] = useState(todayDhaka());
  const [busy, setBusy] = useState(false);
  // Fingerprint-bound op id: same entry retries dedupe, edited entry is new.
  const expenseOp = useRef<{ fingerprint: string; id: string } | null>(null);
  const { data: expenses = [] } = useQuery({
    queryKey: ["expenses"],
    queryFn: async () => {
      const { data, error } = await supabase.from("expenses").select("*").order("txn_date", { ascending: false }).limit(20);
      if (error) throw error;
      return data;
    },
  });
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { error } = await rpc("record_expense", { _category: category, _amount: Number(amount || 0), _note: note || null, _date: date || null, _op: (() => { const fp = JSON.stringify({ category, amount: Number(amount || 0), note: note || null, date: date || null }); if (expenseOp.current?.fingerprint !== fp) expenseOp.current = { fingerprint: fp, id: crypto.randomUUID() }; return expenseOp.current.id; })() });
      if (error) { toast.error(error.message); return; }
      setCategory(""); setAmount(""); setNote("");
      toast.success(t("done"));
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["profit"] });
      expenseOp.current = null;
    } finally { setBusy(false); }
  }
  return (
    <section className="space-y-3 rounded-2xl border bg-card p-4">
      <h2 className="font-display text-lg font-bold">{t("expenses")}</h2>
      <form onSubmit={submit} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_10rem_minmax(0,1fr)_auto]">
        <Input required placeholder={t("category")} value={category} onChange={(e) => setCategory(e.target.value)} />
        <Input required type="number" placeholder={t("amount")} value={amount} onChange={(e) => setAmount(e.target.value)} />
        <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <Input placeholder={t("note")} value={note} onChange={(e) => setNote(e.target.value)} />
        <Button disabled={busy}>{t("save")}</Button>
      </form>
      <div className="space-y-1 text-sm">
        {expenses.map((x) => (
          <div key={x.id} className="flex items-center justify-between gap-2 rounded bg-muted px-2 py-1">
            <span className="min-w-0 flex-1 truncate">{x.doc_no ? `${x.doc_no} · ` : ""}{x.category}{x.note ? ` — ${x.note}` : ""}</span>
            <span className="shrink-0 text-muted-foreground">{x.txn_date}</span>
            <span className="shrink-0 font-semibold">{money(x.amount)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function ProfitSection() {
  const { t } = useT();
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
  const [from, setFrom] = useState(first);
  const [to, setTo] = useState(todayDhaka());
  const { data } = useQuery({
    queryKey: ["profit", from, to],
    queryFn: async () => {
      const { data, error } = await rpc<ProfitSummary>("profit_summary", { _from: from, _to: to });
      if (error) throw new Error(error.message);
      return data;
    },
  });
  return (
    <section className="space-y-3 rounded-2xl border bg-card p-4">
      <h2 className="font-display text-lg font-bold">{t("profitSummary")}</h2>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1"><Label>{t("date")}</Label><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div className="space-y-1"><Label>—</Label><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
      </div>
      {data && (
        <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
          {([
            ["netSales", data.net_sales], ["cogs", data.cogs], ["grossProfit", data.gross_profit],
            ["expenses", data.expenses_total], ["salesReturn", data.returns_total], ["netProfit", data.net_profit],
            ["purchases", data.purchases_total], ["supplierDue", data.supplier_due], ["discount", data.discount_total],
          ] as const).map(([k, v]) => (
            <div key={k} className="rounded-lg bg-muted px-3 py-2">
              <div className="text-xs text-muted-foreground">{t(k)}</div>
              <div className="font-display text-lg font-bold">{money(v)}</div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function DepositHistory({ salesmanId, salesmanName }: { salesmanId: string; salesmanName: string }) {
  const { t } = useT();
  const [business] = useBusiness();
  const [printDoc, setPrintDoc] = useState<ReactNode | null>(null);
  const { data } = useSalesmanSummary(salesmanId);
  if (!data?.deposits.length) return null;
  return (
    <section className="rounded-xl border bg-card p-4">
      <h2 className="mb-2 font-display font-bold">{t("deposited")} · {t("history")}</h2>
      {data.deposits.map((d) => (
        <div key={d.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b py-2 text-sm last:border-0 sm:flex">
          <span className="min-w-0 flex-1 truncate">{money(d.amount)} {d.note && <span className="text-muted-foreground">— {d.note}</span>}</span>
          <span className="row-start-2 text-xs text-muted-foreground sm:shrink-0">{formatDateTime(d.created_at)}</span>
          <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2" title={t("printReceipt")}
            onClick={() => setPrintDoc(
              <MoneyReceiptDoc b={business} appName={t("appName")} receiptId={d.id} docNo={d.receipt_no ?? undefined} date={d.txn_date ?? d.created_at}
                fromName={salesmanName} amount={Number(d.amount)} note={d.note} receivedBy={business.name || t("businessOwner")} />,
            )}>
            <Printer className="h-4 w-4" />
          </Button>
        </div>
      ))}
      {printDoc && <PrintSheet onDone={() => setPrintDoc(null)}>{printDoc}</PrintSheet>}
    </section>
  );
}
