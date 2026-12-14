// Built-in website analytics (no Google setup).
//
// Browser → /.netlify/functions/pulse → "hits" appended to hourly buckets in
// Netlify Blobs (hits/YYYY-MM-DD/HH, Houston time). Finished days are rolled
// up once into rollups/YYYY-MM-DD, so 90-day reports stay fast.
//
// Visitors are anonymous: a random ID kept in the visitor's own browser.
// No cookies, no IP addresses stored. City comes from Netlify's edge geo.
import type { KV } from "./crm.mts";

/* ─── Time (everything in Houston time) ────────────────────────────── */

const TZ = "America/Chicago";
const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short",
});

export function houston(d: Date) {
  const p: Record<string, string> = {};
  for (const x of partsFmt.formatToParts(d)) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, weekday: p.weekday };
}

/** Office hours: Mon–Fri 8–6, Sat 8–2 (matches COMPANY.hours in seo.ts). */
export function isBusinessHours(d: Date) {
  const { hour, weekday } = houston(d);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(weekday)) return hour >= 8 && hour < 18;
  if (weekday === "Sat") return hour >= 8 && hour < 14;
  return false;
}

/** Calendar day `n` days before `day` (YYYY-MM-DD). */
export function shiftDay(day: string, n: number) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
}

/** First day this tracker could have data (earliest deploy of click tracking). */
export const TRACKING_EPOCH = "2026-12-12";

/* ─── Hits ─────────────────────────────────────────────────────────── */

export type HitKind = "pv" | "en" | "call" | "email" | "dir" | "cta" | "form";

export interface Hit {
  t: number;          // epoch ms
  k: HitKind;
  v: string;          // anonymous visitor id
  s: string;          // session (visit) id
  p: string;          // page path
  // page views
  ns?: 1;             // first page of a visit
  nv?: 1;             // first visit ever from this browser
  ti?: string;        // page title
  ch?: string;        // channel (visit start only)
  src?: string;       // source
  cmp?: string;       // utm campaign
  ref?: string;       // referring host
  ci?: string;        // city
  rg?: string;        // state/region code
  co?: string;        // country code
  dv?: string;        // mobile | tablet | desktop
  br?: string;        // browser
  os?: string;
  // engagement
  sec?: number;       // seconds the page was actually visible
  sc?: number;        // max scroll depth %
  // clicks & forms
  l?: string;         // label (phone number, button, form name)
  loc?: string;       // where on the page (header, footer, section…)
}

export const hitsKey = (day: string, hour: number) => `hits/${day}/${String(hour).padStart(2, "0")}`;

const MAX_HITS_PER_HOUR = 8000;

/** Append one hit to its hourly bucket; safe under concurrent writes. */
export async function appendHit(kv: KV, hit: Hit): Promise<boolean> {
  const { day, hour } = houston(new Date(hit.t));
  const key = hitsKey(day, hour);
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await kv.get<{ hits: Hit[] }>(key);
    const hits = cur?.data?.hits ?? [];
    if (hits.length >= MAX_HITS_PER_HOUR) return false;
    const ok = await kv.set(key, { hits: [...hits, hit] },
      cur ? (cur.etag ? { onlyIfMatch: cur.etag } : {}) : { onlyIfNew: true });
    if (ok) return true;
    await new Promise(r => setTimeout(r, 15 + Math.random() * 60 * (attempt + 1)));
  }
  return false;
}

/* ─── Traffic source classification ────────────────────────────────── */

export interface ChannelInput {
  ref?: string; us?: string; um?: string; uc?: string;
  gclid?: string; fbclid?: string; msclkid?: string;
}

