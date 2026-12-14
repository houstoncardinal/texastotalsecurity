// Public endpoint for the built-in analytics: page views, time on page,
// and key clicks (calls, email, directions, quote buttons).
// POST /.netlify/functions/pulse   (body: JSON, sent with sendBeacon)
import { allowedOrigin, json } from "../lib/crm.mts";
import { crmStore } from "../lib/store.mts";
import { appendHit, isBot, toHit, type Geo } from "../lib/traffic.mts";

// Per-instance flood guard: a real visitor sends a handful of hits a minute.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 90;
const recent = new Map<string, { n: number; start: number }>();

function allow(ip: string, now: number) {
  const r = recent.get(ip);
  if (!r || now - r.start > WINDOW_MS) {
    recent.set(ip, { n: 1, start: now });
    if (recent.size > 5000) recent.clear();
    return true;
  }
  r.n++;
  return r.n <= MAX_PER_WINDOW;
}

export default async (req: Request, context: { ip?: string; geo?: Geo }) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  if (!allowedOrigin(req)) return json(403, { error: "Forbidden" });
  if (Number(req.headers.get("content-length") ?? 0) > 6_000) return json(413, { error: "Too large" });

  const ua = req.headers.get("user-agent") ?? "";
  const nowMs = Date.now();
  // Bots and floods get a quiet 204 so they don't retry.
  if (isBot(ua) || !allow(context?.ip ?? "unknown", nowMs)) return new Response(null, { status: 204 });

  let body: unknown;
  try {
    body = JSON.parse(await req.text()); // sendBeacon sends text/plain
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  const hit = toHit(body, { ua, geo: context?.geo, now: new Date(nowMs) });
  if (!hit) return json(400, { error: "Invalid event" });
  await appendHit(crmStore(), hit);
  return new Response(null, { status: 204 });
};
