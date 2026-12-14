// Built-in analytics for the admin dashboard (/admin → Analytics).
//
// Tracks, anonymously and without cookies:
//   • page views (every route change in the app)
//   • real time on page (only while the tab is visible) and scroll depth
//   • visits (30 min of inactivity starts a new one) and new vs returning
//   • where each visit came from (search, Google Business Profile, social,
//     AI assistants, ads via UTM / click IDs, referrals, direct)
//   • key clicks: calls (tel:), email, directions, quote buttons
// Form submissions are recorded by the server when the lead is saved, with
// this visit's source and pages attached to the lead.
//
// Also forwards key clicks to Google Analytics / Hotjar if they're loaded.
// Never tracked: localhost, /admin pages, automated browsers, and any device
// where "Don't count my visits" is switched on in the admin.

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    hj?: (...args: unknown[]) => void;
  }
}

export const PHONE_DISPLAY = "(713) 387-9937";
export const PHONE_HREF = "tel:7133879937";

const ENDPOINT = "/.netlify/functions/pulse";
const VISITOR_KEY = "tts_visitor";
const SESSION_KEY = "tts_visit";
export const NO_TRACK_KEY = "tts_notrack";
const SESSION_IDLE_MS = 30 * 60 * 1000;

/* ─── Storage helpers (private mode can throw) ─────────────────────── */

const read = <T>(key: string): T | null => {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") as T | null; } catch { return null; }
};
const write = (key: string, value: unknown) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
};
const rid = () => {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(36).padStart(2, "0")).join("").slice(0, 14);
};

/* ─── Opt-out & exclusions ─────────────────────────────────────────── */

export const isTrackingDisabledOnThisDevice = () => {
  try { return localStorage.getItem(NO_TRACK_KEY) === "1"; } catch { return false; }
};
export const setTrackingDisabledOnThisDevice = (off: boolean) => {
  try {
    if (off) localStorage.setItem(NO_TRACK_KEY, "1");
    else localStorage.removeItem(NO_TRACK_KEY);
  } catch { /* ignore */ }
};

function shouldTrack() {
  if (typeof window === "undefined") return false;
  const { hostname, pathname } = window.location;
  if (hostname === "localhost" || hostname === "127.0.0.1") return false;
  if (pathname.startsWith("/admin")) return false;
  if (navigator.webdriver) return false;
  return !isTrackingDisabledOnThisDevice();
}

/* ─── Visitor & visit ──────────────────────────────────────────────── */

interface ChannelInputs { ref?: string; us?: string; um?: string; uc?: string; gclid?: string; fbclid?: string; msclkid?: string }
interface VisitorRecord { id: string; first: ChannelInputs & { lp: string; t: number }; visits: number }
interface VisitRecord { id: string; last: number; inputs: ChannelInputs; lp: string; pages: string[] }

function channelInputs(): ChannelInputs {
  const q = new URLSearchParams(window.location.search);
  const ref = document.referrer && !document.referrer.startsWith(window.location.origin) ? document.referrer : "";
  const out: ChannelInputs = {};
  if (ref) out.ref = ref.slice(0, 500);
  const set = (k: keyof ChannelInputs, v: string | null) => { if (v) out[k] = v.slice(0, 120); };
  set("us", q.get("utm_source"));
  set("um", q.get("utm_medium"));
  set("uc", q.get("utm_campaign"));
  if (q.get("gclid") || q.get("gbraid") || q.get("wbraid")) out.gclid = "1";
  if (q.get("fbclid")) out.fbclid = "1";
  if (q.get("msclkid")) out.msclkid = "1";
  return out;
}

