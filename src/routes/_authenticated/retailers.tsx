import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { FileSpreadsheet, Printer } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useMe, useProducts, useRetailers, useRetailerLedgers, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { formatDate, formatDateTime, money } from "@/lib/imei";
import { exportCsv } from "@/lib/export";
import { useBusiness } from "@/lib/business";
import { runOrQueue, useOnline } from "@/lib/offline";
import { fetchSaleItems } from "@/lib/receipt";
import { LedgerDoc, MoneyReceiptDoc, PrintSheet, SaleReceiptDoc, StatementShareButtons, normalizeBdPhone } from "@/components/PrintDocs";
import { rpc } from "@/lib/rpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageTitle } from "@/components/Stat";
import { BrandModelProductPicker } from "@/components/BrandModelPicker";
import { RecordActions } from "@/components/RecordActions";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchHistoryBar } from "@/components/SearchHistoryBar";
import { CreditScoreBadge, CreditScoreDetail, useRetailerCreditScores } from "@/components/CreditScoreBadge";

type SaleRow = { id: string; created_at: string; txn_date: string; invoice_no: string | null; total: number; paid: number; discount: number; retailer_id: string };
type PayRow = { id: string; created_at: string; txn_date: string; receipt_no: string | null; method: string; amount: number; note: string | null; retailer_id: string };
type RetRow = { id: string; created_at: string; txn_date: string; doc_no: string | null; total: number; retailer_id: string };
type RetailerRow = { id: string; name: string; phone: string | null; address: string | null };
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

export const Route = createFileRoute("/_authenticated/retailers")({
  head: () => pageHead("রিটেইলার লেজার", "FIROZA ENTERPRISE retailer ledgers, collections and outstanding balances."),
  component: Retailers,
});

