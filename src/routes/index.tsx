import { pageHead } from "@/lib/page-head";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";

export const Route = createFileRoute("/")({
  ssr: false,
  head: () => pageHead("হোম", "FIROZA ENTERPRISE — KONABARI, GAZIPUR. Product distribution, stock and salesman accounts. MOBILE- 01817122232."),
  beforeLoad: async () => {
    if (!import.meta.env["VITE_SUPABASE_URL"] || !import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"]) return;
    const { data } = await supabase.auth.getSession();
    throw redirect({ to: data.session ? "/dashboard" : "/auth" });
  },
  component: () => (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold text-foreground">সেটআপ সম্পূর্ণ হয়নি</h1>
        <p className="mt-2 text-sm text-muted-foreground">Supabase সংযোগের তথ্য (VITE_SUPABASE_URL / VITE_SUPABASE_PUBLISHABLE_KEY) পাওয়া যায়নি। Lovable Cloud-এ Supabase connect করে আবার deploy করুন।</p>
      </div>
    </div>
  ),
});