const OWN_HOST = /(^|\.)texastotalsecurity\.com$|\.netlify\.app$|^localhost$|^127\.0\.0\.1$/;
const AI_HOST = /(^|\.)(chatgpt\.com|openai\.com|perplexity\.ai|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|you\.com|phind\.com|meta\.ai)$/;
const MAPS_HOST = /^maps\.(google|apple)\.[a-z.]+$/;
const SEARCH_HOST = /(?:^|\.)(google|bing|yahoo|duckduckgo|ecosia|baidu|yandex|brave|startpage|aol)\.[a-z.]+$/;
const SOCIAL: [RegExp, string][] = [
  [/(^|\.)(facebook\.com|fb\.com|fb\.me)$|^facebook$|^fb$/, "facebook"],
  [/(^|\.)instagram\.com$|^instagram$|^ig$/, "instagram"],
  [/(^|\.)(linkedin\.com|lnkd\.in)$|^linkedin$/, "linkedin"],
  [/(^|\.)nextdoor\.com$|^nextdoor$/, "nextdoor"],
  [/^t\.co$|(^|\.)(twitter\.com|x\.com)$|^twitter$|^x$/, "x"],
  [/(^|\.)(youtube\.com|youtu\.be)$|^youtube$/, "youtube"],
  [/(^|\.)tiktok\.com$|^tiktok$/, "tiktok"],
  [/(^|\.)pinterest\.[a-z.]+$|^pinterest$/, "pinterest"],
  [/(^|\.)reddit\.com$|^reddit$/, "reddit"],
  [/(^|\.)threads\.net$|^threads$/, "threads"],
  [/(^|\.)yelp\.com$|^yelp$/, "yelp"],
];

export const hostOf = (url: string) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
};

const socialName = (s: string) => SOCIAL.find(([re]) => re.test(s))?.[1] ?? "";

export function classifyChannel(i: ChannelInput): { channel: string; source: string; campaign: string } {
  const us = (i.us ?? "").toLowerCase().trim().slice(0, 60);
  const um = (i.um ?? "").toLowerCase().trim().slice(0, 60);
  const campaign = (i.uc ?? "").trim().slice(0, 80);
  const rh = hostOf(i.ref ?? "");
  const ref = rh && !OWN_HOST.test(rh) ? rh : "";
  const out = (channel: string, source: string) => ({ channel, source: source || "(unknown)", campaign });

  if (/\b(gbp|gmb)\b|google.?business|business.?profile|google.?maps/.test(`${us} ${um} ${campaign.toLowerCase()}`)) return out("Google Business Profile", "Google Business Profile");
  if (i.gclid || (us.includes("google") && /cpc|ppc|paid/.test(um))) return out("Google Ads", "google");
  if (i.msclkid || (/bing|microsoft/.test(us) && /cpc|ppc|paid/.test(um))) return out("Microsoft Ads", "bing");
  if (/cpc|ppc|paid|display|banner|retarget/.test(um)) return out("Paid Ads", us || ref);
  if (um === "email" || /newsletter|mailchimp|constantcontact|email/.test(us)) return out("Email", us || ref);
  const social = socialName(us) || socialName(ref);
  if (i.fbclid || social) return out("Social", social || "facebook");
  if (AI_HOST.test(ref) || /chatgpt|perplexity|claude|gemini|copilot/.test(us)) return out("AI Assistants", us || ref);
  if (MAPS_HOST.test(ref)) return out("Google Business Profile", "Google Maps");
  const engine = ref.match(SEARCH_HOST)?.[1];
  if (engine) return out("Organic Search", engine);
  if (/^(google|bing|yahoo|duckduckgo)$/.test(us) && (um === "organic" || !um)) return out("Organic Search", us);
  if (us) return out("Other Campaigns", us);
  if (ref) return out("Referral", ref);
  return out("Direct", "(direct)");
}

/* ─── User agent ───────────────────────────────────────────────────── */

export const BOT_UA = /bot\b|bot\/|crawl|spider|slurp|headless|lighthouse|pagespeed|pingdom|uptime|statuscake|preview|facebookexternalhit|embedly|python|curl\/|wget|axios|node-fetch|undici|go-http|java\/|okhttp|scrapy|httpclient|phantomjs|selenium|puppeteer|playwright|bytespider|petalbot|semrush|ahrefs|mj12|dotbot|gptbot|claudebot|perplexitybot|ccbot/i;

export const isBot = (ua: string) => !ua || BOT_UA.test(ua);

