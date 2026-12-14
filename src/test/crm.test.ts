// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  appendEvent, applyPatch, clearFailedLogins, listLeads, lockRemaining, normalizeSubmission,
  recordFailedLogin, sanitizeEvent, signToken, summarizeActivity, verifyToken, leadKey,
  sha256Hex, normalizeSetupKey, isValidSetupKey, isValidPin, createAuthConfig, checkPin, SETUP_KEY_HASH,
  type KV, type Lead,
} from "../../netlify/lib/crm.mts";

/** In-memory stand-in for Netlify Blobs, with etag-conditional writes. */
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
    async list(prefix) {
      return [...raw.keys()].filter(k => k.startsWith(prefix));
    },
    async delete(key) {
      raw.delete(key);
    },
  };
}

const NOW = new Date("2026-12-12T16:00:00Z"); // 10:00 AM Houston, Saturday

describe("normalizeSubmission", () => {
  it("maps the main website lead form", () => {
    const lead = normalizeSubmission("lead-form", {
      firstName: "Maria", lastName: "Lopez", phone: "(713) 555-0142", email: "maria@example.com",
      address: "123 Main St", city: "Bellaire", zip: "77401", serviceType: "cameras",
      propertyType: "residential", timeline: "asap", notes: "Side gate keeps getting opened",
      "bot-field": "", referringPage: "https://www.texastotalsecurity.com/bellaire",
    }, { sourcePage: "/neighborhoods/bellaire-security-systems" }, NOW) as Lead;

    expect(lead).toMatchObject({
      stage: "new", form: "lead-form", formLabel: "Website Lead Form",
      name: "Maria Lopez", phone: "(713) 555-0142", city: "Bellaire", zip: "77401",
      service: "cameras", propertyType: "residential", timeline: "asap",
      sourcePage: "/neighborhoods/bellaire-security-systems",
    });
    expect(lead.details).toEqual({
      notes: "Side gate keeps getting opened",
      referringPage: "https://www.texastotalsecurity.com/bellaire",
    });
    expect(lead.stageHistory).toEqual([{ at: NOW.toISOString(), from: null, to: "new" }]);
  });

  it("maps the other forms' field names", () => {
    const pole = normalizeSubmission("pole-configurator", {
      name: "Oak Hollow HOA", phone: "8325550111", propertyAddress: "1 Gate Rd", estimatedTotal: "$12,450",
    }, {}, NOW) as Lead;
    expect(pole.address).toBe("1 Gate Rd");
    expect(pole.estimatedValue).toBe(12450);

    const funnel = normalizeSubmission("prequalify-funnel", {
      name: "Sam", email: "sam@example.com", needs: "Gate cameras, LPR",
    }, {}, NOW) as Lead;
    expect(funnel.service).toBe("Gate cameras, LPR");
    expect(funnel.formLabel).toBe("Pre-Qualify Funnel");

    const cb = normalizeSubmission("callback-request", { name: "Al", phone: "7135550000", bestTime: "Morning" }, {}, NOW) as Lead;
    expect(cb.details.bestTime).toBe("Morning");
  });

  it("rejects bad or spammy input", () => {
    expect(normalizeSubmission("hacker-form", { name: "x", phone: "7135550000" }, {}, NOW)).toEqual({ error: "Unknown form" });
    expect(normalizeSubmission("manual", { name: "Al", phone: "7135550000" }, {}, NOW)).toEqual({ error: "Unknown form" });
    expect(normalizeSubmission("lead-form", { name: "Al" }, {}, NOW)).toEqual({ error: "Phone or email is required" });
    expect(normalizeSubmission("lead-form", { name: "Al", phone: "12" }, {}, NOW)).toEqual({ error: "Phone number looks invalid" });
    expect(normalizeSubmission("lead-form", { name: "Al", email: "nope" }, {}, NOW)).toEqual({ error: "Email looks invalid" });
    const long = normalizeSubmission("lead-form", { name: "Al", phone: "7135550000", notes: "x".repeat(10_000) }, {}, NOW) as Lead;
    expect(long.details.notes.length).toBe(2000);
  });

  it("allows manual leads only when the admin creates them", () => {
    const lead = normalizeSubmission("manual", { name: "Walk In", phone: "7135550000", leadSource: "Referral" }, {}, NOW, { allowManual: true }) as Lead;
    expect(lead.formLabel).toBe("Added Manually");
    expect(lead.details.leadSource).toBe("Referral");
  });
});