function Retailers() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: salesmen = [] } = useSalesmen();
  const [salesmanId, setSalesmanId] = useState("");
  const [search, setSearch] = useState("");
  const [balanceFilter, setBalanceFilter] = useState("all");
  const [scoreFilter, setScoreFilter] = useState("all");
  const { data: credit } = useRetailerCreditScores();
  const online = useOnline();
  const retailersQuery = useRetailers();
  const { data: retailers = [], isError: retailersError, error: retailersErrorValue, refetch: retryRetailers } = retailersQuery;
  const [business] = useBusiness();
  const [f, setF] = useState({ name: "", phone: "", address: "", credit_limit: "", due_days: "30" });
  const [open, setOpen] = useState<string | null>(null);
  const [printDoc, setPrintDoc] = useState<ReactNode | null>(null);
  const { data: ledger } = useQuery({
    queryKey: ["ledger"],
    queryFn: async () => {
      // Page through everything: a single fetch is silently truncated by the
      // server row cap, which made printed ledgers miss entries.
      async function fetchAll<T>(table: "sales" | "retailer_payments" | "retailer_returns", columns: string): Promise<T[]> {
        const rows: T[] = [];
        for (let from = 0; from < 50000; from += 1000) {
          const res = await (supabase.from(table).select(columns).order("created_at", { ascending: false }).range(from, from + 999) as unknown as Promise<{ data: unknown[] | null; error: { message: string } | null }>);
          if (res.error) throw new Error(res.error.message);
          const batch = (res.data ?? []) as T[];
          rows.push(...batch);
          if (batch.length < 1000) break;
        }
        return rows;
      }
      const [sales, pays, rets] = await Promise.all([
        fetchAll<SaleRow>("sales", "id,created_at,txn_date,invoice_no,total,paid,discount,retailer_id"),
        fetchAll<PayRow>("retailer_payments", "id,created_at,txn_date,receipt_no,method,amount,note,retailer_id"),
        fetchAll<RetRow>("retailer_returns", "id,created_at,txn_date,doc_no,total,retailer_id"),
      ]);
      return { sales, pays, rets };
    },
  });
  // Balances come from the database ledger function, never from summing rows in the browser.
  const { data: ledgers = [] } = useRetailerLedgers();

  const appName = t("appName");
  const grouped = useMemo(() => {
    const sales = new Map<string, SaleRow[]>();
    const pays = new Map<string, PayRow[]>();
    const rets = new Map<string, RetRow[]>();
    for (const row of ledger?.sales ?? []) { const list = sales.get(row.retailer_id) ?? []; list.push(row); sales.set(row.retailer_id, list); }
    for (const row of ledger?.pays ?? []) { const list = pays.get(row.retailer_id) ?? []; list.push(row); pays.set(row.retailer_id, list); }
    for (const row of ledger?.rets ?? []) { const list = rets.get(row.retailer_id) ?? []; list.push(row); rets.set(row.retailer_id, list); }
    return { sales, pays, rets };
  }, [ledger]);
  const balanceOf = (r: RetailerRow) => ledgers.find((l) => l.id === r.id);
  const visibleRetailers = retailers.filter(r => { const q=search.trim().toLowerCase(); const b=ledgers.find(l=>l.id===r.id); const salesman=salesmen.find(s=>s.id===b?.salesman_id)?.full_name??""; const due=Number(b?.due??0); const grade=credit?.scores.get(r.id)?.grade.trim().toUpperCase(); const scoreOk = scoreFilter==="all" || scoreFilter==="high" || scoreFilter==="low" || (scoreFilter==="good" ? grade==="A" || grade==="B" : grade==="D" || grade==="E" || grade==="F"); return scoreOk && (!q || [r.name,r.phone,r.address,salesman].some(v=>String(v??"").toLowerCase().includes(q))) && (balanceFilter==="all" || (balanceFilter==="due" ? due>0 : due<=0)); })
    .sort((a, b) => scoreFilter==="high" ? (credit?.scores.get(b.id)?.score ?? -1) - (credit?.scores.get(a.id)?.score ?? -1) : scoreFilter==="low" ? (credit?.scores.get(a.id)?.score ?? 999) - (credit?.scores.get(b.id)?.score ?? 999) : 0);
  const salesOf = (r: RetailerRow) => grouped.sales.get(r.id) ?? [];
  const paysOf = (r: RetailerRow) => grouped.pays.get(r.id) ?? [];
  const retsOf = (r: RetailerRow) => grouped.rets.get(r.id) ?? [];
  const totalOf = (r: RetailerRow) => balanceOf(r)?.sales_total ?? 0;
  const paidOf = (r: RetailerRow) => (balanceOf(r)?.paid_at_sale ?? 0) + (balanceOf(r)?.collected ?? 0) + (balanceOf(r)?.returns_total ?? 0);
  const dueOf = (r: RetailerRow) => balanceOf(r)?.due ?? 0;

  const [adding, setAdding] = useState(false);
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!me || adding) return;
    setAdding(true);
    try {
    if (me.isAdmin && !salesmanId) { toast.error(t("selectSalesman")); return; }
    const result = await runOrQueue(
      { kind: "add_retailer", payload: { name: f.name, phone: f.phone, address: f.address, salesman_id: me.isAdmin ? salesmanId : me.id, credit_limit: me.isAdmin ? (f.credit_limit === "" ? null : Number(f.credit_limit)) : null, due_days: me.isAdmin ? Number(f.due_days || 30) : 30 } },
      !online,
      me.id,
    );
    if (result.s === "error") { toast.error(result.error); return; }
    if (result.s === "queued") toast.success(t("savedOffline"));
    setF({ name: "", phone: "", address: "", credit_limit: "", due_days: "30" });
    qc.invalidateQueries({ queryKey: ["retailers"] });
    } finally { setAdding(false); }
  }

  function exportAll() {
    const rows: (string | number)[][] = [[t("name"), t("phone"), t("address"), t("total"), t("paid"), t("due")]];
    for (const r of retailers) rows.push([r.name, r.phone ?? "", r.address ?? "", totalOf(r), paidOf(r), dueOf(r)]);
    exportCsv("retailer-ledger.csv", rows, t("retailers"));
  }

  function exportOne(r: RetailerRow) {
    const rows: (string | number)[][] = [[t("date"), t("items"), t("sales"), t("paid")]];
    for (const s of salesOf(r)) rows.push([formatDateTime(s.created_at), `${t("sales")} (${t("paid")} ${money(s.paid)})`, Number(s.total), Number(s.paid)]);
    for (const p of paysOf(r)) rows.push([formatDateTime(p.created_at), `${t("collectPayment")}${p.note ? ` — ${p.note}` : ""}`, "", Number(p.amount)]);
    for (const x of retsOf(r)) rows.push([formatDateTime(x.created_at), `${t("salesReturn")} ${x.doc_no ?? ""}`, "", Number(x.total)]);
    rows.push([], [t("total"), "", totalOf(r), paidOf(r)], [t("due"), "", "", dueOf(r)]);
    exportCsv(`ledger-${r.name}.csv`, rows, r.name);
  }

  function printLedger(r: RetailerRow) {
    const entries = [
      ...salesOf(r).flatMap((s) => {
        const list = [{ date: s.txn_date ?? s.created_at, label: `${t("sales")} ${s.invoice_no ?? ""}`, debit: Number(s.total), credit: 0 }];
        if (Number(s.paid) > 0) list.push({ date: s.txn_date ?? s.created_at, label: `${t("sales")} — ${t("paid")}`, debit: 0, credit: Number(s.paid) });
        return list;
      }),
      ...paysOf(r).map((p) => ({ date: p.txn_date ?? p.created_at, label: `${t("collectPayment")} ${p.receipt_no ?? ""}${p.note ? ` — ${p.note}` : ""}`, debit: 0, credit: Number(p.amount) })),
      ...retsOf(r).map((x) => ({ date: x.txn_date ?? x.created_at, label: `${t("salesReturn")} ${x.doc_no ?? ""}`, debit: 0, credit: Number(x.total) })),
    ].sort((a, b) => a.date.localeCompare(b.date));
    setPrintDoc(
      <LedgerDoc b={business} appName={appName} retailerName={r.name} retailerMeta={[r.phone, r.address].filter(Boolean).join(" · ") || undefined}
        entries={entries} total={totalOf(r)} paid={paidOf(r)} />,
    );
  }

  async function printSaleReceipt(s: SaleRow, r: RetailerRow) {
    const items = await fetchSaleItems(s.id);
    setPrintDoc(
      <SaleReceiptDoc b={business} appName={appName} saleId={s.id} docNo={s.invoice_no ?? undefined} date={s.txn_date ?? s.created_at} retailerName={r.name}
        retailerMeta={r.phone ?? undefined} items={items} total={Number(s.total)} paid={Number(s.paid)} discount={Number(s.discount ?? 0)} />,
    );
  }

  function printPayReceipt(p: PayRow, r: RetailerRow) {
    setPrintDoc(
      <MoneyReceiptDoc b={business} appName={appName} receiptId={p.id} docNo={p.receipt_no ?? undefined} date={p.txn_date ?? p.created_at} fromName={r.name}
        fromMeta={r.phone ?? undefined} amount={Number(p.amount)} note={p.note} receivedBy={me?.profile?.full_name || ""} />,
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PageTitle>{t("retailers")} · {t("ledger")}</PageTitle>
        <Button size="sm" variant="secondary" onClick={exportAll} disabled={!retailers.length}>
          <FileSpreadsheet className="mr-1 h-4 w-4" />{t("export")}
        </Button>
      </div>
      {me && (me.isAdmin || me.permissions.retailer_manage) && (
        <form onSubmit={add} className="grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-4">
          {me.isAdmin && <Select value={salesmanId} onValueChange={setSalesmanId}><SelectTrigger><SelectValue placeholder={t("selectSalesman")} /></SelectTrigger><SelectContent>{salesmen.map((s) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}</SelectContent></Select>}
          <Input required placeholder={t("name")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <Input placeholder={t("phone")} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
          <Input placeholder={t("address")} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
          {me.isAdmin && <Input type="number" placeholder={t("creditLimit")} value={f.credit_limit} onChange={(e) => setF({ ...f, credit_limit: e.target.value })} />}
          {me.isAdmin && <Input type="number" placeholder={t("dueDays")} value={f.due_days} onChange={(e) => setF({ ...f, due_days: e.target.value })} />}
          <Button>{t("add")}</Button>
        </form>
      )}
      {retailersError ? <section role="alert" className="rounded-xl border border-destructive/30 p-3 text-sm"><p className="text-destructive">দোকান/রিটেইলারের তথ্য আনা যায়নি: {(retailersErrorValue as Error).message}</p><Button size="sm" variant="outline" className="mt-2" onClick={() => retryRetailers()}>আবার চেষ্টা করুন</Button></section> : null}
      <SearchHistoryBar value={search} onChange={setSearch} historyKey="retailers" placeholder="নাম, ফোন, ঠিকানা বা এস আর খুঁজুন…">
        <Select value={balanceFilter} onValueChange={setBalanceFilter}><SelectTrigger className="w-[160px]"><SelectValue placeholder="ব্যালান্স" /></SelectTrigger><SelectContent><SelectItem value="all">সব রিটেইলার</SelectItem><SelectItem value="due">বাকি আছে</SelectItem><SelectItem value="clear">বাকি নেই</SelectItem></SelectContent></Select>
        {credit && !credit.unavailable && <Select value={scoreFilter} onValueChange={setScoreFilter}><SelectTrigger className="w-[190px]"><SelectValue placeholder={t("creditScore")} /></SelectTrigger><SelectContent><SelectItem value="all">{t("scoreAll")}</SelectItem><SelectItem value="good">{t("scoreGood")}</SelectItem><SelectItem value="risky">{t("scoreRisky")}</SelectItem><SelectItem value="high">{t("scoreHighFirst")}</SelectItem><SelectItem value="low">{t("scoreLowFirst")}</SelectItem></SelectContent></Select>}
      </SearchHistoryBar>
      <div className="space-y-3">
        {visibleRetailers.map((r) => {
          const sales = salesOf(r);
          const pays = paysOf(r);
          const total = totalOf(r);
          const paid = paidOf(r);
          const rets = retsOf(r);
          const entries = [
            ...sales.map((s) => ({ kind: "sale" as const, at: s.txn_date ?? s.created_at, sale: s, pay: null as PayRow | null, ret: null as RetRow | null })),
            ...pays.map((p) => ({ kind: "pay" as const, at: p.txn_date ?? p.created_at, sale: null as SaleRow | null, pay: p, ret: null as RetRow | null })),
            ...rets.map((x) => ({ kind: "ret" as const, at: x.txn_date ?? x.created_at, sale: null as SaleRow | null, pay: null as PayRow | null, ret: x })),
          ].sort((a, b) => b.at.localeCompare(a.at));
          return (
            <div key={r.id} className="rounded-xl border bg-card p-4">
              <button className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 text-left sm:flex sm:flex-wrap sm:gap-3" onClick={() => setOpen(open === r.id ? null : r.id)}>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2"><span className="truncate font-display font-bold">{r.name}</span>{credit?.scores.get(r.id) && <CreditScoreBadge score={credit.scores.get(r.id)!} />}</div>
                  <div className="truncate text-xs text-muted-foreground">{r.phone} {r.address}</div>
                </div>
                <span className="text-sm">{t("total")}: {money(total)}</span>
                <span className="text-sm text-success">{t("paid")}: {money(paid)}</span>
                <span className="font-bold text-destructive">{t("due")}: {money(dueOf(r))}</span>
                {balanceOf(r)?.credit_limit != null && <span className="text-xs text-muted-foreground">{t("creditLimit")}: {money(balanceOf(r)?.credit_limit ?? 0)}</span>}
              </button>
              {open === r.id && (
                <div className="mt-3 space-y-3 border-t pt-3">
                  {credit?.scores.get(r.id) ? <CreditScoreDetail score={credit.scores.get(r.id)!} /> : credit?.unavailable ? <p className="text-xs text-muted-foreground">{t("creditScoreUnavailable")}</p> : null}
                  {me && (me.isAdmin || me.permissions.collect_payment) && <PaymentForm retailerId={r.id} max={dueOf(r)} actorId={me.id} />}
                  {(me?.isAdmin || me?.permissions.returns) && me && <RetailerReturnForm retailerId={r.id} actorId={me.id} />}
                  <div className="flex flex-wrap gap-2">
                    {(me?.isAdmin || me?.permissions.retailer_manage) && <RecordActions table="retailers" id={r.id} fields={[{ key: "name", label: "name", value: r.name }, { key: "phone", label: "phone", value: r.phone }, { key: "address", label: "address", value: r.address }]} />}
                    <Button size="sm" variant="secondary" onClick={() => exportOne(r)}><FileSpreadsheet className="mr-1 h-4 w-4" />{t("export")}</Button>
                    <Button size="sm" variant="secondary" onClick={() => printLedger(r)}><Printer className="mr-1 h-4 w-4" />{t("print")}</Button>
                    <StatementShareButtons phone={r.phone} retailerName={r.name} totalSales={totalOf(r)} totalPaid={paidOf(r)} currentDue={dueOf(r)} lastPayments={paysOf(r).slice(0, 3).map((x) => ({ date: x.txn_date ?? x.created_at, amount: Number(x.amount) }))} />
                    {me?.isAdmin && <PortalLinkButtons retailer={r} />}
                  </div>
                  <div className="space-y-1 text-sm">
                    {entries.map((e) => (
                      <div key={e.kind + (e.sale?.id ?? e.pay?.id ?? e.ret?.id ?? "")} className="flex items-center justify-between gap-2 rounded bg-muted px-2 py-1">
                        {e.kind === "sale" ? (
                          <>
                            <span className="min-w-0 flex-1 truncate">{t("sales")} {money(e.sale.total)} · {t("paid")} {money(e.sale.paid)}</span>
                            <span className="shrink-0 text-muted-foreground">{formatDate(e.at)}</span>
                            <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2" onClick={() => printSaleReceipt(e.sale, r)} title={t("printReceipt")}><Printer className="h-4 w-4" /></Button>
                          </>
                        ) : e.kind === "pay" && e.pay ? (
                          <>
                            <span className="min-w-0 flex-1 truncate">{t("collectPayment")} {money(e.pay.amount)}{e.pay.note ? ` — ${e.pay.note}` : ""}</span>
                            <span className="shrink-0 text-muted-foreground">{formatDate(e.at)}</span>
                            <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2" onClick={() => printPayReceipt(e.pay!, r)} title={t("printReceipt")}><Printer className="h-4 w-4" /></Button>
                          </>
                        ) : e.ret ? (
                          <span className="min-w-0 flex-1 truncate">{t("salesReturn")} {money(e.ret.total)} {e.ret.doc_no ?? ""}</span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {!retailersError && visibleRetailers.length === 0 && <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{retailers.length > 0 ? "খোঁজ/ফিল্টারের সঙ্গে মেলে এমন কোনো রিটেইলার পাওয়া যায়নি।" : me?.isAdmin ? "এখনো কোনো রিটেইলার যোগ করা হয়নি। এস আর নির্বাচন করে দোকান/রিটেইলার বরাদ্দ করুন।" : t("srNoRetailerHelp")}</p>}
      </div>
      {printDoc && <PrintSheet onDone={() => setPrintDoc(null)}>{printDoc}</PrintSheet>}
    </div>
  );
}

const METHODS = ["cash", "bank", "bkash", "nagad"] as const;

function PaymentForm({ retailerId, max, actorId }: { retailerId: string; max: number; actorId: string }) {
  const { t } = useT();
  const qc = useQueryClient();
  const [amt, setAmt] = useState("");
  const [method, setMethod] = useState<string>("cash");
  const [busy, setBusy] = useState(false);
  const online = useOnline();
  async function pay(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const n = Number(amt);
    if (n <= 0 || n > max) { toast.error(`${t("due")}: ${money(max)}`); return; }
    setBusy(true);
    try {
      const result = await runOrQueue({ kind: "retailer_payment", payload: { _retailer: retailerId, _amount: n, _method: method, _note: null, _date: todayDhaka() } }, !online, actorId);
      if (result.s === "error") { toast.error(result.error); return; }
      setAmt(""); toast.success(t(result.s === "queued" ? "savedOffline" : "done"));
      qc.invalidateQueries();
    } finally { setBusy(false); }
  }
  return (
    <form onSubmit={pay} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_auto]">
      <Input type="number" placeholder={t("amount")} value={amt} onChange={(e) => setAmt(e.target.value)} />
      <Select value={method} onValueChange={setMethod}>
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent>{METHODS.map((m) => <SelectItem key={m} value={m}>{t(m)}</SelectItem>)}</SelectContent>
      </Select>
      <Button disabled={busy}>{t("collectPayment")}</Button>
    </form>
  );
}

function RetailerReturnForm({ retailerId, actorId }: { retailerId: string; actorId: string }) {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: products = [] } = useProducts();
  const [pid, setPid] = useState("");
  const [qty, setQty] = useState("1");
  const [imeis, setImeis] = useState("");
  const [price, setPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const online = useOnline();
  const product = products.find((p) => p.id === pid);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !product) return;
    const list = imeis.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    const item = product.is_smartphone
      ? { product_id: product.id, qty: list.length, unit_price: Number(price || product.price), imeis: list }
      : { product_id: product.id, qty: Number(qty || 0), unit_price: Number(price || product.price), imeis: [] as string[] };
    if (!item.qty || item.unit_price < 0) return;
    setBusy(true);
    try {
      const result = await runOrQueue({ kind: "retailer_return", payload: { _retailer: retailerId, _items: [item], _date: todayDhaka() } }, !online, actorId);
      if (result.s === "error") { toast.error(result.error); return; }
      toast.success(t(result.s === "queued" ? "savedOffline" : "done"));
      setQty("1"); setImeis(""); setPrice("");
      qc.invalidateQueries();
    } finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit} className="grid gap-2 rounded-lg border border-dashed p-3">
      <div className="text-sm font-semibold">{t("retailerReturn")}</div>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_8rem_auto]">
        <BrandModelProductPicker value={pid} placeholder={t("selectProduct")} onChange={(v) => { setPid(v); const p = products.find((x) => x.id === v); if (p) setPrice(String(p.price)); }} />
        {product?.is_smartphone
          ? <Input placeholder="IMEI (comma separated)" value={imeis} onChange={(e) => setImeis(e.target.value)} />
          : <Input type="number" min={1} placeholder={t("qty")} value={qty} onChange={(e) => setQty(e.target.value)} />}
        <Input type="number" placeholder={t("price")} value={price} onChange={(e) => setPrice(e.target.value)} />
        <Button disabled={busy || !product}>{t("salesReturn")}</Button>
      </div>
    </form>
  );
}

/** Admin: create/revoke the retailer's public statement-portal link.
 * The plaintext token is returned once by create_portal_token and only
 * shown here — it is never stored in browser storage. */
function PortalLinkButtons({ retailer }: { retailer: RetailerRow }) {
  const { t } = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
  async function create() {
    if (busy) return;
    setBusy(true);
    const { data, error } = await rpc<any>("create_portal_token", { _retailer: retailer.id });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    const token = typeof data === "string" ? data : data?.token ?? data?.portal_token ?? (Array.isArray(data) ? data[0]?.token : null);
    if (!token) { toast.error(t("updatePending")); return; }
    setUrl(`${window.location.origin}/portal/${token}`);
  }
  async function revoke() {
    if (busy || !window.confirm(t("confirmAction"))) return;
    setBusy(true);
    const { error } = await rpc("revoke_portal_token", { _retailer: retailer.id });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    setUrl(null);
    toast.success(t("done"));
  }
  const phone = retailer.phone ? normalizeBdPhone(retailer.phone) : null;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="secondary" disabled={busy} onClick={create}>{t("createPortalLink")}</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={revoke}>{t("revokePortalLink")}</Button>
      {url && (
        <span className="flex w-full flex-wrap items-center gap-2 rounded-lg bg-muted p-2">
          <Input readOnly value={url} className="min-w-0 flex-1" onFocus={(e) => e.target.select()} aria-label={t("portalLink")} />
          <Button size="sm" onClick={async () => { await navigator.clipboard.writeText(url); toast.success(t("linkCopied")); }}>{t("copyLink")}</Button>
          {phone && (
            <Button size="sm" variant="secondary" asChild>
              <a href={`https://wa.me/${phone}?text=${encodeURIComponent(`আসসালামু আলাইকুম ${retailer.name}, FIROZA ENTERPRISE-এ আপনার হিসাব বিবরণী এই লিংকে দেখতে পারবেন: ${url}`)}`} target="_blank" rel="noreferrer">{t("sendWhatsApp")}</a>
            </Button>
          )}
          <span className="w-full text-xs text-muted-foreground">{t("portalLinkHelp")}</span>
        </span>
      )}
    </span>
  );
}
