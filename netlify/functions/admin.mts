// PIN-protected admin API.
//   POST ?action=login   { pin }            -> { token }
//   GET  ?action=leads                      -> { leads }
//   POST ?action=create  { fields }         -> { lead }
//   POST ?action=update  { id, patch }      -> { lead }
//   POST ?action=delete  { id }             -> { ok }
//   GET  ?action=stats&days=30              -> ActivitySummary
//
// The PIN lives ONLY in the Netlify environment variable ADMIN_PIN
// (the GitHub repo is public, so it must never be in code).
import {
  allowedOrigin, applyPatch, clearFailedLogins, json, leadKey, listLeads, lockRemaining,
  normalizeSubmission, recordFailedLogin, safeEqual, signToken, summarizeActivity, verifyToken,
  type Lead, type LeadPatch,
} from "../lib/crm.mts";
import { crmStore } from "../lib/store.mts";

declare const process: { env: Record<string, string | undefined> };

export default async (req: Request, context: { ip?: string }) => {
  const pin = process.env.ADMIN_PIN?.trim();
  if (!pin) {
    return json(503, { error: "Admin isn't set up yet: add the ADMIN_PIN environment variable in Netlify, then redeploy." });
  }
  if (!allowedOrigin(req)) return json(403, { error: "Forbidden" });

  const secret = `tts-admin:${pin}:${process.env.ADMIN_SESSION_SECRET ?? ""}`;
  const action = new URL(req.url).searchParams.get("action");
  const kv = crmStore();
  const nowMs = Date.now();
  const ip = context?.ip ?? req.headers.get("x-nf-client-connection-ip") ?? "unknown";

  const readBody = async () => {
    try { return await req.json(); } catch { return {}; }
  };

  /* ── Login ── */
  if (action === "login") {
    if (req.method !== "POST") return json(405, { error: "Method not allowed" });
    const locked = await lockRemaining(kv, ip, nowMs);
    if (locked) {
      return json(429, { error: `Too many attempts. Try again in ${Math.ceil(locked / 60000)} minutes.` });
    }
    const { pin: attempt } = await readBody();
    if (typeof attempt === "string" && safeEqual(attempt.trim(), pin)) {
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
  if (!(await verifyToken(secret, token, nowMs))) return json(401, { error: "Session expired. Enter your PIN again." });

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

    case "stats": {
      const days = Math.min(Math.max(Number(new URL(req.url).searchParams.get("days")) || 30, 1), 90);
      return json(200, await summarizeActivity(kv, days, new Date(nowMs)));
    }

    default:
      return json(400, { error: "Unknown action" });
  }
};
