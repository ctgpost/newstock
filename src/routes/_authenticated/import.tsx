import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useMe, useProducts, useRetailers, useSalesmen } from "@/lib/me";
import { rpc } from "@/lib/rpc";
import { useT } from "@/lib/i18n";
import { isValidImeiFormat, money } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/import")({
  head: () => pageHead("Excel Import", "FIROZA ENTERPRISE Excel import: retailers and opening stock."),
  component: ImportPage,
});

const db = supabase as any;
type Row = { row: number; error?: string; skip?: string; name?: string; phone?: string; address?: string;
  credit_limit?: number | null; due_days?: number; brand?: string; model?: string; is_smartphone?: boolean;
  price?: number; cost?: number | null; qty?: number; imeis?: string[] };
const get = (r: Record<string, unknown>, ...keys: string[]) => {
  const key = Object.keys(r).find((k) => keys.includes(k.trim().toLowerCase()));
  return key ? r[key] : "";
};
const str = (v: unknown) => String(v ?? "").trim();
const num = (v: unknown) => (v === "" || v == null ? NaN : Number(String(v).replace(/,/g, "")));

async function readSheet(file: File): Promise<Record<string, unknown>[]> {
  const XLSX = await import("xlsx");
  const book = XLSX.read(await file.arrayBuffer(), { type: "array" });
  const name = book.SheetNames[0];
  if (!name || !book.Sheets[name]) throw new Error("Workbook-এ পড়ার মতো sheet নেই");
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[name], { defval: "" });
}
async function downloadTemplate(kind: "retailers" | "stock") {
  const XLSX = await import("xlsx");
  const rows = kind === "retailers"
    ? [{ name: "উদাহরণ টেলিকম", phone: "01712345678", address: "কোনাবাড়ী, গাজীপুর", credit_limit: 50000, due_days: 30 }]
    : [
        { name: "Galaxy A15", brand: "Samsung", model: "Galaxy A15", type: "smartphone", price: 18000, cost: 16500, qty: "", imeis: "356938035643809, 356938035643810" },
        { name: "Nokia 105", brand: "Nokia", model: "105", type: "button", price: 2200, cost: 1900, qty: 20, imeis: "" },
      ];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), kind);
  XLSX.writeFile(book, `${kind}-import-template.xlsx`);
}

function ImportPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: retailers = [] } = useRetailers();
  const { data: products = [] } = useProducts();
  const { data: salesmen = [] } = useSalesmen();
  const [tab, setTab] = useState<"retailers" | "stock">("retailers");
  const [rows, setRows] = useState<Row[]>([]);
  const [salesmanId, setSalesmanId] = useState("");
  const [busy, setBusy] = useState(false);

  const catalog = useQuery({
    queryKey: ["import-catalog"],
    queryFn: async () => {
      const [b, m] = await Promise.all([
        db.from("product_brands").select("id,name").order("name"),
        db.from("product_models").select("id,brand_id,name").order("name"),
      ]);
      if (b.error) throw b.error;
      if (m.error) throw m.error;
      return { brands: b.data ?? [], models: m.data ?? [] };
    },
  });

  if (me && !me.isAdmin) return <div className="space-y-4"><PageTitle>{t("excelImport")}</PageTitle><p className="rounded-xl border p-4 text-sm">{t("adminOnly")}</p></div>;

  async function onFile(file: File) {
    try {
      const raw = await readSheet(file);
      if (tab === "retailers") {
        const existingPhones = new Set(retailers.map((r: any) => str(r.phone).replace(/\D/g, "")).filter(Boolean));
        const seen = new Set<string>();
        setRows(raw.map((r, i) => {
          const name = str(get(r, "name", "retailer", "shop", "দোকান", "নাম"));
          const phone = str(get(r, "phone", "mobile", "মোবাইল", "ফোন"));
          const address = str(get(r, "address", "ঠিকানা"));
          const credit = get(r, "credit_limit", "credit limit", "বাকির সীমা");
          const credit_limit = credit === "" ? null : num(credit);
          const dueRaw = get(r, "due_days", "due days");
          const due_days = dueRaw === "" ? 30 : num(dueRaw);
          const digits = phone.replace(/\D/g, "");
          let error = "", skip = "";
          if (!name) error = "নাম নেই";
          else if (credit_limit !== null && (!Number.isFinite(credit_limit) || credit_limit < 0)) error = "credit_limit ভুল";
          else if (!Number.isInteger(due_days) || due_days < 0 || due_days > 365) error = "due_days ভুল";
          else if (digits && (existingPhones.has(digits) || seen.has(digits))) skip = "একই মোবাইলের দোকান আগেই আছে";
          if (digits) seen.add(digits);
          return { row: i + 2, name, phone, address, credit_limit, due_days, ...(error ? { error } : {}), ...(skip ? { skip } : {}) };
        }).filter((r) => r.name || r.phone));
      } else {
        const existing = new Set(products.map((p) => `${p.name.toLowerCase()}|${str(p.model).toLowerCase()}`));
        const seen = new Set<string>();
        setRows(raw.map((r, i) => {
          const brand = str(get(r, "brand", "ব্র্যান্ড"));
          const model = str(get(r, "model", "মডেল"));
          const name = str(get(r, "name", "product", "product name", "নাম")) || `${brand} ${model}`.trim();
          const type = str(get(r, "type", "ধরন")).toLowerCase();
          const imeis = str(get(r, "imeis", "imei")).split(/[\s,;]+/).map((s) => s.replace(/\D/g, "")).filter(Boolean);
          const is_smartphone = imeis.length > 0 || ["smartphone", "smart phone", "smart", "স্মার্টফোন"].includes(type);
          const price = num(get(r, "price", "selling price", "বিক্রয় মূল্য", "বিক্রয় মূল্য"));
          const costRaw = get(r, "cost", "cost_price", "ক্রয় মূল্য");
          const cost = costRaw === "" ? null : num(costRaw);
          const qtyRaw = get(r, "qty", "quantity", "stock", "পরিমাণ");
          const qty = qtyRaw === "" ? 0 : num(qtyRaw);
          const key = `${name.toLowerCase()}|${model.toLowerCase()}`;
          let error = "", skip = "";
          if (!brand || !model) error = "brand ও model লাগবে";
          else if (!Number.isFinite(price) || price < 0) error = "price ভুল";
          else if (cost !== null && (!Number.isFinite(cost) || cost < 0)) error = "cost ভুল";
          else if (!Number.isInteger(qty) || qty < 0) error = "qty পূর্ণ সংখ্যা হতে হবে";
          else if (is_smartphone && imeis.some((x) => !/^\d{15}$/.test(x) || !isValidImeiFormat(x))) error = "ভুল IMEI আছে";
          else if (is_smartphone && imeis.length && (cost === null || cost <= 0)) error = "IMEI স্টকের জন্য cost লাগবে";
          else if (existing.has(key) || seen.has(key)) skip = "একই নাম+মডেলের product আগেই আছে";
          seen.add(key);
          return { row: i + 2, name, brand, model, is_smartphone, price, cost, qty, imeis, ...(error ? { error } : {}), ...(skip ? { skip } : {}) };
        }).filter((r) => r.name || r.brand));
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : String(e)); }
  }

  async function confirm() {
    const valid = rows.filter((r) => !r.error && !r.skip);
    if (!valid.length || busy) return;
    setBusy(true);
    let done = 0, failed = 0;
    try {
      if (tab === "retailers") {
        const owner = salesmanId || me?.id;
        for (const r of valid) {
          const { error } = await db.from("retailers").insert({
            name: r.name, phone: r.phone || null, address: r.address || null,
            credit_limit: r.credit_limit, due_days: r.due_days, salesman_id: owner,
          });
          if (error) failed++; else done++;
        }
        qc.invalidateQueries({ queryKey: ["retailers"] });
      } else {
        const brands = [...(catalog.data?.brands ?? [])];
        const models = [...(catalog.data?.models ?? [])];
        // Smartphone opening stock enters as a fully-paid purchase from an
        // "Opening Stock" supplier (record_purchase is the only validated
        // IMEI-stock path; paid = total so no supplier due is created).
        let openingSupplierId: string | null = null;
        const ensureSupplier = async () => {
          if (openingSupplierId) return openingSupplierId;
          const { data: found } = await db.from("suppliers").select("id").eq("name", "Opening Stock").maybeSingle();
          if (found) return (openingSupplierId = found.id);
          const { data, error } = await db.from("suppliers").insert({ name: "Opening Stock", phone: "", address: "" }).select("id").single();
          if (error) throw error;
          return (openingSupplierId = data.id);
        };
        for (const r of valid) {
          try {
            let brand = brands.find((b: any) => b.name.toLowerCase() === str(r.brand).toLowerCase());
            if (!brand) {
              const { data, error } = await db.from("product_brands").insert({ name: r.brand }).select("id,name").single();
              if (error) throw error;
              brand = data; brands.push(data);
            }
            let model = models.find((m: any) => m.brand_id === brand.id && m.name.toLowerCase() === str(r.model).toLowerCase());
            if (!model) {
              const { data, error } = await db.from("product_models").insert({ brand_id: brand.id, name: r.model }).select("id,brand_id,name").single();
              if (error) throw error;
              model = data; models.push(data);
            }
            const { data: product, error } = await db.from("products").insert({
              name: r.name, model: r.model, brand_id: brand.id, model_id: model.id,
              price: r.price, cost_price: r.cost ?? 0, is_smartphone: r.is_smartphone, stock_qty: 0,
            }).select("id").single();
            if (error) throw error;
            const imeis = r.imeis as string[];
            if (r.is_smartphone && imeis.length) {
              const supplier = await ensureSupplier();
              const total = imeis.length * Number(r.cost);
              const { error: pErr } = await rpc("record_purchase", {
                _supplier: supplier, _items: [{ product_id: product.id, cost_price: r.cost, imeis }],
                _paid: total, _date: null, _op: null,
              });
              if (pErr) throw new Error(pErr.message);
            } else if (!r.is_smartphone && Number(r.qty) > 0) {
              const { error: sErr } = await rpc("receive_stock", { _product: product.id, _qty: r.qty, _kind: "opening", _reason: "Opening stock imported from Excel", _date: null, _op: null });
              if (sErr) throw new Error(sErr.message);
            }
            done++;
          } catch { failed++; }
        }
        qc.invalidateQueries({ queryKey: ["products"] });
        qc.invalidateQueries({ queryKey: ["import-catalog"] });
      }
      toast.success(`${done}টি যোগ হয়েছে; ${failed}টি row ব্যর্থ`);
      if (!failed) setRows([]);
    } finally { setBusy(false); }
  }

  const validCount = rows.filter((r) => !r.error && !r.skip).length;
  return (
    <div className="space-y-5">
      <PageTitle>{t("excelImport")}</PageTitle>
      <div className="flex flex-wrap gap-2">
        <Button variant={tab === "retailers" ? "default" : "outline"} onClick={() => { setTab("retailers"); setRows([]); }}>{t("retailers")}</Button>
        <Button variant={tab === "stock" ? "default" : "outline"} onClick={() => { setTab("stock"); setRows([]); }}>{t("openingStockImport")}</Button>
        <Button variant="secondary" onClick={() => void downloadTemplate(tab)}>{t("downloadTemplate")}</Button>
        <Button variant="outline" onClick={() => document.getElementById("import-file")?.click()}>{t("chooseExcelFile")}</Button>
        <input id="import-file" type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFile(f); e.currentTarget.value = ""; }} />
      </div>
      {tab === "retailers" && (
        <div className="max-w-sm space-y-1">
          <Label>{t("assignSalesman")}</Label>
          <Select value={salesmanId || "__me__"} onValueChange={(v) => setSalesmanId(v === "__me__" ? "" : v)}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__me__">আমি (Admin)</SelectItem>
              {salesmen.map((s: any) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      {tab === "stock" && <p className="text-sm text-muted-foreground">{t("openingStockImportHelp")}</p>}
      {rows.length > 0 && (
        <section className="space-y-3">
          <div className="overflow-x-auto rounded-xl border">
            <table className="w-full text-sm">
              <thead><tr className="bg-muted text-left">
                <th className="p-2">Row</th>
                {tab === "retailers"
                  ? <><th className="p-2">{t("retailers")}</th><th className="p-2">মোবাইল</th><th className="p-2">বাকির সীমা</th></>
                  : <><th className="p-2">{t("products")}</th><th className="p-2">Brand/Model</th><th className="p-2">দাম</th><th className="p-2">স্টক</th></>}
                <th className="p-2">{t("status")}</th>
              </tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.row} className={r.error ? "bg-destructive/10" : r.skip ? "opacity-60" : ""}>
                    <td className="p-2">{r.row}</td>
                    {tab === "retailers"
                      ? <><td className="p-2">{str(r.name)}</td><td className="p-2">{str(r.phone)}</td><td className="p-2">{r.credit_limit == null ? "—" : money(Number(r.credit_limit))}</td></>
                      : <><td className="p-2">{str(r.name)}</td><td className="p-2">{str(r.brand)} / {str(r.model)}</td><td className="p-2">{money(Number(r.price))}</td><td className="p-2">{(r.imeis as string[]).length ? `${(r.imeis as string[]).length} IMEI` : str(r.qty)}</td></>}
                    <td className="p-2">{r.error ?? r.skip ?? "✓"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Button disabled={!validCount || busy} onClick={() => void confirm()}>{t("confirmImport")} ({validCount})</Button>
        </section>
      )}
    </div>
  );
}
