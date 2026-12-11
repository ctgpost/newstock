import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export const createSalesman = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i) =>
    z.object({ email: z.string().email(), password: z.string().min(10), full_name: z.string().min(1), phone: z.string().optional() }).parse(i),
  )
  .handler(async ({ data, context }) => {
    const { data: isAdmin } = await context.supabase.rpc("has_role", { _user_id: context.userId, _role: "admin" });
    if (!isAdmin) throw new Error("Admin only");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: created, error } = await supabaseAdmin.auth.admin.createUser({
      email: data.email,
      password: data.password,
      email_confirm: true,
      user_metadata: { full_name: data.full_name, phone: data.phone },
    });
    if (error) throw new Error(error.message);
    // Since 0027 every new auth user starts inactive with no role (public
    // self-signup must not grant access). The owner creating a salesman here
    // is the activation decision, so grant the salesman role through the
    // same audited manage_user_access RPC the User Access page uses, under
    // the owner's own session. If that fails, remove the half-created login
    // instead of leaving an account nobody can see on the Salesmen page.
    const newUserId = created.user?.id;
    if (!newUserId) throw new Error("Salesman account was not created");
    const { error: accessError } = await context.supabase.rpc("manage_user_access", {
      _user: newUserId,
      _role: "salesman",
      _active: true,
      _permissions: { sales: true, returns: true, retailer_manage: true, collect_payment: true },
      _reason: "Salesman account created by owner",
      _confirmed: true,
    });
    if (accessError) {
      await supabaseAdmin.auth.admin.deleteUser(newUserId).catch(() => undefined);
      throw new Error(`Salesman access could not be granted: ${accessError.message}`);
    }
    return { ok: true };
  });
