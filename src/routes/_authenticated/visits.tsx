import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { MapPin } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useMe, useRetailers, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { formatDateTime } from "@/lib/imei";
import { PageTitle } from "@/components/Stat";
import { ProofCapture, type ProofValue } from "@/components/ProofCapture";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export const Route = createFileRoute("/_authenticated/visits")({
  head: () => pageHead("দোকান ভিজিট", "FIROZA ENTERPRISE SR shop visit check-ins with photo and signature proof."),
  component: Visits,
});

type Visit = {
  id: string; salesman_id: string; retailer_id: string; visited_at: string;
  lat: number | null; lng: number | null; note: string | null;
  photo_url: string | null; signature_url: string | null;
};
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const dhakaDay = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

function Visits() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: retailers = [] } = useRetailers();
  const { data: salesmen = [] } = useSalesmen();
  const [retailerId, setRetailerId] = useState("");
  const [note, setNote] = useState("");
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [proof, setProof] = useState<ProofValue>({ photoUrl: null, signatureUrl: null });
  const [proofKey, setProofKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<"today" | "all">("today");
  const [srFilter, setSrFilter] = useState("all");

  const visits = useQuery({
    queryKey: ["retailer-visits"],
    queryFn: async (): Promise<Visit[]> => {
      const { data, error } = await db.from("retailer_visits")
        .select("id,salesman_id,retailer_id,visited_at,lat,lng,note,photo_url,signature_url")
        .order("visited_at", { ascending: false }).limit(500);
      if (error) throw error;
      return (data ?? []).map((v: Visit) => ({ ...v, lat: v.lat == null ? null : Number(v.lat), lng: v.lng == null ? null : Number(v.lng) }));
    },
  });

  function locate() {
    if (!navigator.geolocation) { toast.error(t("visitLocationFailed")); return; }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => { setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }); setLocating(false); toast.success(t("locationReady")); },
      () => { setLocating(false); toast.error(t("visitLocationFailed")); },
      { enableHighAccuracy: true, timeout: 12_000, maximumAge: 60_000 },
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!me || busy) return;
    if (!retailerId) { toast.error(t("retailer")); return; }
    setBusy(true);
    const { error } = await db.from("retailer_visits").insert({
      salesman_id: me.id,
      retailer_id: retailerId,
      visited_at: new Date().toISOString(),
      lat: coords?.lat ?? null,
      lng: coords?.lng ?? null,
      note: note.trim() || null,
      photo_url: proof.photoUrl,
      signature_url: proof.signatureUrl,
    });
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("visitSaved"));
    setRetailerId(""); setNote(""); setCoords(null);
    setProof({ photoUrl: null, signatureUrl: null }); setProofKey((k) => k + 1);
    qc.invalidateQueries({ queryKey: ["retailer-visits"] });
  }

  const retailerName = (id: string) => retailers.find((r: any) => r.id === id)?.name ?? "—";
  const srName = (id: string) => salesmen.find((s: any) => s.id === id)?.full_name ?? (id === me?.id ? me?.profile?.full_name ?? "—" : "—");
  const visible = useMemo(() => (visits.data ?? []).filter((v) =>
    (scope === "all" || dhakaDay(v.visited_at) === todayDhaka()) &&
    (!me?.isAdmin || srFilter === "all" || v.salesman_id === srFilter),
  ), [visits.data, scope, srFilter, me?.isAdmin]);

  return (
    <div className="space-y-5">
      <PageTitle>{t("visits")}</PageTitle>
      {visits.isError && missing(visits.error) && <p role="alert" className="rounded-lg bg-warning/20 p-3 text-sm">{t("updatePending")}</p>}
      <form onSubmit={submit} className="space-y-4 rounded-xl border bg-card p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>{t("retailer")}</Label>
            <Select value={retailerId} onValueChange={setRetailerId}>
              <SelectTrigger><SelectValue placeholder={t("retailer")} /></SelectTrigger>
              <SelectContent>{retailers.map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{t("visitNote")}</Label>
            <Textarea rows={2} placeholder={t("visitNotePlaceholder")} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="secondary" disabled={locating} onClick={locate}>
            <MapPin className="mr-1 h-4 w-4" />{locating ? t("loading") : t("getLocation")}
          </Button>
          {coords && <span className="text-xs text-success">{t("locationReady")} · {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}</span>}
        </div>
        <ProofCapture key={proofKey} onChange={setProof} disabled={busy} />
        <Button disabled={busy || !retailerId}>{t("submitVisit")}</Button>
      </form>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-display font-bold">{scope === "today" ? t("todayVisits") : t("allVisits")} ({visible.length})</h2>
          <div className="ml-auto flex gap-2">
            <Select value={scope} onValueChange={(v) => setScope(v as "today" | "all")}>
              <SelectTrigger className="w-[150px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="today">{t("todayVisits")}</SelectItem>
                <SelectItem value="all">{t("allVisits")}</SelectItem>
              </SelectContent>
            </Select>
            {me?.isAdmin && (
              <Select value={srFilter} onValueChange={setSrFilter}>
                <SelectTrigger className="w-[170px]"><SelectValue placeholder={t("allSalesmen")} /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("allSalesmen")}</SelectItem>
                  {salesmen.map((s: any) => <SelectItem key={s.id} value={s.id}>{s.full_name}</SelectItem>)}
                </SelectContent>
              </Select>
            )}
          </div>
        </div>
        {visible.map((v) => (
          <article key={v.id} className="space-y-1 rounded-lg border bg-card p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <b>{retailerName(v.retailer_id)}</b>
              <span className="text-xs text-muted-foreground">{formatDateTime(v.visited_at)}{me?.isAdmin ? ` · ${srName(v.salesman_id)}` : ""}</span>
            </div>
            {v.note && <p className="text-muted-foreground">{v.note}</p>}
            <div className="flex flex-wrap gap-3 text-xs">
              {v.lat != null && v.lng != null && (
                <a className="text-primary underline" target="_blank" rel="noreferrer" href={`https://www.google.com/maps?q=${v.lat},${v.lng}`}>
                  <MapPin className="mr-0.5 inline h-3.5 w-3.5" />{v.lat.toFixed(5)}, {v.lng.toFixed(5)}
                </a>
              )}
              {v.photo_url && <a className="text-primary underline" target="_blank" rel="noreferrer" href={v.photo_url}>{t("viewPhoto")}</a>}
              {v.signature_url && <a className="text-primary underline" target="_blank" rel="noreferrer" href={v.signature_url}>{t("viewSignature")}</a>}
            </div>
          </article>
        ))}
        {!visits.isPending && visible.length === 0 && <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{t("noVisits")}</p>}
      </section>
    </div>
  );
}
