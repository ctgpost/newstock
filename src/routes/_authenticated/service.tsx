import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useRetailers } from "@/lib/me";
import { useT, type Key } from "@/lib/i18n";
import { money } from "@/lib/imei";
import { normalizeBdPhone } from "@/components/PrintDocs";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/service")({
  head: () => pageHead("সার্ভিস / মেরামত", "FIROZA ENTERPRISE service and repair job tracking."),
  component: Service,
});

const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const STATUSES = ["received", "diagnosing", "repairing", "ready", "delivered", "cancelled"] as const;
const STATUS_KEY: Record<(typeof STATUSES)[number], Key> = { received: "serviceReceived", diagnosing: "serviceDiagnosing", repairing: "serviceRepairing", ready: "serviceReady", delivered: "serviceDelivered", cancelled: "serviceCancelled" };
type Job = { id: string; imei: string | null; retailer_id: string | null; customer_name: string | null; customer_phone: string | null; device: string | null; problem: string | null; status: string; estimated_cost: number | null; actual_cost: number | null; notes: string | null; created_at: string };

function Service() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: retailers = [] } = useRetailers();
  const [filter, setFilter] = useState("all");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ imei: "", retailer_id: "", customer_name: "", customer_phone: "", device: "", problem: "", estimated_cost: "", notes: "" });
  const [costDraft, setCostDraft] = useState<Record<string, string>>({});

  const jobs = useQuery({
    queryKey: ["service-jobs"],
    queryFn: async (): Promise<Job[]> => {
      const { data, error } = await db.from("service_jobs").select("id,imei,retailer_id,customer_name,customer_phone,device,problem,status,estimated_cost,actual_cost,notes,created_at").order("created_at", { ascending: false }).limit(500);
      if (error) throw error;
      return (data ?? []).map((j: any) => ({ ...j, estimated_cost: j.estimated_cost === null ? null : Number(j.estimated_cost), actual_cost: j.actual_cost === null ? null : Number(j.actual_cost) }));
    },
  });
  const retailerName = (id: string | null) => id ? retailers.find((r: any) => r.id === id)?.name ?? "—" : null;

  async function create() {
    if (!form.problem.trim() && !form.device.trim()) { toast.error(t("problem")); return; }
    const estimated = form.estimated_cost.trim() === "" ? null : Number(form.estimated_cost);
    if (estimated !== null && (!Number.isFinite(estimated) || estimated < 0)) { toast.error(t("estimatedCost")); return; }
    setBusy(true);
    const { error } = await db.from("service_jobs").insert({
      imei: form.imei.trim() || null, retailer_id: form.retailer_id || null,
      customer_name: form.customer_name.trim() || null, customer_phone: form.customer_phone.trim() || null,
      device: form.device.trim() || null, problem: form.problem.trim() || null,
      estimated_cost: estimated, notes: form.notes.trim() || null,
    });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    setForm({ imei: "", retailer_id: "", customer_name: "", customer_phone: "", device: "", problem: "", estimated_cost: "", notes: "" });
    qc.invalidateQueries({ queryKey: ["service-jobs"] });
  }
  async function update(job: Job, patch: Record<string, unknown>) {
    setBusy(true);
    const { error } = await db.from("service_jobs").update(patch).eq("id", job.id);
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("done"));
    qc.invalidateQueries({ queryKey: ["service-jobs"] });
  }
  const waReady = (job: Job) => {
    const phone = job.customer_phone ? normalizeBdPhone(job.customer_phone) : null;
    if (!phone) return null;
    const cost = job.actual_cost !== null ? ` খরচ ${money(job.actual_cost)}।` : "";
    const text = `আসসালামু আলাইকুম ${job.customer_name ?? ""}, FIROZA ENTERPRISE থেকে জানানো হচ্ছে — আপনার ${job.device ?? "ডিভাইস"} সার্ভিস হয়ে প্রস্তুত।${cost} অনুগ্রহ করে এসে নিয়ে যান। ধন্যবাদ।`;
    return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  };
  const visible = (jobs.data ?? []).filter((j) => filter === "all" || j.status === filter);

  return (
    <div className="space-y-5">
      <PageTitle>{t("service")}</PageTitle>
      {missing(jobs.error) && <p className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">{t("updatePending")}</p>}
      <section className="space-y-3">
        <h2 className="font-display text-lg font-bold">{t("newServiceJob")}</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1"><Label htmlFor="svc-imei">IMEI</Label><Input id="svc-imei" inputMode="numeric" value={form.imei} onChange={(e) => setForm({ ...form, imei: e.target.value })} /></div>
          <div className="space-y-1"><Label>{t("retailers")}</Label>
            <Select value={form.retailer_id || "none"} onValueChange={(v) => setForm({ ...form, retailer_id: v === "none" ? "" : v })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="none">—</SelectItem>{retailers.map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent>
            </Select></div>
          <div className="space-y-1"><Label htmlFor="svc-customer">{t("customerName")}</Label><Input id="svc-customer" value={form.customer_name} onChange={(e) => setForm({ ...form, customer_name: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="svc-phone">{t("customerPhone")}</Label><Input id="svc-phone" inputMode="tel" value={form.customer_phone} onChange={(e) => setForm({ ...form, customer_phone: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="svc-device">{t("device")}</Label><Input id="svc-device" value={form.device} onChange={(e) => setForm({ ...form, device: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="svc-problem">{t("problem")}</Label><Input id="svc-problem" value={form.problem} onChange={(e) => setForm({ ...form, problem: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="svc-estimated">{t("estimatedCost")}</Label><Input id="svc-estimated" inputMode="decimal" value={form.estimated_cost} onChange={(e) => setForm({ ...form, estimated_cost: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="svc-notes">{t("notes")}</Label><Input id="svc-notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></div>
        </div>
        <Button disabled={busy} onClick={create}>{t("newServiceJob")}</Button>
      </section>

      <section className="space-y-3 border-t pt-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-display text-lg font-bold">{t("serviceJobs")}</h2>
          <Select value={filter} onValueChange={setFilter}>
            <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">{t("allStatuses")}</SelectItem>{STATUSES.map((s) => <SelectItem key={s} value={s}>{t(STATUS_KEY[s])}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        {jobs.isLoading && <p>{t("loading")}</p>}
        {jobs.data && visible.length === 0 && !missing(jobs.error) && <p className="text-muted-foreground">{t("noServiceJobs")}</p>}
        <div className="grid gap-2 sm:grid-cols-2">
          {visible.map((job) => { const link = job.status === "ready" ? waReady(job) : null; return (
            <article key={job.id} className={`space-y-2 rounded-lg border p-3 text-sm ${job.status === "ready" ? "border-success/50 bg-success/5" : ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <b>{job.device ?? "—"}{job.imei ? ` · ${job.imei}` : ""}</b>
                <span className={`rounded-full px-2 py-1 text-xs font-semibold ${job.status === "ready" ? "bg-success/15 text-success" : job.status === "cancelled" ? "bg-destructive/15 text-destructive" : "bg-muted"}`}>{t(STATUS_KEY[job.status as (typeof STATUSES)[number]] ?? "pending")}</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {[job.customer_name, job.customer_phone, retailerName(job.retailer_id), job.problem].filter(Boolean).join(" · ")}
                {job.estimated_cost !== null ? ` · ${t("estimatedCost")} ${money(job.estimated_cost)}` : ""}
                {job.actual_cost !== null ? ` · ${t("actualCost")} ${money(job.actual_cost)}` : ""}
                {job.notes ? ` · ${job.notes}` : ""}
              </p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1"><Label>{t("claimStatus")}</Label>
                  <Select value={job.status} onValueChange={(v) => update(job, { status: v })}>
                    <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                    <SelectContent>{STATUSES.map((s) => <SelectItem key={s} value={s}>{t(STATUS_KEY[s])}</SelectItem>)}</SelectContent>
                  </Select></div>
                <div className="space-y-1"><Label htmlFor={`svc-actual-${job.id}`}>{t("actualCost")}</Label>
                  <Input id={`svc-actual-${job.id}`} className="w-32" inputMode="decimal" value={costDraft[job.id] ?? (job.actual_cost === null ? "" : String(job.actual_cost))} onChange={(e) => setCostDraft({ ...costDraft, [job.id]: e.target.value })} /></div>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => { const v = (costDraft[job.id] ?? "").trim(); const n = v === "" ? null : Number(v); if (n !== null && (!Number.isFinite(n) || n < 0)) { toast.error(t("actualCost")); return; } void update(job, { actual_cost: n }); }}>{t("save")}</Button>
                {link && <Button asChild size="sm"><a href={link} target="_blank" rel="noreferrer">{t("notifyReady")}</a></Button>}
              </div>
            </article>); })}
        </div>
      </section>
    </div>
  );
}
