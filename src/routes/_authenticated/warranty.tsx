import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useRetailers } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { isValidImeiFormat, money } from "@/lib/imei";
import { ImeiScanner } from "@/components/ImeiScanner";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/_authenticated/warranty")({
  head: () => pageHead("ওয়ারেন্টি", "FIROZA ENTERPRISE warranty lookup and service claims."),
  component: Warranty,
});

type Lookup = { found?: boolean; imei?: string; product_name?: string; retailer_id?: string; retailer_name?: string; sale_date?: string; sold_at?: string; invoice_no?: string; price?: number; warranty_months?: number; expiry_date?: string; warranty_expiry?: string; in_warranty?: boolean };
type Claim = { id: string; imei: string; retailer_id: string | null; customer_name: string | null; customer_phone: string | null; problem: string; status: string; received_at: string; resolved_at: string | null; notes: string | null };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const STATUSES = ["received", "sent_to_brand", "repaired", "replaced", "rejected", "delivered"] as const;
const statusBn: Record<string, string> = { received: "জমা নেওয়া হয়েছে", sent_to_brand: "ব্র্যান্ডে পাঠানো হয়েছে", repaired: "মেরামত হয়েছে", replaced: "বদলি দেওয়া হয়েছে", rejected: "প্রত্যাখ্যাত", delivered: "ক্রেতাকে ফেরত দেওয়া হয়েছে" };
const fmt = (iso?: string | null) => iso ? new Date(iso).toLocaleDateString("en-GB", { timeZone: "Asia/Dhaka", dateStyle: "medium" }) : "—";

