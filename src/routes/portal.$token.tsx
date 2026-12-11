import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { rpc } from "@/lib/rpc";
import { money } from "@/lib/imei";

// Public retailer statement page — no login, access is the unguessable
// token in the URL (portal_statement is anon-callable and token-scoped).
export const Route = createFileRoute("/portal/$token")({
  head: () => pageHead("হিসাব বিবরণী", "FIROZA ENTERPRISE retailer account statement."),
  component: Portal,
});

type Row = any;
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const fmtDate = (v: unknown) => {
  if (!v) return "—";
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v).slice(0, 10)
    : d.toLocaleDateString("en-GB", { timeZone: "Asia/Dhaka", dateStyle: "medium" });
};

function Portal() {
  const { token } = Route.useParams();
  const q = useQuery({
    queryKey: ["portal-statement", token],
    retry: false,
    queryFn: async (): Promise<Row | null> => {
      const { data, error } = await rpc<any>("portal_statement", { _token: token });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      return row ?? null;
    },
  });

  if (q.isPending) return <Shell><p className="text-center text-sm text-muted-foreground">লোড হচ্ছে…</p></Shell>;
  const d = q.data;
  const valid = !q.isError && d && (d.retailer_name ?? d.retailer?.name ?? d.name);
  if (!valid) {
    return (
      <Shell>
        <div className="rounded-xl border bg-card p-6 text-center">
          <p className="font-display text-lg font-bold">লিংকটি সঠিক নয় বা বাতিল করা হয়েছে</p>
          <p className="mt-2 text-sm text-muted-foreground">অনুগ্রহ করে FIROZA ENTERPRISE-এর কাছ থেকে নতুন লিংক চেয়ে নিন।</p>
        </div>
      </Shell>
    );
  }
  const business = d.business_name ?? d.business?.name ?? "FIROZA ENTERPRISE";
  const retailer = d.retailer_name ?? d.retailer?.name ?? d.name;
  const due = num(d.current_due ?? d.due ?? d.balance);
  const totalSales = num(d.total_sales ?? d.totals?.sales ?? d.total);
  const totalPaid = num(d.total_paid ?? d.totals?.paid ?? d.paid);
  const sales: Row[] = d.recent_sales ?? d.sales ?? [];
  const payments: Row[] = d.recent_payments ?? d.payments ?? [];
  return (
    <Shell>
      <div className="rounded-xl border bg-card p-5 text-center">
        <div className="font-display text-xl font-bold">{business}</div>
        <div className="mt-1 text-sm text-muted-foreground">হিসাব বিবরণী · {retailer}</div>
        <div className="mt-4 text-sm text-muted-foreground">বর্তমান বাকি</div>
        <div className="font-display text-4xl font-bold text-destructive">{money(due)}</div>
        <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
          <div className="rounded-lg bg-muted p-3">মোট ক্রয়<div className="font-display text-lg font-bold">{money(totalSales)}</div></div>
          <div className="rounded-lg bg-muted p-3">মোট পরিশোধ<div className="font-display text-lg font-bold text-success">{money(totalPaid)}</div></div>
        </div>
      </div>
      {sales.length > 0 && (
        <section className="rounded-xl border bg-card p-4">
          <h2 className="mb-2 font-display font-bold">সাম্প্রতিক ক্রয়</h2>
          <div className="space-y-1 text-sm">
            {sales.map((s, i) => (
              <div key={s.id ?? i} className="flex items-center justify-between gap-2 rounded bg-muted px-2 py-1.5">
                <span className="min-w-0 flex-1 truncate">{s.invoice_no ? `Invoice ${s.invoice_no}` : "বিক্রি"}</span>
                <span className="shrink-0 text-muted-foreground">{fmtDate(s.txn_date ?? s.date ?? s.created_at)}</span>
                <span className="shrink-0 font-semibold">{money(num(s.total ?? s.amount))}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {payments.length > 0 && (
        <section className="rounded-xl border bg-card p-4">
          <h2 className="mb-2 font-display font-bold">সাম্প্রতিক পরিশোধ</h2>
          <div className="space-y-1 text-sm">
            {payments.map((p, i) => (
              <div key={p.id ?? i} className="flex items-center justify-between gap-2 rounded bg-muted px-2 py-1.5">
                <span className="min-w-0 flex-1 truncate">{p.receipt_no ? `Receipt ${p.receipt_no}` : "পরিশোধ"}{p.method ? ` · ${p.method}` : ""}</span>
                <span className="shrink-0 text-muted-foreground">{fmtDate(p.txn_date ?? p.date ?? p.created_at)}</span>
                <span className="shrink-0 font-semibold text-success">{money(num(p.amount))}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      <p className="text-center text-xs text-muted-foreground">এই বিবরণী FIROZA ENTERPRISE-এর হিসাব থেকে সরাসরি দেখানো হচ্ছে। কোনো অমিল থাকলে যোগাযোগ করুন।</p>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto min-h-screen w-full max-w-xl space-y-4 p-4">
      <div className="flex justify-center pt-2">
        <img src="/firoza-logo.svg" alt="FIROZA ENTERPRISE" className="h-16 w-16 rounded-md bg-card object-contain p-1" />
      </div>
      {children}
    </div>
  );
}