export function parseUA(ua: string) {
  const browser =
    /FBAN|FBAV/.test(ua) ? "Facebook app"
    : /Instagram/.test(ua) ? "Instagram app"
    : /Edg\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
    : /SamsungBrowser/.test(ua) ? "Samsung Internet"
    : /CriOS|Chrome\//.test(ua) ? "Chrome"
    : /FxiOS|Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari"
    : "Other";
  const os =
    /iPhone|iPad|iPod/.test(ua) ? "iOS"
    : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux"
    : "Other";
  return { browser, os };
}

/* ─── Incoming payload → Hit ───────────────────────────────────────── */

export interface Geo { city?: string; subdivision?: { code?: string }; country?: { code?: string } }

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, "").trim().slice(0, max) : "");
const id = (v: unknown) => (typeof v === "string" && /^[a-z0-9]{6,32}$/i.test(v) ? v.slice(0, 16) : "");
const path = (v: unknown) => {
  const s = str(v, 300).split(/[?#]/)[0];
  return s.startsWith("/") ? s.slice(0, 200) : "";
};
const LEGACY_KIND: Record<string, HitKind> = { call: "call", email: "email", directions: "dir", cta: "cta" };

/** Validate a browser payload. Returns null for junk. `form` hits are server-only. */
export function toHit(body: unknown, ctx: { ua: string; geo?: Geo; now: Date }): Hit | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const k = (typeof b.k === "string" ? b.k : LEGACY_KIND[String(b.type)]) as HitKind | undefined;
  if (!k || !["pv", "en", "call", "email", "dir", "cta"].includes(k)) return null;

  const hit: Hit = { t: ctx.now.getTime(), k, v: id(b.v), s: id(b.s), p: path(b.p ?? b.path) };
  if (!hit.p) return null;

  if (k === "pv") {
    if (!hit.v || !hit.s) return null;
    if (b.ns) hit.ns = 1;
    if (b.nv) hit.nv = 1;
    const ti = str(b.ti, 150);
    if (ti) hit.ti = ti;
    if (hit.ns) {
      const c = classifyChannel({
        ref: str(b.ref, 500), us: str(b.us, 80), um: str(b.um, 80), uc: str(b.uc, 120),
        gclid: str(b.gclid, 10), fbclid: str(b.fbclid, 10), msclkid: str(b.msclkid, 10),
      });
      hit.ch = c.channel;
      hit.src = c.source;
      if (c.campaign) hit.cmp = c.campaign;
      const rh = hostOf(str(b.ref, 500));
      if (rh && !OWN_HOST.test(rh)) hit.ref = rh;
    }
    const geo = ctx.geo;
    if (geo?.city) hit.ci = str(geo.city, 60);
    if (geo?.subdivision?.code) hit.rg = str(geo.subdivision.code, 10);
    if (geo?.country?.code) hit.co = str(geo.country.code, 4);
    hit.dv = ["mobile", "tablet", "desktop"].includes(String(b.dv)) ? String(b.dv) : (/Mobi|iPhone|Android/.test(ctx.ua) ? "mobile" : "desktop");
    const { browser, os } = parseUA(ctx.ua);
    hit.br = browser;
    hit.os = os;
  } else if (k === "en") {
    const sec = Math.round(Number(b.sec));
    if (!Number.isFinite(sec) || sec <= 0) return null;
    hit.sec = Math.min(sec, 1800);
    const sc = Math.round(Number(b.sc));
    if (Number.isFinite(sc)) hit.sc = Math.max(0, Math.min(100, sc));
  } else {
    hit.l = str(b.l ?? b.label, 120);
    hit.loc = str(b.loc ?? b.location, 100);
  }
  return hit;
}

/* ─── Daily rollups ────────────────────────────────────────────────── */

type Counts = Record<string, number>;

export interface Rollup {
  v: 1;
  day: string;
  visitors: string[];
  newVisitors: string[];
  pageviews: number;
  sessions: number;
  engagedSessions: number;
  convSessions: number;
  sessionSec: number;
  calls: number; emails: number; directions: number; ctas: number; forms: number;
  callsAfterHours: number;
  pages: Record<string, { views: number; sec: number; secN: number; sc: number; scN: number; title?: string }>;
  landing: Record<string, { sessions: number; conv: number }>;
  channels: Record<string, { sessions: number; engaged: number; conv: number; calls: number; forms: number; ctas: number }>;
  sources: Counts; campaigns: Counts;
  cities: Counts; devices: Counts; browsers: Counts; os: Counts;
  hours: number[]; callHours: number[];
  callPages: Counts; callLocations: Counts; ctaLabels: Counts; formNames: Counts;
}

export const emptyRollup = (day: string): Rollup => ({
  v: 1, day, visitors: [], newVisitors: [], pageviews: 0, sessions: 0, engagedSessions: 0, convSessions: 0, sessionSec: 0,
  calls: 0, emails: 0, directions: 0, ctas: 0, forms: 0, callsAfterHours: 0,
  pages: {}, landing: {}, channels: {}, sources: {}, campaigns: {},
  cities: {}, devices: {}, browsers: {}, os: {},
  hours: Array(24).fill(0), callHours: Array(24).fill(0),
  callPages: {}, callLocations: {}, ctaLabels: {}, formNames: {},
});

const bump = (m: Counts, k: string, n = 1) => { const key = k || "(not set)"; m[key] = (m[key] ?? 0) + n; };
const short = (v: string) => v.slice(0, 10);

export function buildRollup(day: string, input: Hit[]): Rollup {
  const r = emptyRollup(day);
  const hits = [...input].sort((a, b) => a.t - b.t);
  const visitors = new Set<string>();
  const newVisitors = new Set<string>();
  const uniq = { cities: new Map<string, Set<string>>(), devices: new Map<string, Set<string>>(), browsers: new Map<string, Set<string>>(), os: new Map<string, Set<string>>() };
  const addUniq = (m: Map<string, Set<string>>, key: string | undefined, v: string) => {
    if (!key) return;
    if (!m.has(key)) m.set(key, new Set());
    m.get(key)!.add(v);
  };
  interface S { ch: string; src: string; cmp: string; lp: string; pv: number; sec: number; calls: number; forms: number; ctas: number }
  const sessions = new Map<string, S>();

  for (const h of hits) {
    const hour = houston(new Date(h.t)).hour;
    if (h.k === "pv") {
      r.pageviews++;
      visitors.add(short(h.v));
      if (h.nv) newVisitors.add(short(h.v));
      const pg = (r.pages[h.p] ??= { views: 0, sec: 0, secN: 0, sc: 0, scN: 0 });
      pg.views++;
      if (h.ti) pg.title = h.ti;
      let s = sessions.get(h.s);
      if (!s) {
        s = { ch: h.ch ?? "Direct", src: h.src ?? "(direct)", cmp: h.cmp ?? "", lp: h.p, pv: 0, sec: 0, calls: 0, forms: 0, ctas: 0 };
        sessions.set(h.s, s);
        r.hours[hour]++;
      }
      s.pv++;
      const city = h.ci ? (h.rg ? `${h.ci}, ${h.rg}` : h.ci) : undefined;
      addUniq(uniq.cities, city, h.v);
      addUniq(uniq.devices, h.dv, h.v);
      addUniq(uniq.browsers, h.br, h.v);
      addUniq(uniq.os, h.os, h.v);
    } else if (h.k === "en") {
      const pg = (r.pages[h.p] ??= { views: 0, sec: 0, secN: 0, sc: 0, scN: 0 });
      pg.sec += h.sec ?? 0;
      pg.secN++;
      if (h.sc != null) { pg.sc += h.sc; pg.scN++; }
      const s = sessions.get(h.s);
      if (s) s.sec += h.sec ?? 0;
    } else {
      const s = sessions.get(h.s);
      if (h.k === "call") {
        r.calls++;
        r.callHours[hour]++;
        if (!isBusinessHours(new Date(h.t))) r.callsAfterHours++;
        bump(r.callPages, h.p);
        bump(r.callLocations, h.loc ?? "");
        if (s) s.calls++;
      } else if (h.k === "form") {
        r.forms++;
        bump(r.formNames, h.l ?? "");
        if (s) s.forms++;
      } else if (h.k === "cta") {
        r.ctas++;
        bump(r.ctaLabels, h.l ?? "");
        if (s) s.ctas++;
      } else if (h.k === "email") r.emails++;
      else if (h.k === "dir") r.directions++;
      // Conversions with no known visit (older click data) still count by channel.
      if (!s && (h.k === "call" || h.k === "form" || h.k === "cta")) {
        const c = (r.channels["(unknown)"] ??= { sessions: 0, engaged: 0, conv: 0, calls: 0, forms: 0, ctas: 0 });
        if (h.k === "call") c.calls++; else if (h.k === "form") c.forms++; else c.ctas++;
      }
    }
  }

  for (const s of sessions.values()) {
    const converted = s.calls > 0 || s.forms > 0;
    const engaged = s.pv >= 2 || s.sec >= 10 || converted;
    r.sessions++;
    r.sessionSec += s.sec;
    if (engaged) r.engagedSessions++;
    if (converted) r.convSessions++;
    const c = (r.channels[s.ch] ??= { sessions: 0, engaged: 0, conv: 0, calls: 0, forms: 0, ctas: 0 });
    c.sessions++;
    if (engaged) c.engaged++;
    if (converted) c.conv++;
    c.calls += s.calls; c.forms += s.forms; c.ctas += s.ctas;
    const lp = (r.landing[s.lp] ??= { sessions: 0, conv: 0 });
    lp.sessions++;
    if (converted) lp.conv++;
    bump(r.sources, s.src);
    if (s.cmp) bump(r.campaigns, s.cmp);
  }

  r.visitors = [...visitors];
  r.newVisitors = [...newVisitors];
  for (const [name, m] of Object.entries(uniq) as [keyof typeof uniq, Map<string, Set<string>>][]) {
    for (const [key, set] of m) r[name][key] = set.size;
  }
  return r;
}

/** Click events saved by the first version of the tracker (events/YYYY-MM-DD). */
interface LegacyEvent { at: string; type: string; label: string; location: string; path: string }
const LEGACY_TO_KIND: Record<string, HitKind> = { call: "call", email: "email", directions: "dir", cta: "cta", form_submit: "form" };

export async function hitsForDay(kv: KV, day: string): Promise<Hit[]> {
  const [buckets, legacy] = await Promise.all([
    Promise.all(Array.from({ length: 24 }, (_, h) => kv.get<{ hits: Hit[] }>(hitsKey(day, h)))),
    kv.get<{ events: LegacyEvent[] }>(`events/${day}`),
  ]);
  const hits = buckets.flatMap(b => b?.data?.hits ?? []);
  for (const e of legacy?.data?.events ?? []) {
    const k = LEGACY_TO_KIND[e.type];
    if (k) hits.push({ t: Date.parse(e.at), k, v: "", s: "", p: e.path || "/", l: e.label, loc: e.location });
  }
  return hits;
}

/** A finished day is rolled up once and stored; today is always computed fresh. */
export async function dayRollup(kv: KV, day: string, today: string): Promise<Rollup> {
  if (day < TRACKING_EPOCH || day > today) return emptyRollup(day);
  const key = `rollups/${day}`;
  if (day < today) {
    const cached = await kv.get<Rollup>(key);
    if (cached?.data?.v === 1) return cached.data;
  }
  const r = buildRollup(day, await hitsForDay(kv, day));
  if (day < today) await kv.set(key, r);
  return r;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]); }
  }));
  return out;
}