/** Visitor + visit for this page view; starts a new visit after 30 min idle. */
function touchVisit(path: string, now: number) {
  let visitor = read<VisitorRecord>(VISITOR_KEY);
  const newVisitor = !visitor?.id;
  let visit = read<VisitRecord>(SESSION_KEY);
  const inputs = channelInputs();
  // A new campaign/referrer mid-visit (e.g. clicked an ad in another tab) starts a new visit, like GA.
  const newCampaign = !!(inputs.us || inputs.gclid || inputs.fbclid || inputs.msclkid) && visit
    && JSON.stringify(inputs) !== JSON.stringify(visit.inputs);
  const newVisit = !visit?.id || now - visit.last > SESSION_IDLE_MS || !!newCampaign;

  if (!visitor?.id) visitor = { id: rid(), first: { ...inputs, lp: path, t: now }, visits: 0 };
  if (newVisit) {
    visit = { id: rid(), last: now, inputs, lp: path, pages: [] };
    visitor.visits += 1;
  }
  visit!.last = now;
  visit!.pages = [...visit!.pages, path].slice(-20);
  write(VISITOR_KEY, visitor);
  write(SESSION_KEY, visit);
  return { visitor, visit: visit!, newVisitor, newVisit, inputs };
}

/** Attached to form submissions so each lead shows how the person found the site. */
export function getVisitInfo() {
  const visitor = read<VisitorRecord>(VISITOR_KEY);
  const visit = read<VisitRecord>(SESSION_KEY);
  if (!visitor?.id || !visit?.id) return undefined;
  return {
    vid: visitor.id,
    sid: visit.id,
    session: { ...visit.inputs, lp: visit.lp },
    first: visitor.first,
    pages: visit.pages,
    visits: visitor.visits,
  };
}

/* ─── Sending ──────────────────────────────────────────────────────── */

function send(payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  try {
    // sendBeacon survives the page closing or switching to the phone dialer.
    if (navigator.sendBeacon?.(ENDPOINT, new Blob([body], { type: "text/plain" }))) return;
  } catch { /* fall through */ }
  fetch(ENDPOINT, { method: "POST", body, keepalive: true }).catch(() => {});
}

const deviceType = () => {
  const coarse = window.matchMedia?.("(pointer: coarse)").matches;
  const shortSide = Math.min(window.screen?.width ?? 0, window.screen?.height ?? 0);
  if (coarse && shortSide > 0 && shortSide < 600) return "mobile";
  if (coarse) return "tablet";
  return "desktop";
};

/* ─── Engagement: visible time + scroll depth on the current page ──── */

let engagedPath = "";
let visibleSince = 0;
let engagedMs = 0;
let maxScroll = 0;

function flushEngagement() {
  if (!engagedPath) return;
  if (visibleSince) { engagedMs += Date.now() - visibleSince; visibleSince = document.visibilityState === "visible" ? Date.now() : 0; }
  const sec = Math.round(engagedMs / 1000);
  const visit = read<VisitRecord>(SESSION_KEY);
  const visitor = read<VisitorRecord>(VISITOR_KEY);
  if (sec >= 1 && visit && visitor && shouldTrack()) {
    send({ k: "en", v: visitor.id, s: visit.id, p: engagedPath, sec, sc: maxScroll });
    visit.last = Date.now();
    write(SESSION_KEY, visit);
  }
  engagedMs = 0;
}

function onScroll() {
  const doc = document.documentElement;
  const max = doc.scrollHeight - window.innerHeight;
  const pct = max > 0 ? Math.round((window.scrollY / max) * 100) : 100;
  if (pct > maxScroll) maxScroll = Math.min(100, pct);
}

/* ─── Page views ───────────────────────────────────────────────────── */

let lastPath = "";
let lastAt = 0;
let pvTimer: number | undefined;

/** Call on every route change (see RouteTracker in App.tsx). */
export function trackPageview(path: string) {
  if (!shouldTrack()) return;
  const now = Date.now();
  if (path === lastPath && now - lastAt < 2000) return; // ignore double-fires
  lastPath = path;
  lastAt = now;

  flushEngagement(); // time spent on the previous page
  engagedPath = path;
  engagedMs = 0;
  maxScroll = 0;
  visibleSince = document.visibilityState === "visible" ? now : 0;
  window.setTimeout(onScroll, 500);

  const { visitor, visit, newVisitor, newVisit, inputs } = touchVisit(path, now);
  // Wait a moment so the page's <title> (set by SEOHead) is current.
  window.clearTimeout(pvTimer);
  pvTimer = window.setTimeout(() => {
    send({
      k: "pv", v: visitor.id, s: visit.id, p: path,
      ti: document.title.slice(0, 150),
      dv: deviceType(),
      ...(newVisit ? { ns: 1, ...inputs } : {}),
      ...(newVisitor ? { nv: 1 } : {}),
    });
  }, 350);
}

