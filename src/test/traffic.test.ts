// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  appendHit, buildRollup, classifyChannel, dayRollup, houston, isBot, live, parseUA, shiftDay, summarize, toHit,
  type Hit,
} from "../../netlify/lib/traffic.mts";
import type { KV } from "../../netlify/lib/crm.mts";

function memoryKV(): KV & { raw: Map<string, { v: unknown; etag: string }> } {
  const raw = new Map<string, { v: unknown; etag: string }>();
  let n = 0;
  return {
    raw,
    async get<T>(key: string) {
      const r = raw.get(key);
      return r ? { data: structuredClone(r.v) as T, etag: r.etag } : null;
    },
    async set(key, value, opts) {
      const cur = raw.get(key);
      if (opts?.onlyIfNew && cur) return false;
      if (opts?.onlyIfMatch && cur?.etag !== opts.onlyIfMatch) return false;
      raw.set(key, { v: structuredClone(value), etag: `e${++n}` });
      return true;
    },
    async list(prefix) { return [...raw.keys()].filter(k => k.startsWith(prefix)); },
    async delete(key) { raw.delete(key); },
  };
}

const CHROME_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1";
const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const NOW = new Date("2026-12-14T18:00:00Z"); // Mon 12:00 PM Houston
const at = (iso: string) => new Date(iso).getTime();

describe("traffic sources", () => {
  const ch = (i: Parameters<typeof classifyChannel>[0]) => classifyChannel(i).channel;
  it("classifies the ways people reach the site", () => {
    expect(ch({ ref: "https://www.google.com/" })).toBe("Organic Search");
    expect(classifyChannel({ ref: "https://www.bing.com/search?q=x" }).source).toBe("bing");
    expect(ch({ ref: "https://www.google.com/", gclid: "1" })).toBe("Google Ads");
    expect(ch({ us: "google", um: "cpc" })).toBe("Google Ads");
    expect(ch({ us: "gbp" })).toBe("Google Business Profile");
    expect(ch({ us: "google", um: "organic", uc: "GMB listing" })).toBe("Google Business Profile");
    expect(ch({ ref: "https://maps.google.com/" })).toBe("Google Business Profile");
    expect(classifyChannel({ ref: "https://l.facebook.com/l.php" })).toMatchObject({ channel: "Social", source: "facebook" });
    expect(classifyChannel({ ref: "https://nextdoor.com/p/abc" })).toMatchObject({ channel: "Social", source: "nextdoor" });
    expect(ch({ fbclid: "1" })).toBe("Social");
    expect(ch({ ref: "https://chatgpt.com/" })).toBe("AI Assistants");
    expect(ch({ ref: "https://gemini.google.com/app" })).toBe("AI Assistants");
    expect(ch({ ref: "https://www.perplexity.ai/" })).toBe("AI Assistants");
    expect(ch({ us: "newsletter", um: "email" })).toBe("Email");
    expect(classifyChannel({ ref: "https://www.harhomes.com/listing" })).toMatchObject({ channel: "Referral", source: "harhomes.com" });
    expect(ch({ ref: "https://www.texastotalsecurity.com/about" })).toBe("Direct"); // own site isn't a referral
    expect(ch({})).toBe("Direct");
    expect(classifyChannel({ us: "flyer", uc: "Fall door hangers" })).toMatchObject({ channel: "Other Campaigns", campaign: "Fall door hangers" });
  });
});

