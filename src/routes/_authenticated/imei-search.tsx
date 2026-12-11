import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useT, type Key } from "@/lib/i18n";
import { isValidImeiFormat, money } from "@/lib/imei";
import { ImeiScanner } from "@/components/ImeiScanner";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export const Route = createFileRoute("/_authenticated/imei-search")({
  head: () => pageHead("IMEI খোঁজ", "FIROZA ENTERPRISE IMEI lifecycle search: purchase, issue, sale and return history."),
  component: ImeiSearch,
});

type Unit = { id: string; imei: string; status: string; salesman_id: string | null; retailer_id: string | null; supplier_id: string | null; purchase_id: string | null; created_at: string; products: { name: string; model: string | null } | null };
type Move = { id: string; kind: string; qty: number; unit_price: number; batch_no: string | null; txn_date: string; created_at: string; salesman_id: string; retailer_id: string | null; sale_id: string | null; products: { name: string } | null };
type Result = { unit: Unit | null; moves: Move[]; names: Map<string, string>; purchase: { doc_no: string | null; txn_date: string } | null; invoices: Map<string, string> };

const statusKey: Record<string, Key> = { in_stock: "statusInStock", with_salesman: "statusWithSalesman", sold: "statusSold", damaged: "statusDamaged" };
const moveKey: Record<string, Key> = { issue: "issuedToSr", sale: "soldToRetailer", return: "returnedToStock", damage: "damageReported" };
const fmtDate = (iso: string) => new Date(iso).toLocaleString("en-GB", { timeZone: "Asia/Dhaka", dateStyle: "medium", timeStyle: "short" });

