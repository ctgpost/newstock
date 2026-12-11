import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useMe, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { CartBuilder, type CartLine } from "@/components/CartBuilder";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/stock-transfer")({
  head: () => pageHead("মাল হস্তান্তর", "FIROZA ENTERPRISE stock transfer between salesmen with admin approval."),
  component: StockTransfer,
});

type Req = { id: string; status: string; payload: Record<string, unknown>; created_at: string; decision_reason: string | null };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883|stock_transfer/i.test((e as Error)?.message ?? "");
const statusBn: Record<string, string> = { pending_admin: "অ্যাডমিনের অনুমোদনের অপেক্ষায়", pending_sr: "গ্রহণ নিশ্চিতকরণ বাকি", awaiting_admin_finalize: "চূড়ান্তকরণ বাকি", completed: "সম্পন্ন", approved: "অনুমোদিত", rejected: "প্রত্যাখ্যাত" };

function StockTransfer() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: salesmen = [] } = useSalesmen();
  const [to, setTo] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [busy, setBusy] = useState(false);
  const mine = useQuery({
    queryKey: ["my-stock-transfers", me?.id], enabled: !!me?.id,
    queryFn: async (): Promise<Req[]> => {
      const { data, error } = await db.from("approval_requests").select("id,status,payload,created_at,decision_reason").eq("request_type", "stock_transfer").order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      return data ?? [];
    },
  });
  async function submit() {
    if (!to || !cart.length) { toast.error(t("transferTo")); return; }
    setBusy(true);
    const items = cart.map((l) => ({ product_id: l.product_id, qty: l.qty, imeis: l.imeis }));
    const { error } = await rpc("request_stock_transfer", { _to_salesman: to, _items: items });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("sendTransferRequest")); setCart([]); setTo("");
    qc.invalidateQueries({ queryKey: ["my-stock-transfers"] }); qc.invalidateQueries({ queryKey: ["approval-requests"] });
  }
  const nameOf = (id: unknown) => salesmen.find((s: any) => s.id === id)?.full_name ?? "—";
  return (
    <div className="space-y-5">
      <PageTitle>{t("stockTransfer")}</PageTitle>
      <p className="text-sm text-muted-foreground">{t("transferHelp")}</p>
      {me?.isAdmin
        ? <p className="rounded-xl border p-4 text-sm text-muted-foreground">হস্তান্তরের অনুরোধ এস আর নিজের অ্যাকাউন্ট থেকে পাঠাবেন; আপনি অনুমোদন ইনবক্স থেকে সিদ্ধান্ত দেবেন। নিচে সব অনুরোধের অবস্থা দেখা যাচ্ছে।</p>
        : <section className="space-y-4 rounded-xl border bg-card p-4">
            <div className="max-w-sm space-y-1"><Label>{t("transferTo")}</Label>
              <Select value={to} onValueChange={setTo}><SelectTrigger><SelectValue placeholder={t("transferTo")} /></SelectTrigger>
              <SelectContent>{salesmen.filter((s: any) => s.id !== me?.id).map((s: any) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}</SelectContent></Select></div>
            {me?.id && <CartBuilder mode="return" salesmanId={me.id} cart={cart} setCart={setCart} />}
            <Button disabled={busy || !to || !cart.length} onClick={submit}>{t("sendTransferRequest")}</Button>
          </section>}
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-display text-lg font-bold">{t("myTransferRequests")}</h2>
        {mine.isError ? <p role="alert" className="text-sm text-destructive">{missing(mine.error) ? t("updatePending") : (mine.error as Error).message}</p>
        : mine.isLoading ? <p className="text-sm text-muted-foreground">{t("loading")}</p>
        : !(mine.data ?? []).length ? <p className="text-sm text-muted-foreground">{t("noData")}</p>
        : (mine.data ?? []).map((r) => {
            const items = Array.isArray(r.payload?.["items"]) ? r.payload["items"] as { qty?: number; imeis?: string[] }[] : [];
            const units = items.reduce((s, i) => s + Number(i.qty ?? i.imeis?.length ?? 0), 0);
            return <article key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
              <span>{nameOf(r.payload?.["from_salesman"] ?? r.payload?.["from"])} → <b>{nameOf(r.payload?.["to_salesman"] ?? r.payload?.["to"])}</b> · {units} {t("totalUnits")}</span>
              <span className="rounded-full bg-muted px-2 py-1 text-xs">{statusBn[r.status] ?? r.status}</span>
              <span className="w-full text-xs text-muted-foreground">{new Date(r.created_at).toLocaleString("en-GB", { timeZone: "Asia/Dhaka", dateStyle: "medium", timeStyle: "short" })}{r.decision_reason ? ` · ${r.decision_reason}` : ""}</span>
            </article>;
          })}
      </section>
    </div>
  );
}