/* ─── Key clicks ───────────────────────────────────────────────────── */

type ClickKind = "call" | "email" | "dir" | "cta";

const CTA_ROUTES: Record<string, string> = {
  "/free-analysis": "Free Onsite Analysis",
  "/property-assessment": "Property Assessment",
  "/pre-qualify": "Pre-Qualify",
  "/qualify": "Pre-Qualify",
  "/switch-my-alarm": "Switch My Alarm",
  "/request-callback": "Request Callback",
  "/contact": "Contact Page",
  "/security-pole-configurator": "Pole Configurator",
};

const GA_EVENT: Record<ClickKind, string> = {
  call: "phone_call_click",
  email: "email_click",
  dir: "directions_click",
  cta: "cta_click",
};

function inferLocation(el: Element): string {
  const tagged = el.closest<HTMLElement>("[data-call-location]");
  if (tagged?.dataset.callLocation) return tagged.dataset.callLocation;
  if (el.closest("header")) return "header";
  if (el.closest("footer")) return "footer";
  const section = el.closest("section");
  if (section?.id) return `section:${section.id}`;
  const heading = section?.querySelector("h1, h2")?.textContent?.trim();
  if (heading) return `section:${heading.slice(0, 60)}`;
  return "page_body";
}

function classifyClick(el: Element): { kind: ClickKind; label: string } | null {
  const explicit = el.closest<HTMLElement>("[data-track-cta]");
  if (explicit) return { kind: "cta", label: explicit.dataset.trackCta || "CTA" };

  const a = el.closest<HTMLAnchorElement>("a[href]");
  if (!a) return null;
  const href = a.getAttribute("href") ?? "";
  if (href.startsWith("tel:")) return { kind: "call", label: href.slice(4) };
  if (href.startsWith("mailto:")) return { kind: "email", label: href.slice(7) };
  if (/google\.[a-z.]+\/maps|maps\.app\.goo\.gl|maps\.google\.|maps\.apple\.com/i.test(href)) return { kind: "dir", label: "Maps" };
  try {
    const url = new URL(href, window.location.origin);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (url.origin === window.location.origin && CTA_ROUTES[p]) return { kind: "cta", label: CTA_ROUTES[p] };
  } catch { /* ignore malformed hrefs */ }
  return null;
}

function isBusinessHours(now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now);
  const day = parts.find(p => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day)) return hour >= 8 && hour < 18;
  if (day === "Sat") return hour >= 8 && hour < 14;
  return false;
}

export function trackClick(el: Element) {
  const hit = classifyClick(el);
  if (!hit) return;
  const target = (el.closest("a, button, [data-track-cta]") ?? el) as HTMLElement;
  const location = inferLocation(target);
  const path = window.location.pathname;

  // Tracking must never block the call or navigation.
  try {
    window.gtag?.("event", GA_EVENT[hit.kind], {
      call_location: location,
      link_label: hit.label,
      page_path: path,
      business_hours: isBusinessHours() ? "open" : "after_hours",
      transport_type: "beacon",
    });
  } catch { /* ignore */ }
  try { window.hj?.("event", GA_EVENT[hit.kind]); } catch { /* ignore */ }

  if (!shouldTrack()) return;
  const visitor = read<VisitorRecord>(VISITOR_KEY);
  const visit = read<VisitRecord>(SESSION_KEY);
  send({ k: hit.kind, v: visitor?.id ?? "", s: visit?.id ?? "", p: path, l: hit.label, loc: location });
}

/* ─── Install ──────────────────────────────────────────────────────── */

let installed = false;

/** Call once at startup. */
export function installClickTracking() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (target?.closest) trackClick(target);
  }, { capture: true });
  window.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushEngagement();
    else if (engagedPath) visibleSince = Date.now();
  });
  window.addEventListener("pagehide", flushEngagement);
}
