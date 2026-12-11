import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { rpc } from "@/lib/rpc";
import { useMe, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export const Route = createFileRoute("/_authenticated/attendance")({
  head: () => pageHead("হাজিরা", "FIROZA ENTERPRISE SR attendance check-in and check-out."),
  component: Attendance,
});

type Row = { id: string; salesman_id?: string; user_id?: string; profile_id?: string; work_date?: string; date?: string; check_in_at?: string | null; checked_in_at?: string | null; check_out_at?: string | null; checked_out_at?: string | null; [k: string]: any };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883/i.test((e as Error)?.message ?? "");
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const rowDate = (r: Row) => String(r.work_date ?? r.date ?? r.check_in_at ?? r.checked_in_at ?? "").slice(0, 10);
const rowUser = (r: Row) => r.salesman_id ?? r.user_id ?? r.profile_id ?? "";
const fmtTime = (iso?: string | null) => iso ? new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Dhaka", hour: "2-digit", minute: "2-digit" }) : "—";

function getLocation(): Promise<{ lat: number | null; lng: number | null }> {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) { resolve({ lat: null, lng: null }); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      () => resolve({ lat: null, lng: null }),
      { timeout: 8000, maximumAge: 60000 },
    );
  });
}

function Attendance() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: salesmen = [] } = useSalesmen();
  const [date, setDate] = useState(todayDhaka());
  const [busy, setBusy] = useState(false);

  const rows = useQuery({
    queryKey: ["attendance", me?.isAdmin ? date : "mine"],
    queryFn: async (): Promise<Row[]> => {
      let q = db.from("attendance").select("*").order("created_at", { ascending: false }).limit(500);
      if (me?.isAdmin) {
        // Filter client-side on the row's Dhaka date: column name varies by spec.
        const { data, error } = await q;
        if (error) throw error;
        return (data ?? []).filter((r: Row) => rowDate(r) === date);
      }
      const { data, error } = await q;
      if (error) throw error;
      return data ?? [];
    },
  });
  const today = (rows.data ?? []).find((r) => rowDate(r) === todayDhaka() && (!me?.isAdmin || rowUser(r) === me.id))
    ?? (me?.isAdmin ? undefined : (rows.data ?? []).find((r) => rowDate(r) === todayDhaka()));
  const checkedIn = !!(today?.check_in_at ?? today?.checked_in_at);
  const checkedOut = !!(today?.check_out_at ?? today?.checked_out_at);
  const nameOf = (id: string) => (salesmen as any[]).find((s) => s.id === id)?.full_name ?? (id === me?.id ? me?.profile?.full_name ?? "" : id.slice(0, 8));

  async function act(kind: "in" | "out") {
    if (busy) return;
    setBusy(true);
    const { lat, lng } = await getLocation();
    if (lat == null) toast.info(t("locationDenied"));
    const { error } = kind === "in"
      ? await rpc("attendance_check_in", { _lat: lat, _lng: lng })
      : await rpc("attendance_check_out", {});
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("done"));
    qc.invalidateQueries({ queryKey: ["attendance"] });
  }

  if (rows.isError && missing(rows.error)) {
    return <div className="space-y-4"><PageTitle>{t("attendance")}</PageTitle><p className="rounded-xl border bg-card p-4 text-sm">{t("updatePending")}</p></div>;
  }
  return (
    <div className="space-y-6">
      <PageTitle>{t("attendance")}</PageTitle>
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <p className="text-sm">
          {checkedIn
            ? <>{t("checkedInAt")}: <b>{fmtTime(today?.check_in_at ?? today?.checked_in_at)}</b>{checkedOut && <> · {t("checkedOutAt")}: <b>{fmtTime(today?.check_out_at ?? today?.checked_out_at)}</b></>}</>
            : t("notCheckedIn")}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || checkedIn} onClick={() => act("in")}>{t("checkIn")}</Button>
          <Button variant="secondary" disabled={busy || !checkedIn || checkedOut} onClick={() => act("out")}>{t("checkOut")}</Button>
        </div>
      </section>
      {me?.isAdmin ? (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <h2 className="flex-1 font-display font-bold">{t("allSrAttendance")}</h2>
            <div className="space-y-1"><Label htmlFor="att-date">{t("date")}</Label>
              <Input id="att-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
          </div>
          {(rows.data ?? []).map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3 text-sm">
              <span className="min-w-40 flex-1 font-semibold">{nameOf(rowUser(r))}</span>
              <span>{t("checkedInAt")}: {fmtTime(r.check_in_at ?? r.checked_in_at)}</span>
              <span>{t("checkedOutAt")}: {fmtTime(r.check_out_at ?? r.checked_out_at)}</span>
            </div>
          ))}
          {!rows.isPending && (rows.data ?? []).length === 0 && <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{date} — 0</p>}
        </section>
      ) : (
        <section className="space-y-3">
          <h2 className="font-display font-bold">{t("myHistory")}</h2>
          {(rows.data ?? []).slice(0, 60).map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3 text-sm">
              <span className="min-w-28 flex-1 font-semibold">{rowDate(r)}</span>
              <span>{t("checkedInAt")}: {fmtTime(r.check_in_at ?? r.checked_in_at)}</span>
              <span>{t("checkedOutAt")}: {fmtTime(r.check_out_at ?? r.checked_out_at)}</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
