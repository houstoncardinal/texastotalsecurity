// Public endpoint: every website form posts here. Saves the lead to the
// admin pipeline and records a form_submit event.
// POST /.netlify/functions/lead  { form, fields, page, referrer }
import { allowedOrigin, appendEvent, json, leadKey, normalizeSubmission } from "../lib/crm.mts";
import { crmStore } from "../lib/store.mts";

export default async (req: Request) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  if (!allowedOrigin(req)) return json(403, { error: "Forbidden" });
  if (Number(req.headers.get("content-length") ?? 0) > 100_000) return json(413, { error: "Too large" });

  let body: { form?: unknown; fields?: Record<string, unknown>; page?: unknown; referrer?: unknown };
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

  const kv = crmStore();
  await kv.set(leadKey(lead.id), lead);
  await appendEvent(kv, {
    at: now.toISOString(),
    type: "form_submit",
    label: lead.formLabel,
    location: lead.form,
    path: lead.sourcePage,
  }).catch(() => false);

  return json(200, { ok: true, id: lead.id });
};
