// Public endpoint: every website form posts here. Saves the lead to the
// admin pipeline (with how the visitor found the site) and records a
// form hit for the analytics.
// POST /.netlify/functions/lead  { form, fields, page, referrer, visit }
import { allowedOrigin, json, leadKey, normalizeSubmission, type LeadAttribution } from "../lib/crm.mts";
import { crmStore } from "../lib/store.mts";
import { appendHit, classifyChannel, type ChannelInput } from "../lib/traffic.mts";

const s = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const id = (v: unknown) => (typeof v === "string" && /^[a-z0-9]{6,32}$/i.test(v) ? v.slice(0, 16) : "");

interface VisitInfo {
  vid?: unknown; sid?: unknown;
  session?: ChannelInput & { lp?: unknown };
  first?: ChannelInput & { lp?: unknown; t?: unknown };
  pages?: unknown; visits?: unknown;
}

function attributionFrom(visit: VisitInfo | undefined): LeadAttribution | undefined {
  if (!visit || typeof visit !== "object") return undefined;
  const inputs = (x: (ChannelInput & { lp?: unknown }) | undefined): ChannelInput => ({
    ref: s(x?.ref, 500), us: s(x?.us, 80), um: s(x?.um, 80), uc: s(x?.uc, 120),
    gclid: s(x?.gclid, 10), fbclid: s(x?.fbclid, 10), msclkid: s(x?.msclkid, 10),
  });
  const now = classifyChannel(inputs(visit.session));
  const first = visit.first ? classifyChannel(inputs(visit.first)) : now;
  const pages = Array.isArray(visit.pages) ? visit.pages.map(p => s(p, 200)).filter(p => p.startsWith("/")).slice(-20) : [];
  const firstT = Number(visit.first?.t);
  return {
    channel: now.channel,
    source: now.source,
    campaign: now.campaign,
    landingPage: s(visit.session?.lp, 200) || pages[0] || "",
    pages,
    firstChannel: first.channel,
    firstSource: first.source,
    firstSeen: Number.isFinite(firstT) && firstT > 0 ? new Date(firstT).toISOString() : "",
    visits: Math.max(1, Math.min(9999, Math.round(Number(visit.visits)) || 1)),
  };
}

export default async (req: Request) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  if (!allowedOrigin(req)) return json(403, { error: "Forbidden" });
  if (Number(req.headers.get("content-length") ?? 0) > 100_000) return json(413, { error: "Too large" });

  let body: { form?: unknown; fields?: Record<string, unknown>; page?: unknown; referrer?: unknown; visit?: VisitInfo };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  // Honeypot: real visitors never fill this hidden field. Pretend success to bots.
  if (body.fields && String(body.fields["bot-field"] ?? "").trim()) return json(200, { ok: true });

  const now = new Date();
  const lead = normalizeSubmission(body.form, body.fields, { sourcePage: body.page, referrer: body.referrer }, now);
  if ("error" in lead) return json(400, { error: lead.error });
  const attribution = attributionFrom(body.visit);
  if (attribution) lead.attribution = attribution;

  const kv = crmStore();
  await kv.set(leadKey(lead.id), lead);
  await appendHit(kv, {
    t: now.getTime(), k: "form",
    v: id(body.visit?.vid), s: id(body.visit?.sid),
    p: lead.sourcePage.split(/[?#]/)[0] || "/",
    l: lead.formLabel,
  }).catch(() => false);

  return json(200, { ok: true, id: lead.id });
};