/* ─── Reports ──────────────────────────────────────────────────────── */

export interface Ranked { label: string; count: number }

export interface Totals {
  visitors: number; newVisitors: number; sessions: number; pageviews: number;
  engagedRate: number; avgSessionSec: number; pagesPerSession: number;
  calls: number; forms: number; ctas: number; emails: number; directions: number;
  conversionRate: number; callsAfterHours: number;
}

export interface TrafficSummary {
  days: number;
  generatedAt: string;
  trackingSince: string;
  totals: Totals;
  previous: Totals;
  byDay: { day: string; visitors: number; sessions: number; pageviews: number; calls: number; forms: number }[];
  channels: { label: string; sessions: number; engagedRate: number; calls: number; forms: number; ctas: number; convRate: number }[];
  pages: { label: string; title: string; views: number; avgSec: number; avgScroll: number }[];
  landing: { label: string; sessions: number; conv: number }[];
  sources: Ranked[]; campaigns: Ranked[];
  cities: Ranked[]; devices: Ranked[]; browsers: Ranked[]; os: Ranked[];
  hours: number[]; callHours: number[];
  callPages: Ranked[]; callLocations: Ranked[]; ctas: Ranked[]; forms: Ranked[];
}

const top = (m: Counts, n = 10): Ranked[] =>
  Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n).map(([label, count]) => ({ label, count }));

