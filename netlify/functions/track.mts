// Public endpoint: records important clicks (calls, email, directions, CTAs).
// POST /.netlify/functions/track  { type, label, location, path }
import { allowedOrigin, appendEvent, json, sanitizeEvent } from "../lib/crm.mts";
import { crmStore } from "../lib/store.mts";

export default async (req: Request) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  if (!allowedOrigin(req)) return json(403, { error: "Forbidden" });
  if (Number(req.headers.get("content-length") ?? 0) > 4_000) return json(413, { error: "Too large" });

  let body: unknown;
  try {
    // sendBeacon may send text/plain, so parse the raw text.
    body = JSON.parse(await req.text());
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  const ev = sanitizeEvent(body, new Date());
  if (!ev) return json(400, { error: "Invalid event" });
  await appendEvent(crmStore(), ev);
  return new Response(null, { status: 204 });
};
