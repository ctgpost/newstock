import { pageHead } from "@/lib/page-head";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useMe, useSalesmen } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { PageTitle } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

export const Route = createFileRoute("/_authenticated/branches")({
  head: () => pageHead("শাখা", "FIROZA ENTERPRISE branches: branch list and SR assignment."),
  component: Branches,
});

type Branch = { id: string; name: string; address: string | null; phone: string | null; active: boolean };
const db = supabase as any;
const missing = (e: unknown) => /does not exist|schema cache|could not find|PGRST20|42P01|42883|branch_id/i.test((e as Error)?.message ?? "");
const NONE = "__none__";

function Branches() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: salesmen = [] } = useSalesmen();
  const [form, setForm] = useState({ name: "", address: "", phone: "" });
  const [editId, setEditId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const branches = useQuery({
    queryKey: ["branches"],
    queryFn: async (): Promise<Branch[]> => {
      const { data, error } = await db.from("branches").select("id,name,address,phone,active").order("name");
      if (error) throw error;
      return data ?? [];
    },
  });
  // Retailer count per branch (admin sees all; SR sees own retailers via RLS).
  const counts = useQuery({
    queryKey: ["branch-retailer-counts"],
    enabled: !branches.isError,
    queryFn: async (): Promise<Record<string, number>> => {
      const { data, error } = await db.from("retailers").select("branch_id").limit(5000);
      if (error) throw error;
      const out: Record<string, number> = {};
      for (const r of data ?? []) if (r.branch_id) out[r.branch_id] = (out[r.branch_id] ?? 0) + 1;
      return out;
    },
  });
  const srBranches = useQuery({
    queryKey: ["sr-branches"],
    enabled: !!me?.isAdmin && !branches.isError,
    queryFn: async (): Promise<Record<string, string | null>> => {
      const { data, error } = await db.from("profiles").select("id,branch_id").limit(500);
      if (error) throw error;
      return Object.fromEntries((data ?? []).map((p: any) => [p.id, p.branch_id ?? null]));
    },
  });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim() || busy) return;
    setBusy(true);
    const payload = { name: form.name.trim(), address: form.address.trim() || null, phone: form.phone.trim() || null };
    const { error } = editId
      ? await db.from("branches").update(payload).eq("id", editId)
      : await db.from("branches").insert(payload);
    setBusy(false);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    setForm({ name: "", address: "", phone: "" }); setEditId(null);
    qc.invalidateQueries({ queryKey: ["branches"] });
  }
  async function toggleActive(b: Branch, active: boolean) {
    const { error } = await db.from("branches").update({ active }).eq("id", b.id);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    qc.invalidateQueries({ queryKey: ["branches"] });
  }
  async function assignSr(salesmanId: string, branchId: string) {
    const { error } = await db.from("profiles").update({ branch_id: branchId === NONE ? null : branchId }).eq("id", salesmanId);
    if (error) { toast.error(missing(error) ? t("updatePending") : error.message); return; }
    toast.success(t("save"));
    qc.invalidateQueries({ queryKey: ["sr-branches"] });
  }

  if (branches.isError && missing(branches.error)) {
    return <div className="space-y-4"><PageTitle>{t("branches")}</PageTitle><p className="rounded-xl border bg-card p-4 text-sm">{t("updatePending")}</p></div>;
  }
  const list = branches.data ?? [];
  return (
    <div className="space-y-6">
      <PageTitle>{t("branches")}</PageTitle>
      {me?.isAdmin && (
        <form onSubmit={save} className="grid gap-3 rounded-xl border bg-card p-4 md:grid-cols-4">
          <div className="space-y-1"><Label htmlFor="br-name">{t("branchName")}</Label>
            <Input id="br-name" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="br-address">{t("address")}</Label>
            <Input id="br-address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor="br-phone">{t("phone")}</Label>
            <Input id="br-phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
          <div className="flex items-end gap-2">
            <Button disabled={busy}>{editId ? t("save") : t("addBranch")}</Button>
            {editId && <Button type="button" variant="secondary" onClick={() => { setEditId(null); setForm({ name: "", address: "", phone: "" }); }}>{t("cancel")}</Button>}
          </div>
        </form>
      )}
      <div className="space-y-3">
        {list.map((b) => (
          <div key={b.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
            <div className="min-w-0 flex-1">
              <div className="font-display font-bold">{b.name} {!b.active && <span className="text-xs font-normal text-destructive">({t("inactive")})</span>}</div>
              <div className="truncate text-xs text-muted-foreground">{[b.address, b.phone].filter(Boolean).join(" · ")}</div>
            </div>
            <span className="text-sm">{t("retailerCount")}: {counts.data?.[b.id] ?? 0}</span>
            {me?.isAdmin && (
              <>
                <label className="flex items-center gap-2 text-sm">{t("active")}
                  <Switch checked={b.active} onCheckedChange={(v) => toggleActive(b, v)} aria-label={t("active")} /></label>
                <Button size="sm" variant="secondary" onClick={() => { setEditId(b.id); setForm({ name: b.name, address: b.address ?? "", phone: b.phone ?? "" }); }}>{t("edit")}</Button>
              </>
            )}
          </div>
        ))}
        {!branches.isPending && list.length === 0 && <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">{t("noBranch")}</p>}
      </div>
      {me?.isAdmin && list.length > 0 && (
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-display font-bold">{t("assignSr")}</h2>
          {salesmen.map((s: any) => (
            <div key={s.id} className="flex flex-wrap items-center gap-3">
              <span className="min-w-40 flex-1 text-sm font-semibold">{s.full_name}</span>
              <Select value={srBranches.data?.[s.id] ?? NONE} onValueChange={(v) => assignSr(s.id, v)}>
                <SelectTrigger className="w-56"><SelectValue placeholder={t("noBranch")} /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{t("noBranch")}</SelectItem>
                  {list.filter((b) => b.active || b.id === srBranches.data?.[s.id]).map((b) => <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