function mergeRollups(rs: Rollup[]) {
  const m = emptyRollup("");
  const visitors = new Set<string>();
  const newVisitors = new Set<string>();
  const add = (into: Counts, from: Counts) => { for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v; };
  for (const r of rs) {
    r.visitors.forEach(v => visitors.add(v));
    r.newVisitors.forEach(v => newVisitors.add(v));
    for (const k of ["pageviews", "sessions", "engagedSessions", "convSessions", "sessionSec", "calls", "emails", "directions", "ctas", "forms", "callsAfterHours"] as const) m[k] += r[k];
    for (const [p, x] of Object.entries(r.pages)) {
      const y = (m.pages[p] ??= { views: 0, sec: 0, secN: 0, sc: 0, scN: 0 });
      y.views += x.views; y.sec += x.sec; y.secN += x.secN; y.sc += x.sc; y.scN += x.scN;
      if (x.title) y.title = x.title;
    }
    for (const [p, x] of Object.entries(r.landing)) {
      const y = (m.landing[p] ??= { sessions: 0, conv: 0 });
      y.sessions += x.sessions; y.conv += x.conv;
    }
    for (const [c, x] of Object.entries(r.channels)) {
      const y = (m.channels[c] ??= { sessions: 0, engaged: 0, conv: 0, calls: 0, forms: 0, ctas: 0 });
      for (const k of ["sessions", "engaged", "conv", "calls", "forms", "ctas"] as const) y[k] += x[k];
    }
    for (const k of ["sources", "campaigns", "cities", "devices", "browsers", "os", "callPages", "callLocations", "ctaLabels", "formNames"] as const) add(m[k], r[k]);
    r.hours.forEach((n, i) => { m.hours[i] += n; });
    r.callHours.forEach((n, i) => { m.callHours[i] += n; });
  }
  return { m, visitors: visitors.size, newVisitors: newVisitors.size };
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : 0);

