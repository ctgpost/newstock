import { pageHead } from "@/lib/page-head";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useT } from "@/lib/i18n";
import { money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export const Route = createFileRoute("/_authenticated/search")({
  head: () => pageHead("খুঁজুন", "FIROZA ENTERPRISE global search: IMEI, retailer, invoice, product, SR."),
  component: GlobalSearch,
});

const db = supabase as any;
type Results = { imeis: any[]; retailers: any[]; invoices: any[]; products: any[]; salesmen: any[] };
const empty: Results = { imeis: [], retailers: [], invoices: [], products: [], salesmen: [] };
// Escape PostgREST ilike wildcards in user input.
const like = (q: string) => `%${q.replace(/[%_\\]/g, "\\$&")}%`;

function GlobalSearch() {
  const { t } = useT();
  const [q, setQ] = useState("");
  const [res, setRes] = useState<Results>(empty);
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setRes(empty); setSearched(false); return; }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setBusy(true);
      const pat = like(term);
      const digits = term.replace(/\D/g, "");
      // Every query is RLS-scoped; a failing group (e.g. pending migration)
      // degrades to empty instead of breaking the whole search.
      const run = async (p: PromiseLike<{ data: any; error: any }>) => {
        try { const { data, error } = await p; return error ? [] : (data ?? []); } catch { return []; }
      };
      const [imeis, retailers, invoices, products, salesmen] = await Promise.all([
        digits.length >= 4
          ? run(db.from("imei_units").select("id,imei,status,products(name,model)").ilike("imei", like(digits)).limit(10))
          : Promise.resolve([]),
        run(db.from("retailers").select("id,name,phone,address").or(`name.ilike.${pat},phone.ilike.${pat}`).limit(10)),
        run(db.from("sales").select("id,invoice_no,total,paid,txn_date,retailers(name)").ilike("invoice_no", pat).order("txn_date", { ascending: false }).limit(10)),
        run(db.from("products").select("id,name,model,price,is_smartphone").or(`name.ilike.${pat},model.ilike.${pat}`).limit(10)),
        run(db.from("profiles").select("id,full_name").ilike("full_name", pat).limit(10)),
      ]);
      if (cancelled) return;
      setRes({ imeis, retailers, invoices, products, salesmen });
      setSearched(true);
      setBusy(false);
    }, 300);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [q]);

  const total = res.imeis.length + res.retailers.length + res.invoices.length + res.products.length + res.salesmen.length;
  const group = (title: string, rows: any[], render: (r: any) => React.ReactNode) =>
    rows.length > 0 && (
      <section className="space-y-2">
        <h2 className="text-sm font-bold">{title} ({rows.length})</h2>
        <div className="grid gap-2 md:grid-cols-2">{rows.map(render)}</div>
      </section>
    );
  const card = "block rounded-xl border bg-card p-3 text-sm hover:bg-accent";

  return (
    <div className="space-y-5">
      <PageTitle>{t("globalSearch")}</PageTitle>
      <div className="space-y-1">
        <Label htmlFor="global-search">{t("globalSearchHelp")}</Label>
        <Input id="global-search" autoFocus autoComplete="off" placeholder="IMEI / দোকান / মোবাইল / invoice / product / SR…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {busy && <p className="text-sm text-muted-foreground">{t("searching")}</p>}
      {searched && !busy && total === 0 && <p role="status" className="rounded-xl border p-4 text-sm">{t("searchNoResults")}</p>}
      {group("IMEI", res.imeis, (r) => (
        <Link key={r.id} to="/imei-search" onClick={() => { void navigator.clipboard?.writeText(r.imei).catch(() => {}); }} className={card}>
          <span className="font-mono font-semibold">{r.imei}</span>
          <span className="block text-muted-foreground">{r.products?.name ?? ""} · {r.status} · {t("imeiCopiedHint")}</span>
        </Link>
      ))}
      {group(t("retailers"), res.retailers, (r) => (
        <Link key={r.id} to="/retailers" className={card}>
          <span className="font-semibold">{r.name}</span>
          <span className="block text-muted-foreground">{[r.phone, r.address].filter(Boolean).join(" · ")}</span>
        </Link>
      ))}
      {group("Invoice", res.invoices, (r) => (
        <Link key={r.id} to="/sales" className={card}>
          <span className="font-semibold">{r.invoice_no ?? r.id.slice(0, 8)}</span>
          <span className="block text-muted-foreground">{r.retailers?.name ?? ""} · {r.txn_date} · {money(Number(r.total))} (পরিশোধিত {money(Number(r.paid))})</span>
        </Link>
      ))}
      {group(t("products"), res.products, (r) => (
        <Link key={r.id} to="/products" className={card}>
          <span className="font-semibold">{r.name}</span>
          <span className="block text-muted-foreground">{r.is_smartphone ? t("smartphone") : t("buttonPhone")} · {money(Number(r.price))}</span>
        </Link>
      ))}
      {group("SR", res.salesmen, (r) => (
        <Link key={r.id} to="/salesmen" className={card}><span className="font-semibold">{r.full_name}</span></Link>
      ))}
    </div>
  );
}