describe("applyPatch", () => {
  const base = normalizeSubmission("lead-form", { name: "Maria", phone: "7135550142" }, {}, NOW) as Lead;
  const later = new Date("2026-12-13T15:00:00Z");

  it("moves stages and records history", () => {
    const next = applyPatch(base, { stage: "assessment" }, later) as Lead;
    expect(next.stage).toBe("assessment");
    expect(next.stageHistory[next.stageHistory.length - 1]).toEqual({ at: later.toISOString(), from: "new", to: "assessment" });
    expect(base.stageHistory).toHaveLength(1); // original untouched
  });

  it("updates details, schedule, value and notes", () => {
    const next = applyPatch(base, {
      address: "9 Elm", assessmentAt: "2026-12-15T20:00:00.000Z", followUpOn: "2026-12-14",
      estimatedValue: "4250", addNote: "Wants 6 cameras + LPR at driveway",
    }, later) as Lead;
    expect(next).toMatchObject({ address: "9 Elm", assessmentAt: "2026-12-15T20:00:00.000Z", followUpOn: "2026-12-14", estimatedValue: 4250 });
    expect(next.notes).toEqual([{ at: later.toISOString(), text: "Wants 6 cameras + LPR at driveway" }]);
  });

  it("rejects invalid edits", () => {
    expect(applyPatch(base, { stage: "paid" }, later)).toEqual({ error: "Unknown stage" });
    expect(applyPatch(base, { name: "" }, later)).toEqual({ error: "Name can't be empty" });
    expect(applyPatch(base, { followUpOn: "next week" }, later)).toEqual({ error: "Invalid follow-up date" });
    expect(applyPatch(base, { estimatedValue: -5 }, later)).toEqual({ error: "Invalid estimated value" });
  });
});

describe("events", () => {
  it("only accepts known client click types", () => {
    expect(sanitizeEvent({ type: "call", label: "7133879937", location: "mobile_header", path: "/" }, NOW)?.type).toBe("call");
    expect(sanitizeEvent({ type: "form_submit" }, NOW)).toBeNull(); // server-only
    expect(sanitizeEvent({ type: "purchase" }, NOW)).toBeNull();
    expect(sanitizeEvent("nope", NOW)).toBeNull();
  });

  it("does not lose events written concurrently, and summarizes them", async () => {
    const kv = memoryKV();
    const ev = (type: "call" | "cta" | "form_submit", path: string, location = "header", label = "") =>
      ({ at: NOW.toISOString(), type, path, location, label });

    await Promise.all([
      appendEvent(kv, ev("call", "/", "mobile_header")),
      appendEvent(kv, ev("call", "/", "mobile_header")),
      appendEvent(kv, ev("call", "/residential", "footer")),
      appendEvent(kv, ev("cta", "/", "header", "Free Onsite Analysis")),
      appendEvent(kv, ev("form_submit", "/contact", "lead-form", "Website Lead Form")),
    ]);

    const s = await summarizeActivity(kv, 7, NOW);
    expect(s.totals).toMatchObject({ call: 3, cta: 1, form_submit: 1, email: 0 });
    expect(s.byDay).toHaveLength(7);
    expect(s.byDay[s.byDay.length - 1]).toMatchObject({ day: "2026-12-12", call: 3, form_submit: 1, other: 1 });
    expect(s.topCallPages[0]).toEqual({ label: "/", count: 2 });
    expect(s.callLocations[0]).toEqual({ label: "mobile_header", count: 2 });
    expect(s.formsByName).toEqual([{ label: "Website Lead Form", count: 1 }]);
    expect(s.businessHours).toEqual({ open: 3, afterHours: 0 });
  });
});