function totalsOf(x: ReturnType<typeof mergeRollups>): Totals {
  const { m } = x;
  return {
    visitors: x.visitors, newVisitors: x.newVisitors, sessions: m.sessions, pageviews: m.pageviews,
    engagedRate: ratio(m.engagedSessions, m.sessions),
    avgSessionSec: ratio(m.sessionSec, m.sessions),
    pagesPerSession: ratio(m.pageviews, m.sessions),
    calls: m.calls, forms: m.forms, ctas: m.ctas, emails: m.emails, directions: m.directions,
    conversionRate: ratio(m.convSessions, m.sessions),
    callsAfterHours: m.callsAfterHours,
  };
}

export async function summarize(kv: KV, days: number, now: Date): Promise<TrafficSummary> {
  const today = houston(now).day;
  const cur = Array.from({ length: days }, (_, i) => shiftDay(today, days - 1 - i));
  const prev = Array.from({ length: days }, (_, i) => shiftDay(today, 2 * days - 1 - i));
  const rollups = await mapLimit([...prev, ...cur], 24, d => dayRollup(kv, d, today));
  const prevR = rollups.slice(0, days);
  const curR = rollups.slice(days);
  const merged = mergeRollups(curR);
  const { m } = merged;

  return {
    days,
    generatedAt: now.toISOString(),
    trackingSince: TRACKING_EPOCH,
    totals: totalsOf(merged),
    previous: totalsOf(mergeRollups(prevR)),
    byDay: curR.map(r => ({ day: r.day, visitors: r.visitors.length, sessions: r.sessions, pageviews: r.pageviews, calls: r.calls, forms: r.forms })),
    channels: Object.entries(m.channels)
      .map(([label, c]) => ({ label, sessions: c.sessions, engagedRate: ratio(c.engaged, c.sessions), calls: c.calls, forms: c.forms, ctas: c.ctas, convRate: ratio(c.conv, c.sessions) }))
      .sort((a, b) => b.sessions - a.sessions || b.calls + b.forms - (a.calls + a.forms)),
    pages: Object.entries(m.pages).filter(([, p]) => p.views > 0)
      .sort((a, b) => b[1].views - a[1].views).slice(0, 20)
      .map(([label, p]) => ({ label, title: p.title ?? "", views: p.views, avgSec: ratio(p.sec, p.secN), avgScroll: ratio(p.sc, p.scN) })),
    landing: Object.entries(m.landing).sort((a, b) => b[1].sessions - a[1].sessions).slice(0, 15)
      .map(([label, l]) => ({ label, sessions: l.sessions, conv: l.conv })),
    sources: top(m.sources), campaigns: top(m.campaigns),
    cities: top(m.cities, 12), devices: top(m.devices, 3), browsers: top(m.browsers, 6), os: top(m.os, 6),
    hours: m.hours, callHours: m.callHours,
    callPages: top(m.callPages), callLocations: top(m.callLocations), ctas: top(m.ctaLabels), forms: top(m.formNames),
  };
}

