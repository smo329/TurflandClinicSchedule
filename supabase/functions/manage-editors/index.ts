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

import { createClient } from "jsr:@supabase/supabase-js@2";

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
  new_username?: string;
  backup_email?: string;
  identifier?: string;
  name?: string;
  email?: string;
  note?: string;
  answer?: string;
  question?: string;
  request_id?: string;
  confirm_password?: string;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Quiet abuse protection for the public (no-login) actions: at most `limit`
// calls per 15 minutes per identifier, and at most `ipLimit` per IP. The IP
// cap is deliberately higher: clinic staff share one outward connection, so
// a per-IP cap equal to the per-person cap would block the 6th innocent
// account request in a rollout burst. Keys are hashed, so no IPs or
// usernames are stored in plain text.
async function rateLimited(
  admin: ReturnType<typeof createClient>, req: Request,
  action: string, identifier: string, limit: number, ipLimit: number = limit,
): Promise<boolean> {
  const ip = (req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-real-ip") ??
    (req.headers.get("x-forwarded-for") ?? "").split(",")[0]).trim() || "unknown";
  const now = Date.now();
  const checks: Array<[string, number]> = [
    [`${action}:ip:${ip}`, ipLimit],
    [`${action}:id:${identifier.toLowerCase()}`, limit],
  ];
  for (const [raw, cap] of checks) {
    const key = await sha256Hex(raw);
    const { data } = await admin.from("rate_limits").select("window_start,count")
      .eq("key", key).maybeSingle();
    if (!data || now - new Date(data.window_start).getTime() > 15 * 60 * 1000) {
      await admin.from("rate_limits").upsert(
        { key, window_start: new Date(now).toISOString(), count: 1 }, { onConflict: "key" });
    } else if (data.count >= cap) {
      return true;
    } else {
      await admin.from("rate_limits").update({ count: data.count + 1 }).eq("key", key);
    }
  }
  return false;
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

  // ---- public: resolve a backup email to the account's sign-in email
  let earlyBody: RequestBody | null = null;
  try { earlyBody = await req.clone().json(); } catch { /* handled below */ }
  if (earlyBody?.action === "resolve-login") {
    const identifier = (earlyBody.identifier ?? "").trim().toLowerCase();
    const admin0 = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    if (await rateLimited(admin0, req, "resolve-login", identifier, 30)) {
      return fail("Too many tries. Wait a few minutes and try again.", 429);
    }
    if (identifier.includes("@")) {
      const { data } = await admin0.from("profiles")
        .select("username").ilike("backup_email", identifier).maybeSingle();
      if (data?.username) {
        return json({ ok: true, email: `${data.username}@${EMAIL_DOMAIN}` });
      }
    }
    // Do not reveal whether the email exists; client falls back to it as-is.
    return json({ ok: true, email: identifier });
  }

  const pub = earlyBody;
  if (pub && ["request-account","get-question","reset-with-answer"].includes(pub.action ?? "")) {
    const adminP = createClient(supabaseUrl, serviceRoleKey, { auth:{autoRefreshToken:false,persistSession:false} });
    const pubLimit = pub.action === "get-question" ? 10 : 5;
    // Shared-connection caps: room for a clinic-wide rollout burst, still a
    // hard stop on bulk abuse from one connection.
    const pubIpLimit = pub.action === "reset-with-answer" ? 30 : 60;
    const pubId = (pub.username ?? pub.email ?? pub.name ?? "").trim();
    if (await rateLimited(adminP, req, pub.action ?? "", pubId, pubLimit, pubIpLimit)) {
      return fail("Too many tries. Wait a few minutes and try again.", 429);
    }
    async function hashAns(a:string){ const buf=await crypto.subtle.digest("SHA-256", new TextEncoder().encode(a.trim().toLowerCase())); return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,"0")).join(""); }
    if (pub.action==="request-account") {
      if (!(pub.name??"").trim()) return fail("Name required.",400);
      const {error}=await adminP.from("account_requests").insert({name:pub.name!.trim(),email:(pub.email??"").trim(),note:(pub.note??"").trim()});
      if(error) return fail(error.message,500);
      return json({ok:true});
    }
    const uname=(pub.username??"").trim().toLowerCase();
    let {data:prof}=await adminP.from("profiles").select("id,security_question,security_answer_hash,security_answer,active").eq("username",uname).maybeSingle();
    if(!prof && uname.includes("@")){
      const r=await adminP.from("profiles").select("id,security_question,security_answer_hash,security_answer,active").ilike("backup_email",uname).maybeSingle();
      prof=r.data;
    }
    if(pub.action==="get-question"){
      if(!prof) return json({ok:true,found:false,question:null});
      if(!prof.security_question) return json({ok:true,found:true,question:null});
      return json({ok:true,found:true,question:prof.security_question});
    }
    if(!prof||!prof.active) return fail("Account not found.",404);
    if(!prof.security_answer_hash) return fail("No security question set. Contact Skyler.",400);
    if(prof.security_answer ? (pub.answer??"").trim().toLowerCase()!==prof.security_answer.trim().toLowerCase() : await hashAns(pub.answer??"")!==prof.security_answer_hash) return fail("Answer does not match.",403);
    if((pub.password??"").length<8) return fail("Password must be at least 8 characters.",400);
    if(pub.confirm_password!==undefined && pub.confirm_password!==pub.password) return fail("Passwords do not match.",400);
    const {error:ue}=await adminP.auth.admin.updateUserById(prof.id,{password:pub.password});
    if(ue) return fail(ue.message,500);
    return json({ok:true});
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
  if (!callerProfile || !callerProfile.active) {
    return fail("Only an active account can do that.", 403);
  }
  const callerIsAdmin = callerProfile.role === "admin";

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

  const selfActions = ["change-username", "set-backup-email", "set-security", "list-requests", "dismiss-request"];
  if (!callerIsAdmin && !selfActions.includes(action)) {
    return fail("Only an active admin can manage editor accounts.", 403);
  }
  const needsUsername = action !== "list" && !selfActions.includes(action);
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
      role !== "admin" && role !== "editor" && role !== "viewer" && role !== "residency_coordinator") {
    return fail('Role must be viewer, Residency Coordinator, editor, or admin.', 400);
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
      case "set-security": {
        async function hashAns2(a:string){ const buf=await crypto.subtle.digest("SHA-256", new TextEncoder().encode(a.trim().toLowerCase())); return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,"0")).join(""); }
        const {error}=await admin.from("profiles").update({security_question:(body.question??"").trim(),security_answer:(body.answer??"").trim(),security_answer_hash:await hashAns2(body.answer??"")}).eq("id",callerId);
        if(error) return fail(error.message,500);
        return json({ok:true});
      }
      case "list-requests": {
        if(!callerIsAdmin) return fail("Admin only.",403);
        const {data,error}=await admin.from("account_requests").select("*").eq("status","pending").order("created_at");
        if(error) return fail(error.message,500);
        return json({ok:true,requests:data??[]});
      }
      case "dismiss-request": {
        if(!callerIsAdmin) return fail("Admin only.",403);
        const {error}=await admin.from("account_requests").update({status:"done"}).eq("id",body.request_id??"");
        if(error) return fail(error.message,500);
        return json({ok:true});
      }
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

        const newRole = role === "admin" || role === "editor" || role === "residency_coordinator" ? role : "viewer";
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
        if (!activating && profile.role === "admin") {
          const { count } = await admin.from("profiles").select("id", { count: "exact", head: true }).eq("role", "admin").eq("active", true);
          if ((count ?? 0) <= 1) return fail("At least one active admin is required.", 400);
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
        if (role !== "admin" && role !== "editor" && role !== "viewer" && role !== "residency_coordinator") {
          return fail('Role must be viewer, Residency Coordinator, editor, or admin.', 400);
        }
        const { profile, error } = await findProfile(username);
        if (error) return fail(`Could not look up user: ${error.message}`, 500);
        if (!profile) return fail(`No editor account named "${username}".`, 404);
        if (profile.id === callerId && role !== "admin") {
          return fail("You cannot remove your own admin role.", 400);
        }
        if (profile.role === "admin" && role !== "admin") {
          const { count } = await admin.from("profiles").select("id", { count: "exact", head: true }).eq("role", "admin").eq("active", true);
          if ((count ?? 0) <= 1) return fail("At least one active admin is required.", 400);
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

      case "change-username": {
        const newUsername = (body.new_username ?? "").trim().toLowerCase();
        if (!USERNAME_RE.test(newUsername)) {
          return fail("Username must be 2-40 characters: lowercase letters, numbers, dot, underscore, or hyphen.", 400);
        }
        const { profile: taken } = await findProfile(newUsername);
        if (taken && taken.id !== callerId) {
          return fail(`Username "${newUsername}" is already taken.`, 409);
        }
        const { error: authError } = await admin.auth.admin.updateUserById(callerId, {
          email: `${newUsername}@${EMAIL_DOMAIN}`, email_confirm: true,
        });
        if (authError) return fail(`Could not change username: ${authError.message}`, 400);
        const { error: profError } = await admin.from("profiles")
          .update({ username: newUsername }).eq("id", callerId);
        if (profError) return fail(`Sign-in updated but profile failed: ${profError.message}`, 500);
        return json({ ok: true, username: newUsername });
      }

      case "set-backup-email": {
        const backup = (body.backup_email ?? "").trim().toLowerCase();
        if (backup && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(backup)) {
          return fail("That does not look like an email address.", 400);
        }
        const { error } = await admin.from("profiles")
          .update({ backup_email: backup || null }).eq("id", callerId);
        if (error) {
          return fail(error.message.includes("duplicate")
            ? "That email is already a backup for another account."
            : `Could not save backup email: ${error.message}`, 400);
        }
        return json({ ok: true, backup_email: backup || null });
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
