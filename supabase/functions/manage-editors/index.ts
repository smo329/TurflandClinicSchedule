// Turfland Clinic Schedule — manage-editors Edge Function
//
// Admin-only editor account management. The browser never sees the
// service-role key; it sends the signed-in admin's JWT and this function
// does the privileged work.
//
// POST JSON: { action, username?, password?, display_name?, role? }
//   action: "list" | "create" | "reset-password" | "deactivate"
//         | "reactivate" | "set-role"
// Usernames map to synthetic auth emails: <username>@turfland.local
// (same pattern as ACC Schedule Manager).
//
// Required env (provided automatically by Supabase Edge Functions):
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
// Deploy: supabase functions deploy manage-editors
// (JWT verification can stay ON; we additionally verify the caller is
// an active admin in public.profiles before doing anything.)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const USERNAME_RE = /^[a-z0-9._-]{2,40}$/;
const EMAIL_DOMAIN = "turfland.local";
// ~100 years: effectively permanent until reactivated with "none".
const BAN_DURATION = "876000h";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function fail(message: string, status: number): Response {
  return json({ error: message }, status);
}

interface RequestBody {
  action?: string;
  username?: string;
  password?: string;
  display_name?: string;
  role?: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return fail("Method not allowed; use POST.", 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return fail("Server is missing Supabase configuration.", 500);
  }

  // ---- authenticate caller: Bearer JWT -> user, then admin profile check
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return fail("Missing Authorization bearer token.", 401);
  }

  const anonClient = createClient(supabaseUrl, anonKey);
  const { data: userData, error: userError } =
    await anonClient.auth.getUser(token);
  if (userError || !userData?.user) {
    return fail("Invalid or expired session. Sign in again.", 401);
  }
  const callerId = userData.user.id;

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: callerProfile, error: callerError } = await admin
    .from("profiles")
    .select("id, username, role, active")
    .eq("id", callerId)
    .maybeSingle();
  if (callerError) {
    return fail(`Could not verify admin access: ${callerError.message}`, 500);
  }
  if (!callerProfile || callerProfile.role !== "admin" || !callerProfile.active) {
    return fail("Only an active admin can manage editor accounts.", 403);
  }

  // ---- parse + validate body
  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return fail("Request body must be JSON.", 400);
  }
  const action = (body.action ?? "").trim();
  const username = (body.username ?? "").trim().toLowerCase();
  const password = body.password ?? "";
  const displayName = (body.display_name ?? "").trim();
  const role = (body.role ?? "").trim().toLowerCase();

  const needsUsername = action !== "list";
  if (needsUsername && !USERNAME_RE.test(username)) {
    return fail(
      "Username must be 2-40 characters: lowercase letters, numbers, dot, underscore, or hyphen.",
      400,
    );
  }
  if ((action === "create" || action === "reset-password") && password.length < 8) {
    return fail("Password must be at least 8 characters.", 400);
  }
  if ((action === "create" || action === "set-role") && role &&
      role !== "admin" && role !== "editor") {
    return fail('Role must be "admin" or "editor".', 400);
  }

  async function findProfile(name: string) {
    const { data, error } = await admin
      .from("profiles")
      .select("id, username, display_name, role, active, created_at")
      .eq("username", name)
      .maybeSingle();
    return { profile: data, error };
  }

  try {
    switch (action) {
      case "list": {
        const { data, error } = await admin
          .from("profiles")
          .select("id, username, display_name, role, active, created_at")
          .order("created_at", { ascending: true });
        if (error) return fail(`Could not list editors: ${error.message}`, 500);
        return json({ ok: true, editors: data ?? [] });
      }

      case "create": {
        const { profile: existing, error: findError } = await findProfile(username);
        if (findError) {
          return fail(`Could not check username: ${findError.message}`, 500);
        }
        if (existing) {
          return fail(`Username "${username}" is already taken.`, 409);
        }

        const { data: created, error: createError } =
          await admin.auth.admin.createUser({
            email: `${username}@${EMAIL_DOMAIN}`,
            password,
            email_confirm: true,
            user_metadata: { username, display_name: displayName || username },
          });
        if (createError || !created?.user) {
          return fail(
            `Could not create account: ${createError?.message ?? "unknown error"}`,
            400,
          );
        }

        const newRole = role === "admin" ? "admin" : "editor";
        const { data: profile, error: profileError } = await admin
          .from("profiles")
          .insert({
            id: created.user.id,
            username,
            display_name: displayName || username,
            role: newRole,
            active: true,
          })
          .select("id, username, display_name, role, active, created_at")
          .single();
        if (profileError) {
          // Roll back the auth user so the username is not stranded.
          await admin.auth.admin.deleteUser(created.user.id);
          return fail(
            `Could not create profile (account rolled back): ${profileError.message}`,
            500,
          );
        }
        return json({ ok: true, editor: profile }, 201);
      }

      case "reset-password": {
        const { profile, error } = await findProfile(username);
        if (error) return fail(`Could not look up user: ${error.message}`, 500);
        if (!profile) return fail(`No editor account named "${username}".`, 404);

        const { error: updateError } = await admin.auth.admin.updateUserById(
          profile.id,
          { password },
        );
        if (updateError) {
          return fail(`Could not reset password: ${updateError.message}`, 500);
        }
        return json({ ok: true, username });
      }

      case "deactivate":
      case "reactivate": {
        const { profile, error } = await findProfile(username);
        if (error) return fail(`Could not look up user: ${error.message}`, 500);
        if (!profile) return fail(`No editor account named "${username}".`, 404);

        const activating = action === "reactivate";
        if (!activating && profile.id === callerId) {
          return fail("You cannot deactivate your own admin account.", 400);
        }

        const { data: updated, error: updateError } = await admin
          .from("profiles")
          .update({ active: activating })
          .eq("id", profile.id)
          .select("id, username, display_name, role, active, created_at")
          .single();
        if (updateError) {
          return fail(`Could not update profile: ${updateError.message}`, 500);
        }

        // Also ban/unban the auth user so a deactivated editor cannot
        // sign in at all (RLS already blocks writes via active=false).
        const { error: banError } = await admin.auth.admin.updateUserById(
          profile.id,
          { ban_duration: activating ? "none" : BAN_DURATION },
        );
        if (banError) {
          return fail(
            `Profile ${activating ? "reactivated" : "deactivated"}, but ` +
              `${activating ? "unbanning" : "banning"} the sign-in failed: ` +
              banError.message,
            500,
          );
        }
        return json({ ok: true, editor: updated });
      }

      case "set-role": {
        if (role !== "admin" && role !== "editor") {
          return fail('Role must be "admin" or "editor".', 400);
        }
        const { profile, error } = await findProfile(username);
        if (error) return fail(`Could not look up user: ${error.message}`, 500);
        if (!profile) return fail(`No editor account named "${username}".`, 404);
        if (profile.id === callerId && role !== "admin") {
          return fail("You cannot remove your own admin role.", 400);
        }

        const { data: updated, error: updateError } = await admin
          .from("profiles")
          .update({ role })
          .eq("id", profile.id)
          .select("id, username, display_name, role, active, created_at")
          .single();
        if (updateError) {
          return fail(`Could not update role: ${updateError.message}`, 500);
        }
        return json({ ok: true, editor: updated });
      }

      default:
        return fail(
          'Unknown action. Use "list", "create", "reset-password", ' +
            '"deactivate", "reactivate", or "set-role".',
          400,
        );
    }
  } catch (err) {
    return fail(
      `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }
});
