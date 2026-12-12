import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useProducts } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { isValidImeiFormat } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { PrintSheet } from "@/components/PrintDocs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/_authenticated/labels")({
  head: () => pageHead("লেবেল ছাপা", "FIROZA ENTERPRISE IMEI barcode label printing."),
  component: Labels,
});

// Code 39 element patterns (9 elements per char, 1 = wide), start/stop '*'.
const CODE39: Record<string, string> = {
  "0": "000110100", "1": "100100001", "2": "001100001", "3": "101100000", "4": "000110001",
  "5": "100110000", "6": "001110000", "7": "000100101", "8": "100100100", "9": "001100100",
  "*": "010010100",
};
function Barcode({ value }: { value: string }) {
  const bars: { x: number; w: number }[] = [];
  let x = 0;
  for (const ch of `*${value}*`) {
    const pat = CODE39[ch];
    if (!pat) continue;
    [...pat].forEach((bit, i) => {
      const w = bit === "1" ? 3 : 1;
      if (i % 2 === 0) bars.push({ x, w });
      x += w;
    });
    x += 1; // inter-character gap
  }
  return (
    <svg viewBox={`0 0 ${x} 40`} width="100%" height="40" preserveAspectRatio="none" role="img" aria-label={value}>
      {bars.map((b, i) => <rect key={i} x={b.x} y={0} width={b.w} height={40} fill="#000" />)}
    </svg>
  );
}

function Labels() {
  const { t } = useT();
  const { data: products = [] } = useProducts();
  const [text, setText] = useState("");
  const [productId, setProductId] = useState("");
  const [copies, setCopies] = useState("1");
  const [printing, setPrinting] = useState(false);

  const imeis = useMemo(() => [...new Set(text.split(/[\s,;]+/).map((s) => s.replace(/\D/g, "")).filter(Boolean))], [text]);
  const valid = imeis.filter((i) => /^\d{15}$/.test(i));
  const invalid = imeis.filter((i) => !/^\d{15}$/.test(i));
  const product = products.find((p) => p.id === productId);
  const copyCount = Math.min(20, Math.max(1, Math.floor(Number(copies) || 1)));
  const labels = valid.flatMap((imei) => Array.from({ length: copyCount }, () => imei));

  const sheet = (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, fontFamily: "sans-serif" }}>
      {labels.map((imei, i) => (
        <div key={`${imei}-${i}`} style={{ border: "1px dashed #94a3b8", padding: "6px 8px", textAlign: "center", breakInside: "avoid" }}>
          <div style={{ fontSize: 11, fontWeight: 700 }}>{product?.name ?? "FIROZA ENTERPRISE"}</div>
          <Barcode value={imei} />
          <div style={{ fontSize: 12, fontFamily: "monospace", letterSpacing: 1 }}>{imei}</div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="space-y-5">
      <PageTitle>{t("labelPrint")}</PageTitle>
      <p className="text-sm text-muted-foreground">{t("labelPrintHelp")}</p>
      <div className="grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-3">
        <div className="space-y-1 md:col-span-3">
          <Label htmlFor="label-imeis">IMEI (প্রতি লাইনে একটি / one per line)</Label>
          <Textarea id="label-imeis" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder={"356938035643809\n356938035643810"} />
        </div>
        <div className="space-y-1">
          <Label>{t("products")}</Label>
          <Select value={productId || "__none__"} onValueChange={(v) => setProductId(v === "__none__" ? "" : v)}>
            <SelectTrigger><SelectValue placeholder="—" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">—</SelectItem>
              {products.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="label-copies">{t("labelCopies")}</Label>
          <Input id="label-copies" type="number" min={1} max={20} value={copies} onChange={(e) => setCopies(e.target.value)} />
        </div>
        <div className="flex items-end">
          <Button disabled={!labels.length} onClick={() => {
            const badChecksum = valid.filter((i) => !isValidImeiFormat(i));
            if (badChecksum.length) toast.warning(`${t("imeiChecksumWarn")}: ${badChecksum.length}`);
            setPrinting(true);
          }}>{t("labelPrint")} ({labels.length})</Button>
        </div>
      </div>
      {invalid.length > 0 && <p role="alert" className="rounded-xl border border-destructive/30 p-3 text-sm text-destructive">{t("imeiInvalid")}: {invalid.join(", ")}</p>}
      {labels.length > 0 && <div className="rounded-xl border bg-white p-3">{sheet}</div>}
      {printing && <PrintSheet onDone={() => setPrinting(false)}>{sheet}</PrintSheet>}
    </div>
  );
}