function ImeiSearch() {
  const { t } = useT();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  // Explicit columns only: cost_price is column-revoked (migration 0028),
  // so select("*") would fail. RLS scopes what an SR can see.
  async function search(raw: string): Promise<boolean> {
    const imei = raw.replace(/\D/g, "");
    if (!/^\d{15}$/.test(imei)) { toast.error(t("imeiInvalid")); return false; }
    if (!isValidImeiFormat(imei)) toast.warning(t("imeiChecksumWarn"));
    setBusy(true);
    try {
      const [unitRes, moveRes] = await Promise.all([
        supabase.from("imei_units").select("id,imei,status,salesman_id,retailer_id,supplier_id,purchase_id,created_at,products(name,model)").eq("imei", imei).maybeSingle(),
        supabase.from("stock_movements").select("id,kind,qty,unit_price,batch_no,txn_date,created_at,salesman_id,retailer_id,sale_id,products(name)").eq("imei", imei).order("created_at", { ascending: true }),
      ]);
      if (unitRes.error) throw unitRes.error;
      if (moveRes.error) throw moveRes.error;
      const unit = (unitRes.data ?? null) as unknown as Unit | null;
      const moves = (moveRes.data ?? []) as unknown as Move[];
      const names = new Map<string, string>();
      const profileIds = [...new Set([unit?.salesman_id, ...moves.map((m) => m.salesman_id)].filter(Boolean))] as string[];
      const retailerIds = [...new Set([unit?.retailer_id, ...moves.map((m) => m.retailer_id)].filter(Boolean))] as string[];
      const saleIds = [...new Set(moves.map((m) => m.sale_id).filter(Boolean))] as string[];
      const [profiles, retailers, supplier, purchase, sales] = await Promise.all([
        profileIds.length ? supabase.from("profiles").select("id,full_name").in("id", profileIds) : Promise.resolve({ data: [], error: null }),
        retailerIds.length ? supabase.from("retailers").select("id,name,phone").in("id", retailerIds) : Promise.resolve({ data: [], error: null }),
        unit?.supplier_id ? supabase.from("suppliers").select("id,name").eq("id", unit.supplier_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
        unit?.purchase_id ? supabase.from("purchases").select("doc_no,txn_date").eq("id", unit.purchase_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
        saleIds.length ? supabase.from("sales").select("id,invoice_no").in("id", saleIds) : Promise.resolve({ data: [], error: null }),
      ]);
      for (const p of profiles.data ?? []) names.set(p.id, p.full_name);
      for (const r of retailers.data ?? []) names.set(r.id, r.phone ? `${r.name} · ${r.phone}` : r.name);
      if (supplier.data) names.set(supplier.data.id, supplier.data.name);
      const invoices = new Map<string, string>();
      for (const s of sales.data ?? []) if (s.invoice_no) invoices.set(s.id, s.invoice_no);
      setSearched(imei);
      setResult({ unit, moves, names, purchase: purchase.data ?? null, invoices });
      return Boolean(unit || moves.length);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const unit = result?.unit;
  const found = Boolean(result && (result.unit || result.moves.length));
  const holder = unit?.status === "with_salesman" && unit.salesman_id ? result?.names.get(unit.salesman_id)
    : unit?.status === "sold" && unit.retailer_id ? result?.names.get(unit.retailer_id) : undefined;

  return (
    <div className="space-y-4">
      <PageTitle>{t("imeiSearch")}</PageTitle>
      <p className="text-sm text-muted-foreground">{t("imeiSearchHelp")}</p>
      <form className="flex max-w-md items-end gap-2" onSubmit={(e) => { e.preventDefault(); void search(input); }}>
        <div className="flex-1 space-y-1">
          <Label htmlFor="imei-search-input">IMEI</Label>
          <Input id="imei-search-input" inputMode="numeric" autoComplete="off" placeholder="15-digit IMEI" value={input} onChange={(e) => setInput(e.target.value)} />
        </div>
        <Button type="submit" disabled={busy}>{t("search")}</Button>
      </form>
      <div className="max-w-md">
        <ImeiScanner validate={async (imei) => {
          setInput(imei);
          const ok = await search(imei);
          return { ok, message: ok ? imei : t("imeiNotFound") };
        }} />
      </div>
      {result && !found && (
        <p role="status" className="rounded-xl border border-destructive/30 p-4 text-sm text-destructive">{searched} — {t("imeiNotFound")}</p>
      )}
      {result && found && (
        <div className="space-y-4">
          <section className="rounded-xl border bg-card p-4">
            <div className="font-mono text-lg font-bold">{searched}</div>
            <div className="text-sm">{unit?.products?.name ?? result.moves[0]?.products?.name ?? ""}{unit?.products?.model ? ` · ${unit.products.model}` : ""}</div>
            {unit && (
              <div className="mt-2 text-sm">
                <span className="font-semibold">{t("currentStatus")}:</span>{" "}
                <span className="rounded-full bg-accent px-2 py-0.5 font-semibold text-accent-foreground">{t(statusKey[unit.status] ?? "currentStatus")}</span>
                {holder ? <span> · {holder}</span> : null}
              </div>
            )}
          </section>
          <section className="space-y-2">
            <h2 className="font-display text-base font-bold">{t("timeline")}</h2>
            <ol className="space-y-2">
              {unit && (
                <li className="rounded-xl border bg-card p-3 text-sm">
                  <b>{t("purchaseFrom")}</b>
                  {unit.supplier_id && result.names.get(unit.supplier_id) ? <> · {result.names.get(unit.supplier_id)}</> : null}
                  {result.purchase?.doc_no ? <> · {result.purchase.doc_no}</> : null}
                  <div className="text-muted-foreground">{fmtDate(unit.created_at)}</div>
                </li>
              )}
              {result.moves.map((m) => (
                <li key={m.id} className="rounded-xl border bg-card p-3 text-sm">
                  <b>{t(moveKey[m.kind] ?? "history")}</b>
                  {m.kind === "issue" && result.names.get(m.salesman_id) ? <> · {result.names.get(m.salesman_id)}</> : null}
                  {(m.kind === "sale" || m.kind === "return") && m.retailer_id && result.names.get(m.retailer_id) ? <> · {result.names.get(m.retailer_id)}</> : null}
                  {m.kind === "sale" && Number(m.unit_price) > 0 ? <> · {money(Number(m.unit_price))}</> : null}
                  {m.batch_no ? <> · {m.batch_no}</> : null}
                  {m.sale_id && result.invoices.get(m.sale_id) ? <> · {result.invoices.get(m.sale_id)}</> : null}
                  <div className="text-muted-foreground">{m.txn_date} · {fmtDate(m.created_at)}</div>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </div>
  );
}
