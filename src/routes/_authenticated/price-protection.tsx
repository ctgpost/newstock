import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useMe, useProducts } from "@/lib/me";
import { useT, type Key } from "@/lib/i18n";
import { money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/price-protection")({
  head: () => pageHead("দাম কমার ক্ষতিপূরণ দাবি", "FIROZA ENTERPRISE brand price-protection claims."),
  component: PriceProtection,
});

type Claim = { id: string; brand_id: string | null; product_id: string | null; old_price: number; new_price: number; qty: number; stock_date: string | null; status: string; notes: string | null; created_at: string; claim_amount?: number | null };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const STATUSES = ["draft", "submitted", "approved", "rejected", "paid"] as const;
const statusKey: Record<(typeof STATUSES)[number], Key> = { draft: "draft", submitted: "submitted", approved: "approved", rejected: "rejected", paid: "paidStatus" };
const amountOf = (c: Claim) => c.claim_amount != null ? Number(c.claim_amount) : Math.max(0, Number(c.old_price) - Number(c.new_price)) * Number(c.qty);

function PriceProtection() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: products = [] } = useProducts();
  const [form, setForm] = useState({ brand_id: "", product_id: "", old_price: "", new_price: "", qty: "", stock_date: todayDhaka(), notes: "" });
  const [busy, setBusy] = useState(false);

  const brands = useQuery({
    queryKey: ["product-brands"],
    queryFn: async (): Promise<{ id: string; name: string }[]> => {
      const { data, error } = await db.from("product_brands").select("id,name").order("name");
      if (error) throw error;
      return data ?? [];
    },
  });
  const claims = useQuery({
    queryKey: ["price-protection-claims"],
    queryFn: async (): Promise<Claim[]> => {
      const { data, error } = await db.from("price_protection_claims").select("*").order("created_at", { ascending: false }).limit(500);
      if (error) throw error;
      return data ?? [];
    },
  });

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const oldP = Number(form.old_price), newP = Number(form.new_price), qty = Number(form.qty);
    if (busy || !form.brand_id || !(oldP > newP) || !(qty > 0)) { toast.error(t("createClaim")); return; }
    setBusy(true);
    const { error } = await rpc("create_price_claim", {
      _brand: form.brand_id, _product: form.product_id || null,
      _old: oldP, _new: newP, _qty: qty,
      _stock_date: form.stock_date || null, _notes: form.notes.trim() || null,
    });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("done"));
    setForm({ brand_id: "", product_id: "", old_price: "", new_price: "", qty: "", stock_date: todayDhaka(), notes: "" });
    qc.invalidateQueries({ queryKey: ["price-protection-claims"] });
  }
  async function setStatus(c: Claim, status: string) {
    const { error } = await db.from("price_protection_claims").update({ status }).eq("id", c.id);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    qc.invalidateQueries({ queryKey: ["price-protection-claims"] });
  }

  if (claims.isError && missing(claims.error)) {
    return <div className="space-y-4"><PageTitle>{t("priceProtection")}</PageTitle><p className="rounded-xl border bg-card p-4 text-sm">{t("updatePending")}</p></div>;
  }
  if (me && !me.isAdmin) {
    return <div className="space-y-4"><PageTitle>{t("priceProtection")}</PageTitle><p className="rounded-xl border bg-card p-4 text-sm">শুধু অ্যাডমিনের জন্য।</p></div>;
  }
  const list = claims.data ?? [];
  const brandName = (id: string | null) => brands.data?.find((b) => b.id === id)?.name ?? "";
  const productName = (id: string | null) => products.find((p) => p.id === id)?.name ?? "";
  const brandProducts = form.brand_id ? products.filter((p) => p.brand_id === form.brand_id) : products;
  return (
    <div className="space-y-6">
      <PageTitle>{t("priceProtection")}</PageTitle>
      <div className="flex flex-wrap gap-3 text-sm">
        <span className="rounded-xl border bg-card px-4 py-2">{t("totalApproved")}: <b>{money(list.filter((c) => c.status === "approved" || c.status === "paid").reduce((s, c) => s + amountOf(c), 0))}</b></span>
        <span className="rounded-xl border bg-card px-4 py-2">{t("totalPaid")}: <b>{money(list.filter((c) => c.status === "paid").reduce((s, c) => s + amountOf(c), 0))}</b></span>
      </div>
      <form onSubmit={create} className="grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-4">
        <div className="space-y-1"><Label>Brand</Label>
          <Select value={form.brand_id} onValueChange={(v) => setForm({ ...form, brand_id: v, product_id: "" })}>
            <SelectTrigger><SelectValue placeholder="Brand" /></SelectTrigger>
            <SelectContent>{(brands.data ?? []).map((b) => <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}</SelectContent>
          </Select></div>
        <div className="space-y-1"><Label>Product</Label>
          <Select value={form.product_id} onValueChange={(v) => { const p = products.find((x) => x.id === v); setForm({ ...form, product_id: v, brand_id: p?.brand_id ?? form.brand_id, new_price: p ? String(p.price) : form.new_price }); }}>
            <SelectTrigger><SelectValue placeholder="Product" /></SelectTrigger>
            <SelectContent>{brandProducts.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
          </Select></div>
        <div className="space-y-1"><Label htmlFor="pp-old">{t("oldPrice")}</Label>
          <Input id="pp-old" type="number" required value={form.old_price} onChange={(e) => setForm({ ...form, old_price: e.target.value })} /></div>
        <div className="space-y-1"><Label htmlFor="pp-new">{t("newPrice")}</Label>
          <Input id="pp-new" type="number" required value={form.new_price} onChange={(e) => setForm({ ...form, new_price: e.target.value })} /></div>
        <div className="space-y-1"><Label htmlFor="pp-qty">{t("qty")}</Label>
          <Input id="pp-qty" type="number" required min={1} value={form.qty} onChange={(e) => setForm({ ...form, qty: e.target.value })} /></div>
        <div className="space-y-1"><Label htmlFor="pp-date">{t("stockDate")}</Label>
          <Input id="pp-date" type="date" value={form.stock_date} onChange={(e) => setForm({ ...form, stock_date: e.target.value })} /></div>
        <div className="space-y-1"><Label htmlFor="pp-notes">{t("note")}</Label>
          <Input id="pp-notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></div>
        <div className="flex items-end"><Button disabled={busy}>{t("createClaim")}</Button></div>
        {Number(form.old_price) > Number(form.new_price) && Number(form.qty) > 0 && (
          <p className="text-sm md:col-span-4">{t("claimAmount")}: <b>{money((Number(form.old_price) - Number(form.new_price)) * Number(form.qty))}</b></p>
        )}
      </form>
      <div className="space-y-3">
        {list.map((c) => (
          <div key={c.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4 text-sm">
            <div className="min-w-0 flex-1">
              <div className="font-display font-bold">{brandName(c.brand_id)}{productName(c.product_id) ? ` · ${productName(c.product_id)}` : ""}</div>
              <div className="text-xs text-muted-foreground">
                {money(Number(c.old_price))} → {money(Number(c.new_price))} × {c.qty}
                {c.stock_date ? ` · ${t("stockDate")}: ${String(c.stock_date).slice(0, 10)}` : ""}
                {c.notes ? ` · ${c.notes}` : ""}
              </div>
            </div>
            <span className="font-bold">{t("claimAmount")}: {money(amountOf(c))}</span>
            <Select value={STATUSES.includes(c.status as any) ? c.status : "draft"} onValueChange={(v) => setStatus(c, v)}>
              <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
              <SelectContent>{STATUSES.map((s) => <SelectItem key={s} value={s}>{t(statusKey[s])}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        ))}
        {!claims.isPending && list.length === 0 && <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{t("priceProtection")} — 0</p>}
      </div>
    </div>
  );
}