/* ─── Live view ────────────────────────────────────────────────────── */

export interface LiveItem { t: number; k: HitKind; p: string; l?: string; city?: string; ch?: string; nv?: boolean; who: string }

export interface LiveData {
  generatedAt: string;
  activeNow: number;      // last 5 minutes
  last30: number;         // last 30 minutes
  pages: Ranked[];
  cities: Ranked[];
  channels: Ranked[];
  feed: LiveItem[];
}

export async function live(kv: KV, now: Date): Promise<LiveData> {
  const keys = [...new Set([0, 1].map(h => {
    const x = houston(new Date(now.getTime() - h * 3_600_000));
    return hitsKey(x.day, x.hour);
  }))];
  const buckets = await Promise.all(keys.map(k => kv.get<{ hits: Hit[] }>(k)));
  const recent = buckets.flatMap(b => b?.data?.hits ?? [])
    .filter(h => h.t >= now.getTime() - 30 * 60_000 && h.t <= now.getTime() + 60_000)
    .sort((a, b) => a.t - b.t);

  const seen30 = new Set<string>();
  const seen5 = new Set<string>();
  const currentPage = new Map<string, string>();
  const cityOf = new Map<string, string>();
  const channelCounts: Counts = {};
  for (const h of recent) {
    if (!h.v) continue;
    seen30.add(h.v);
    if (h.t >= now.getTime() - 5 * 60_000) seen5.add(h.v);
    if (h.k === "pv") currentPage.set(h.v, h.p);
    if (h.ci) cityOf.set(h.v, h.rg ? `${h.ci}, ${h.rg}` : h.ci);
    if (h.ns && h.ch) bump(channelCounts, h.ch);
  }
  const pages: Counts = {};
  for (const p of currentPage.values()) bump(pages, p);
  const cities: Counts = {};
  for (const c of cityOf.values()) bump(cities, c);

  return {
    generatedAt: now.toISOString(),
    activeNow: seen5.size,
    last30: seen30.size,
    pages: top(pages, 8),
    cities: top(cities, 8),
    channels: top(channelCounts, 6),
    feed: recent.filter(h => h.k !== "en").slice(-30).reverse().map(h => ({
      t: h.t, k: h.k, p: h.p,
      ...(h.l ? { l: h.l } : {}),
      ...(cityOf.get(h.v) ? { city: cityOf.get(h.v) } : {}),
      ...(h.ns && h.ch ? { ch: h.ch } : {}),
      ...(h.nv ? { nv: true } : {}),
      who: h.v ? h.v.slice(0, 4) : "",
    })),
  };
}