describe("visitors' devices and bots", () => {
  it("filters bots and parses browsers", () => {
    expect(isBot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe(true);
    expect(isBot("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/126.0 Safari/537.36")).toBe(true);
    expect(isBot("curl/8.4.0")).toBe(true);
    expect(isBot("")).toBe(true);
    expect(isBot(CHROME_IPHONE)).toBe(false);
    expect(parseUA(CHROME_IPHONE)).toEqual({ browser: "Chrome", os: "iOS" });
    expect(parseUA(SAFARI_MAC)).toEqual({ browser: "Safari", os: "macOS" });
    expect(parseUA("Mozilla/5.0 (iPhone) [FBAN/FBIOS;FBAV/400]").browser).toBe("Facebook app");
  });
});

describe("incoming hits", () => {
  const ctx = { ua: CHROME_IPHONE, geo: { city: "Katy", subdivision: { code: "TX" }, country: { code: "US" } }, now: NOW };

  it("builds a page view with source, geo and device", () => {
    const h = toHit({ k: "pv", v: "abc123def456", s: "sess12345678", p: "/security-cameras?x=1#top", ns: 1, nv: 1, ti: "Cameras", dv: "mobile", ref: "https://www.google.com/" }, ctx)!;
    expect(h).toMatchObject({
      k: "pv", p: "/security-cameras", ns: 1, nv: 1, ch: "Organic Search", src: "google", ref: "google.com",
      ci: "Katy", rg: "TX", co: "US", dv: "mobile", br: "Chrome", os: "iOS", t: NOW.getTime(),
    });
  });

  it("only classifies the source on a visit's first page", () => {
    const h = toHit({ k: "pv", v: "abc123def456", s: "sess12345678", p: "/about", ref: "https://www.google.com/" }, ctx)!;
    expect(h.ch).toBeUndefined();
  });

  it("rejects junk and server-only events", () => {
    expect(toHit({ k: "pv", p: "/" }, ctx)).toBeNull();                        // no ids
    expect(toHit({ k: "pv", v: "abc123def456", s: "sess12345678", p: "https://evil.com" }, ctx)).toBeNull();
    expect(toHit({ k: "form", v: "abc123def456", s: "s12345678", p: "/" }, ctx)).toBeNull(); // forms are server-side
    expect(toHit({ k: "en", v: "a", s: "b", p: "/", sec: 0 }, ctx)).toBeNull();
    expect(toHit({ k: "en", p: "/", sec: 99999, sc: 140 }, ctx)).toMatchObject({ sec: 1800, sc: 100 });
    expect(toHit("nope", ctx)).toBeNull();
  });

  it("accepts clicks from pages loaded before the update", () => {
    expect(toHit({ type: "call", label: "7133879937", location: "mobile_header", path: "/" }, ctx))
      .toMatchObject({ k: "call", l: "7133879937", loc: "mobile_header", p: "/" });
  });
});

describe("storage", () => {
  it("never loses hits written at the same moment", async () => {
    const kv = memoryKV();
    await Promise.all(Array.from({ length: 25 }, (_, i) =>
      appendHit(kv, { t: NOW.getTime() + i, k: "pv", v: `visitor${i}xx`, s: `sess${i}xxxx`, p: "/" })));
    const { day, hour } = houston(NOW);
    const bucket = kv.raw.get(`hits/${day}/${String(hour).padStart(2, "0")}`)!.v as { hits: Hit[] };
    expect(bucket.hits).toHaveLength(25);
  });
});

/* A realistic Sunday (Dec 13) in Houston:
 *  Visitor A (new) — Google → /security-cameras → /contact, reads 40s, taps Call (after hours: Sunday)
 *  Visitor B — Google Business Profile → / , 3s, leaves (not engaged)
 *  Visitor C (new) — Nextdoor → /hoa-security, reads 25s, clicks Free Analysis, submits form
 *  Visitor A again later — Direct → /, one page, 2s (second visit, not engaged)                  */
function sunday(): Hit[] {
  const base = { co: "US", br: "Chrome", os: "iOS", dv: "mobile" };
  return [
    { t: at("2026-12-13T15:00:00Z"), k: "pv", v: "visitorAAAAAA", s: "sessA1xxxxxx", p: "/security-cameras", ns: 1, nv: 1, ch: "Organic Search", src: "google", ci: "Katy", rg: "TX", ...base },
    { t: at("2026-12-13T15:00:40Z"), k: "en", v: "visitorAAAAAA", s: "sessA1xxxxxx", p: "/security-cameras", sec: 40, sc: 80 },
    { t: at("2026-12-13T15:00:41Z"), k: "pv", v: "visitorAAAAAA", s: "sessA1xxxxxx", p: "/contact", ci: "Katy", rg: "TX", ...base },
    { t: at("2026-12-13T15:00:50Z"), k: "call", v: "visitorAAAAAA", s: "sessA1xxxxxx", p: "/contact", l: "7133879937", loc: "mobile_header" },
    { t: at("2026-12-13T16:10:00Z"), k: "pv", v: "visitorBBBBBB", s: "sessB1xxxxxx", p: "/", ns: 1, ch: "Google Business Profile", src: "google", ci: "Houston", rg: "TX", ...base, dv: "desktop", br: "Safari", os: "macOS" },
    { t: at("2026-12-13T16:10:03Z"), k: "en", v: "visitorBBBBBB", s: "sessB1xxxxxx", p: "/", sec: 3, sc: 10 },
    { t: at("2026-12-13T19:30:00Z"), k: "pv", v: "visitorCCCCCC", s: "sessC1xxxxxx", p: "/hoa-security", ns: 1, nv: 1, ch: "Social", src: "nextdoor", ci: "Houston", rg: "TX", ...base },
    { t: at("2026-12-13T19:30:25Z"), k: "en", v: "visitorCCCCCC", s: "sessC1xxxxxx", p: "/hoa-security", sec: 25, sc: 100 },
    { t: at("2026-12-13T19:30:26Z"), k: "cta", v: "visitorCCCCCC", s: "sessC1xxxxxx", p: "/hoa-security", l: "Free Onsite Analysis", loc: "header" },
    { t: at("2026-12-13T19:32:00Z"), k: "form", v: "visitorCCCCCC", s: "sessC1xxxxxx", p: "/free-analysis", l: "Website Lead Form" },
    { t: at("2026-12-13T23:00:00Z"), k: "pv", v: "visitorAAAAAA", s: "sessA2xxxxxx", p: "/", ns: 1, ch: "Direct", src: "(direct)", ci: "Katy", rg: "TX", ...base },
    { t: at("2026-12-13T23:00:02Z"), k: "en", v: "visitorAAAAAA", s: "sessA2xxxxxx", p: "/", sec: 2 },
  ] as Hit[];
}

describe("daily rollup", () => {
  it("counts visitors, visits, engagement and conversions by source", () => {
    const r = buildRollup("2026-12-13", sunday());
    expect(r.visitors).toHaveLength(3);
    expect(r.newVisitors).toHaveLength(2);
    expect(r.sessions).toBe(4);
    expect(r.pageviews).toBe(5);
    expect(r.engagedSessions).toBe(2);          // A1 (2 pages) and C1 (25s + lead)
    expect(r.convSessions).toBe(2);             // A1 called, C1 submitted
    expect(r.sessionSec).toBe(70);
    expect(r).toMatchObject({ calls: 1, forms: 1, ctas: 1, callsAfterHours: 1 });
    expect(r.channels["Organic Search"]).toEqual({ sessions: 1, engaged: 1, conv: 1, calls: 1, forms: 0, ctas: 0 });
    expect(r.channels["Social"]).toEqual({ sessions: 1, engaged: 1, conv: 1, calls: 0, forms: 1, ctas: 1 });
    expect(r.channels["Google Business Profile"]).toMatchObject({ sessions: 1, engaged: 0, conv: 0 });
    expect(r.channels["Direct"]).toMatchObject({ sessions: 1, engaged: 0 });
    expect(r.landing["/security-cameras"]).toEqual({ sessions: 1, conv: 1 });
    expect(r.pages["/security-cameras"]).toMatchObject({ views: 1, sec: 40, secN: 1, sc: 80, scN: 1 });
    expect(r.cities).toEqual({ "Katy, TX": 1, "Houston, TX": 2 });  // unique visitors per city
    expect(r.devices).toEqual({ mobile: 2, desktop: 1 });
    expect(r.callPages).toEqual({ "/contact": 1 });
    expect(r.callLocations).toEqual({ mobile_header: 1 });
    expect(r.formNames).toEqual({ "Website Lead Form": 1 });
    expect(r.hours.reduce((a, b) => a + b, 0)).toBe(4);
    expect(r.hours[9]).toBe(1);   // 15:00Z = 9 AM Houston
  });
});

describe("reports", () => {
  async function seeded() {
    const kv = memoryKV();
    for (const h of sunday()) await appendHit(kv, h);
    // Today (Monday): one Google visitor so far, plus a click saved in the old format.
    await appendHit(kv, { t: at("2026-12-14T17:30:00Z"), k: "pv", v: "visitorDDDDDD", s: "sessD1xxxxxx", p: "/alarm-systems", ns: 1, nv: 1, ch: "Organic Search", src: "google", ci: "Pearland", rg: "TX" });
    await kv.set("events/2026-12-14", { events: [{ at: "2026-12-14T17:00:00Z", type: "call", label: "7133879937", location: "footer", path: "/" }] });
    return kv;
  }

  it("summarizes a date range with the previous period for comparison", async () => {
    const kv = await seeded();
    const s = await summarize(kv, 7, NOW);
    expect(s.byDay).toHaveLength(7);
    expect(s.byDay[6]).toMatchObject({ day: "2026-12-14", visitors: 1, calls: 1 });
    expect(s.byDay[5]).toMatchObject({ day: "2026-12-13", visitors: 3, sessions: 4, calls: 1, forms: 1 });
    expect(s.totals).toMatchObject({ visitors: 4, newVisitors: 3, sessions: 5, pageviews: 6, calls: 2, forms: 1, ctas: 1 });
    expect(s.totals.conversionRate).toBeCloseTo(2 / 5);
    expect(s.previous.visitors).toBe(0);
    const organic = s.channels.find(c => c.label === "Organic Search")!;
    expect(organic).toMatchObject({ sessions: 2, calls: 1 });
    expect(s.channels.find(c => c.label === "(unknown)")).toMatchObject({ calls: 1 }); // old-format click
    expect(s.pages[0]).toMatchObject({ views: expect.any(Number) });
    expect(s.cities[0]).toEqual({ label: "Houston, TX", count: 2 });
  });

  it("saves finished days once and recomputes today", async () => {
    const kv = await seeded();
    await summarize(kv, 7, NOW);
    expect(kv.raw.has("rollups/2026-12-13")).toBe(true);
    expect(kv.raw.has("rollups/2026-12-14")).toBe(false);   // today stays live
    expect(kv.raw.has("rollups/2026-12-01")).toBe(false);   // before tracking began: no reads or writes
    // A saved day is served from its rollup even if raw hits vanish.
    for (const k of [...kv.raw.keys()]) if (k.startsWith("hits/2026-12-13/")) kv.raw.delete(k);
    expect((await dayRollup(kv, "2026-12-13", "2026-12-14")).sessions).toBe(4);
  });

  it("supports a 'today' view compared with yesterday", async () => {
    const kv = await seeded();
    const s = await summarize(kv, 1, NOW);
    expect(s.byDay).toHaveLength(1);
    expect(s.totals.visitors).toBe(1);
    expect(s.previous.visitors).toBe(3);
  });

  it("shows who is on the site right now", async () => {
    const kv = memoryKV();
    const t = NOW.getTime();
    await appendHit(kv, { t: t - 2 * 60_000, k: "pv", v: "visitorEEEEEE", s: "sessE1xxxxxx", p: "/security-cameras", ns: 1, nv: 1, ch: "Organic Search", src: "google", ci: "Sugar Land", rg: "TX" });
    await appendHit(kv, { t: t - 60_000, k: "call", v: "visitorEEEEEE", s: "sessE1xxxxxx", p: "/security-cameras", l: "7133879937", loc: "header" });
    await appendHit(kv, { t: t - 20 * 60_000, k: "pv", v: "visitorFFFFFF", s: "sessF1xxxxxx", p: "/", ns: 1, ch: "Direct", src: "(direct)" });
    await appendHit(kv, { t: t - 50 * 60_000, k: "pv", v: "visitorGGGGGG", s: "sessG1xxxxxx", p: "/old", ns: 1 }); // too old
    const l = await live(kv, NOW);
    expect(l.activeNow).toBe(1);
    expect(l.last30).toBe(2);
    expect(l.pages).toEqual(expect.arrayContaining([{ label: "/security-cameras", count: 1 }, { label: "/", count: 1 }]));
    expect(l.pages).toHaveLength(2);
    expect(l.feed[0]).toMatchObject({ k: "call", city: "Sugar Land, TX", who: "visi" });
    expect(l.feed[1]).toMatchObject({ k: "pv", nv: true, ch: "Organic Search" });
    expect(l.feed).toHaveLength(3);
  });

  it("does calendar math across months", () => {
    expect(shiftDay("2026-12-01", 1)).toBe("2026-11-30");
    expect(shiftDay("2027-01-01", 1)).toBe("2026-12-31");
  });
});