describe("admin auth", () => {
  const secret = "tts-admin:test-pin-0000:";

  it("issues tokens that verify, expire, and can't be forged", async () => {
    const t = await signToken(secret, NOW.getTime());
    expect(await verifyToken(secret, t, NOW.getTime())).toBe(true);
    expect(await verifyToken(secret, t, NOW.getTime() + 13 * 3_600_000)).toBe(false); // expired
    expect(await verifyToken("tts-admin:000000:", t, NOW.getTime())).toBe(false);    // wrong PIN
    const [exp, sig] = t.split(".");
    expect(await verifyToken(secret, `${Number(exp) + 999999}.${sig}`, NOW.getTime())).toBe(false); // tampered expiry
    expect(await verifyToken(secret, "", NOW.getTime())).toBe(false);
  });

  it("locks out after 5 wrong PINs for 15 minutes", async () => {
    const kv = memoryKV();
    const t0 = NOW.getTime();
    for (let i = 1; i <= 4; i++) expect(await recordFailedLogin(kv, "1.2.3.4", t0)).toBe(5 - i);
    expect(await lockRemaining(kv, "1.2.3.4", t0)).toBe(0);
    await recordFailedLogin(kv, "1.2.3.4", t0);
    expect(await lockRemaining(kv, "1.2.3.4", t0)).toBe(15 * 60 * 1000);
    expect(await lockRemaining(kv, "5.6.7.8", t0)).toBe(0);               // other visitors unaffected
    expect(await lockRemaining(kv, "1.2.3.4", t0 + 16 * 60 * 1000)).toBe(0); // expires
    await clearFailedLogins(kv, "1.2.3.4");
    expect(kv.raw.size).toBe(0);
  });
});

describe("listLeads", () => {
  it("returns every lead, newest first", async () => {
    const kv = memoryKV();
    for (let i = 0; i < 30; i++) {
      const l = normalizeSubmission("lead-form", { name: `Lead ${i}`, phone: "7135550000" }, {}, new Date(NOW.getTime() + i * 1000)) as Lead;
      await kv.set(leadKey(l.id), l);
    }
    const leads = await listLeads(kv);
    expect(leads).toHaveLength(30);
    expect(leads[0].name).toBe("Lead 29");
  });
});

describe("PIN setup (no ADMIN_PIN env var)", () => {
  it("accepts only the matching setup key, ignoring dashes and case", async () => {
    const testKey = "ABCD-EFGH-JKLM-NPQR-STUV";
    const hash = await sha256Hex(normalizeSetupKey(testKey));
    expect(await isValidSetupKey(testKey, hash)).toBe(true);
    expect(await isValidSetupKey("abcd efgh jklm npqr stuv", hash)).toBe(true);
    expect(await isValidSetupKey("ABCD-EFGH-JKLM-NPQR-STUW", hash)).toBe(false);
    expect(await isValidSetupKey("", hash)).toBe(false);
    expect(await isValidSetupKey(undefined, hash)).toBe(false);
    // The real key's hash is not the hash of an empty or trivial string.
    expect(await isValidSetupKey("0000", SETUP_KEY_HASH)).toBe(false);
  });

  it("stores the PIN hashed and salted, and checks it", async () => {
    const cfg = await createAuthConfig("4821", NOW);
    expect(JSON.stringify(cfg)).not.toContain("4821");
    expect(await checkPin(cfg, "4821")).toBe(true);
    expect(await checkPin(cfg, "4822")).toBe(false);
    const again = await createAuthConfig("4821", NOW);
    expect(again.pinHash).not.toBe(cfg.pinHash);             // fresh salt
    expect(again.sessionSecret).not.toBe(cfg.sessionSecret); // resetting signs out old sessions
  });

  it("only allows 4-12 digit PINs", () => {
    expect(isValidPin("1234")).toBe(true);
    expect(isValidPin("123")).toBe(false);
    expect(isValidPin("12ab")).toBe(false);
    expect(isValidPin("1234567890123")).toBe(false);
  });
});
