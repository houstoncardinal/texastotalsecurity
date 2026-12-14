// PIN-protected admin API.
//   GET  ?action=status                     -> { setupRequired, managedByEnv }
//   POST ?action=setup   { setupKey, pin }  -> { token }   (first-time setup, or reset a forgotten PIN)
//   POST ?action=login   { pin }            -> { token }
//   GET  ?action=leads                      -> { leads }
//   POST ?action=create  { fields }         -> { lead }
//   POST ?action=update  { id, patch }      -> { lead }
//   POST ?action=delete  { id }             -> { ok }
//   GET  ?action=analytics&days=1|7|30|90   -> TrafficSummary (built-in analytics)
//   GET  ?action=live                       -> LiveData (who is on the site now)
//
// Where the PIN comes from:
//   1. Netlify env var ADMIN_PIN, if set (overrides everything), otherwise
//   2. the PIN chosen on /admin with the setup key, stored hashed in Blobs.
// The PIN itself is never in this repo (it's public).
import {
  allowedOrigin, applyPatch, AUTH_CONFIG_KEY, checkPin, clearFailedLogins, createAuthConfig,
  isValidPin, isValidSetupKey, json, leadKey, listLeads, lockRemaining, normalizeSubmission,
  recordFailedLogin, safeEqual, signToken, verifyToken,
  type AuthConfig, type Lead, type LeadPatch,
} from "../lib/crm.mts";
import { crmStore } from "../lib/store.mts";
import { live, summarize } from "../lib/traffic.mts";

declare const process: { env: Record<string, string | undefined> };

export default async (req: Request, context: { ip?: string }) => {
  if (!allowedOrigin(req)) return json(403, { error: "Forbidden" });

  const action = new URL(req.url).searchParams.get("action");
  const kv = crmStore();
  const nowMs = Date.now();
  const ip = context?.ip ?? req.headers.get("x-nf-client-connection-ip") ?? "unknown";

  const envPin = process.env.ADMIN_PIN?.trim() || "";
  const stored = envPin ? null : (await kv.get<AuthConfig>(AUTH_CONFIG_KEY))?.data ?? null;
  const secret = envPin
    ? `tts-admin:${envPin}:${process.env.ADMIN_SESSION_SECRET ?? ""}`
    : stored ? `tts-admin:${stored.sessionSecret}` : "";
  const pinMatches = async (attempt: string) =>
    envPin ? safeEqual(attempt, envPin) : stored ? checkPin(stored, attempt) : false;

  const readBody = async () => {
    try { return await req.json(); } catch { return {}; }
  };
  const lockedResponse = async () => {
    const locked = await lockRemaining(kv, ip, nowMs);
    return locked ? json(429, { error: `Too many attempts. Try again in ${Math.ceil(locked / 60000)} minutes.` }) : null;
  };

  /* ── Status (public): does the admin need first-time setup? ── */
  if (action === "status") {
    return json(200, { setupRequired: !secret, managedByEnv: !!envPin });
  }

  /* ── Setup / reset PIN with the setup key ── */
  if (action === "setup") {
    if (req.method !== "POST") return json(405, { error: "Method not allowed" });
    if (envPin) return json(409, { error: "The PIN is set in Netlify (ADMIN_PIN), so it can't be changed here." });
    const locked = await lockedResponse();
    if (locked) return locked;
    const { setupKey, pin } = await readBody();
    if (!(await isValidSetupKey(setupKey))) {
      const left = await recordFailedLogin(kv, ip, nowMs);
      return json(401, {
        error: left > 0 ? `That setup key isn't right. ${left} attempt${left === 1 ? "" : "s"} left.` : "Too many attempts. Try again in 15 minutes.",
      });
    }
    if (!isValidPin(pin)) return json(400, { error: "PIN must be 4 to 12 digits." });
    const config = await createAuthConfig(pin, new Date(nowMs));
    await kv.set(AUTH_CONFIG_KEY, config);
    await clearFailedLogins(kv, ip);
    return json(200, { token: await signToken(`tts-admin:${config.sessionSecret}`, nowMs) });
  }

  /* ── Login ── */
  if (action === "login") {
    if (req.method !== "POST") return json(405, { error: "Method not allowed" });
    if (!secret) return json(409, { error: "The admin needs first-time setup.", setupRequired: true });
    const locked = await lockedResponse();
    if (locked) return locked;
    const { pin: attempt } = await readBody();
    if (typeof attempt === "string" && attempt.trim() && (await pinMatches(attempt.trim()))) {
      await clearFailedLogins(kv, ip);
      return json(200, { token: await signToken(secret, nowMs) });
    }
    const left = await recordFailedLogin(kv, ip, nowMs);
    return json(401, {
      error: left > 0
        ? `Incorrect PIN. ${left} attempt${left === 1 ? "" : "s"} left.`
        : "Too many attempts. Try again in 15 minutes.",
    });
  }

  /* ── Everything else requires a valid session ── */
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!secret || !(await verifyToken(secret, token, nowMs))) {
    return json(401, { error: "Session expired. Enter your PIN again." });
  }

  switch (action) {
    case "leads": {
      return json(200, { leads: await listLeads(kv) });
    }

    case "create": {
      if (req.method !== "POST") return json(405, { error: "Method not allowed" });
      const { fields } = await readBody();
      const lead = normalizeSubmission("manual", fields, { sourcePage: "admin" }, new Date(nowMs), { allowManual: true });
      if ("error" in lead) return json(400, { error: lead.error });
      await kv.set(leadKey(lead.id), lead);
      return json(200, { lead });
    }

    case "update": {
      if (req.method !== "POST") return json(405, { error: "Method not allowed" });
      const { id, patch } = await readBody();
      if (typeof id !== "string" || !patch || typeof patch !== "object") return json(400, { error: "Bad request" });
      const current = await kv.get<Lead>(leadKey(id));
      if (!current?.data) return json(404, { error: "Lead not found" });
      const next = applyPatch(current.data, patch as LeadPatch, new Date(nowMs));
      if ("error" in next) return json(400, { error: next.error });
      await kv.set(leadKey(id), next);
      return json(200, { lead: next });
    }

    case "delete": {
      if (req.method !== "POST") return json(405, { error: "Method not allowed" });
      const { id } = await readBody();
      if (typeof id !== "string" || !id) return json(400, { error: "Bad request" });
      await kv.delete(leadKey(id));
      return json(200, { ok: true });
    }

    case "analytics": {
      const n = Number(new URL(req.url).searchParams.get("days"));
      const days = [1, 7, 30, 90].includes(n) ? n : 30;
      return json(200, await summarize(kv, days, new Date(nowMs)));
    }

    case "live": {
      return json(200, await live(kv, new Date(nowMs)));
    }

    default:
      return json(400, { error: "Unknown action" });
  }
};