function Warranty() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: retailers = [] } = useRetailers();
  const [imei, setImei] = useState("");
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ imei: "", retailer_id: "", customer_name: "", customer_phone: "", problem: "", notes: "" });
  const claims = useQuery({
    queryKey: ["warranty-claims"],
    queryFn: async (): Promise<Claim[]> => {
      const { data, error } = await db.from("warranty_claims").select("id,imei,retailer_id,customer_name,customer_phone,problem,status,received_at,resolved_at,notes").order("received_at", { ascending: false }).limit(200);
      if (error) throw error;
      return data ?? [];
    },
  });
  async function search(raw: string): Promise<boolean> {
    const clean = raw.replace(/\D/g, "");
    if (!/^\d{15}$/.test(clean)) { toast.error(t("imeiInvalid")); return false; }
    if (!isValidImeiFormat(clean)) toast.warning(t("imeiChecksumWarn"));
    setBusy(true);
    const { data, error } = await rpc<Lookup | Lookup[]>("warranty_lookup", { _imei: clean });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return false; }
    const row = Array.isArray(data) ? data[0] : data;
    setLookup(row ?? { found: false, imei: clean });
    setForm((f) => ({ ...f, imei: clean, retailer_id: row?.retailer_id ?? f.retailer_id }));
    return !!row && row.found !== false;
  }
  async function createClaim() {
    const clean = form.imei.replace(/\D/g, "");
    if (!/^\d{15}$/.test(clean) || form.problem.trim().length < 3) { toast.error(t("problem")); return; }
    setBusy(true);
    const { error } = await db.from("warranty_claims").insert({ imei: clean, retailer_id: form.retailer_id || null, customer_name: form.customer_name.trim() || null, customer_phone: form.customer_phone.trim() || null, problem: form.problem.trim(), notes: form.notes.trim() || null, status: "received" });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save")); setForm({ imei: clean, retailer_id: "", customer_name: "", customer_phone: "", problem: "", notes: "" });
    qc.invalidateQueries({ queryKey: ["warranty-claims"] });
  }
  async function setStatus(c: Claim, status: string) {
    const done = status === "delivered" || status === "rejected" || status === "replaced";
    const { error } = await db.from("warranty_claims").update({ status, resolved_at: done ? new Date().toISOString() : null }).eq("id", c.id);
    if (error) { toast.error(error.message); return; }
    qc.invalidateQueries({ queryKey: ["warranty-claims"] });
  }
  const expiry = lookup?.expiry_date ?? lookup?.warranty_expiry;
  return (
    <div className="space-y-5">
      <PageTitle>{t("warranty")}</PageTitle>
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-display text-lg font-bold">{t("warrantyLookup")}</h2>
        <div className="flex flex-wrap gap-2">
          <Input aria-label="IMEI" inputMode="numeric" placeholder="IMEI (15 digit)" value={imei} onChange={(e) => setImei(e.target.value)} className="max-w-xs" />
          <Button disabled={busy} onClick={() => search(imei)}>{t("search")}</Button>
        </div>
        <ImeiScanner validate={async (scanned) => { setImei(scanned); const ok = await search(scanned); return { ok, message: ok ? t("inWarranty") : t("imeiNotFound") }; }} />
        {lookup && (lookup.found === false && !lookup.product_name
          ? <p className="rounded-lg border p-3 text-sm text-muted-foreground">{t("imeiNotFound")}</p>
          : <div className="space-y-1 rounded-lg border p-3 text-sm">
              <p className={`font-bold ${lookup.in_warranty ? "text-success" : "text-destructive"}`}>{lookup.in_warranty ? `✓ ${t("inWarranty")}` : `✗ ${t("outOfWarranty")}`}</p>
              {lookup.product_name && <p>{lookup.product_name} · IMEI {lookup.imei ?? imei}</p>}
              {lookup.retailer_name && <p>{t("retailer")}: {lookup.retailer_name}</p>}
              <p>{t("soldOn")}: {fmt(lookup.sale_date ?? lookup.sold_at)}{lookup.invoice_no ? ` · Invoice ${lookup.invoice_no}` : ""}{lookup.price != null ? ` · ${money(Number(lookup.price))}` : ""}</p>
              <p>{t("warrantyExpiry")}: {fmt(expiry)}{lookup.warranty_months != null ? ` (${lookup.warranty_months} মাস)` : ""}</p>
            </div>)}
      </section>
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-display text-lg font-bold">{t("newClaim")}</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1"><Label htmlFor="claim-imei">IMEI</Label><Input id="claim-imei" inputMode="numeric" value={form.imei} onChange={(e) => setForm({ ...form, imei: e.target.value })} /></div>
          <div className="space-y-1"><Label>{t("retailer")}</Label>
            <Select value={form.retailer_id || "none"} onValueChange={(v) => setForm({ ...form, retailer_id: v === "none" ? "" : v })}>
              <SelectTrigger><SelectValue placeholder={t("selectRetailer")} /></SelectTrigger>
              <SelectContent><SelectItem value="none">—</SelectItem>{retailers.map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent>
            </Select></div>
          <div className="space-y-1"><Label htmlFor="claim-customer">{t("customerName")}</Label><Input id="claim-customer" value={form.customer_name} onChange={(e) => setForm({ ...form, customer_name: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="claim-phone">{t("customerPhone")}</Label><Input id="claim-phone" inputMode="tel" value={form.customer_phone} onChange={(e) => setForm({ ...form, customer_phone: e.target.value })} /></div>
          <div className="space-y-1 sm:col-span-2"><Label htmlFor="claim-problem">{t("problem")}</Label><Textarea id="claim-problem" value={form.problem} onChange={(e) => setForm({ ...form, problem: e.target.value })} /></div>
          <div className="space-y-1 sm:col-span-2"><Label htmlFor="claim-notes">{t("notes")}</Label><Input id="claim-notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></div>
        </div>
        <Button disabled={busy} onClick={createClaim}>{t("save")}</Button>
      </section>
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-display text-lg font-bold">{t("claims")}</h2>
        {claims.isError ? <p role="alert" className="text-sm text-destructive">{missing(claims.error) ? t("updatePending") : (claims.error as Error).message}</p>
        : claims.isLoading ? <p className="text-sm text-muted-foreground">{t("loading")}</p>
        : !(claims.data ?? []).length ? <p className="text-sm text-muted-foreground">{t("noData")}</p>
        : (claims.data ?? []).map((c) => <article key={c.id} className="space-y-2 rounded-lg border p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2"><b>IMEI {c.imei}</b><span className="text-xs text-muted-foreground">{t("receivedAt")}: {fmt(c.received_at)}</span></div>
            <p>{c.problem}</p>
            <p className="text-xs text-muted-foreground">{[c.customer_name, c.customer_phone, retailers.find((r: any) => r.id === c.retailer_id)?.name, c.notes].filter(Boolean).join(" · ")}</p>
            <div className="flex items-center gap-2"><Label>{t("claimStatus")}</Label>
              <Select value={c.status} onValueChange={(v) => setStatus(c, v)}><SelectTrigger className="w-64"><SelectValue /></SelectTrigger>
              <SelectContent>{STATUSES.map((s) => <SelectItem key={s} value={s}>{statusBn[s]}</SelectItem>)}</SelectContent></Select>
              {c.resolved_at && <span className="text-xs text-muted-foreground">{fmt(c.resolved_at)}</span>}</div>
          </article>)}
      </section>
    </div>
  );
}
