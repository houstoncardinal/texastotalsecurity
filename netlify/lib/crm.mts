// Shared CRM logic for the Netlify Functions (leads, click events, admin auth).
// Storage-agnostic: functions pass a Netlify Blobs adapter (see store.mts);
// tests pass an in-memory one.

/* ─── Storage interface ─────────────────────────────────────────────── */

export interface KV {
  get<T>(key: string): Promise<{ data: T; etag?: string } | null>;
  /** Returns false when a conditional write (onlyIfMatch / onlyIfNew) did not apply. */
  set(key: string, value: unknown, opts?: { onlyIfMatch?: string; onlyIfNew?: boolean }): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

/* ─── Pipeline ──────────────────────────────────────────────────────── */

export const STAGES = ["new", "contacted", "assessment", "proposal", "won", "lost"] as const;
export type Stage = (typeof STAGES)[number];

/** Website forms that may create leads, and their display names. */
export const FORM_LABELS: Record<string, string> = {
  "lead-form": "Website Lead Form",
  "property-assessment": "Property Assessment",
  "switch-assessment": "Switch My Alarm",
  "prequalify-funnel": "Pre-Qualify Funnel",
  "callback-request": "Callback Request",
  "pole-configurator": "Security Pole Quote",
  manual: "Added Manually",
};

export interface LeadNote { at: string; text: string }
export interface StageChange { at: string; from: Stage | null; to: Stage }

export interface Lead {
  id: string;
  createdAt: string;
  updatedAt: string;
  stage: Stage;
  form: string;
  formLabel: string;
  sourcePage: string;
  referrer: string;
  name: string;
  phone: string;
  email: string;
  company: string;
  address: string;
  city: string;
  zip: string;
  service: string;
  propertyType: string;
  timeline: string;
  /** Every other answer from the form, verbatim. */
  details: Record<string, string>;
  assessmentAt: string;          // ISO datetime, "" if not scheduled
  estimatedValue: number | null; // USD
  followUpOn: string;            // YYYY-MM-DD, "" if none
  notes: LeadNote[];
  stageHistory: StageChange[];
}

const MAX_FIELDS = 60;
const MAX_VALUE = 2000;
const IGNORED_FIELDS = new Set(["form-name", "bot-field"]);

const clean = (v: unknown, max = MAX_VALUE) =>
  (v == null ? "" : String(v)).replace(/\u0000/g, "").trim().slice(0, max);

export const newId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const leadKey = (id: string) => `leads/${id}`;

/**
 * Turn a raw website form submission into a Lead.
 * Known fields are mapped to lead properties; everything else is kept in `details`.
 */
export function normalizeSubmission(
  form: unknown,
  rawFields: unknown,
  meta: { sourcePage?: unknown; referrer?: unknown },
  now: Date,
  opts: { allowManual?: boolean } = {},
): Lead | { error: string } {
  const formName = clean(form, 60);
  if (!FORM_LABELS[formName] || (formName === "manual" && !opts.allowManual)) {
    return { error: "Unknown form" };
  }
  if (!rawFields || typeof rawFields !== "object") return { error: "Missing fields" };

  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFields as Record<string, unknown>).slice(0, MAX_FIELDS)) {
    const key = clean(k, 60);
    if (!key || IGNORED_FIELDS.has(key)) continue;
    const value = clean(v);
    if (value) fields[key] = value;
  }

  const used = new Set<string>();
  const take = (...keys: string[]) => {
    for (const k of keys) {
      if (fields[k]) { used.add(k); return fields[k]; }
    }
    return "";
  };

  const first = take("firstName");
  const last = take("lastName");
  const name = take("name") || `${first} ${last}`.trim();
  const phone = take("phone");
  const email = take("email");

  if (name.length < 2) return { error: "Name is required" };
  if (!phone && !email) return { error: "Phone or email is required" };
  if (phone && phone.replace(/\D/g, "").length < 7) return { error: "Phone number looks invalid" };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Email looks invalid" };

  const lead: Lead = {
    id: newId(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    stage: "new",
    form: formName,
    formLabel: FORM_LABELS[formName],
    sourcePage: clean(meta.sourcePage, 300),
    referrer: clean(meta.referrer, 300),
    name,
    phone,
    email,
    company: take("company"),
    address: take("address", "propertyAddress"),
    city: take("city", "areaName"),
    zip: take("zip", "areaZip"),
    service: take("serviceType", "needs", "interests", "services"),
    propertyType: take("propertyType"),
    timeline: take("timeline"),
    details: {},
    assessmentAt: "",
    estimatedValue: null,
    followUpOn: "",
    notes: [],
    stageHistory: [{ at: now.toISOString(), from: null, to: "new" }],
  };

  for (const [k, v] of Object.entries(fields)) {
    if (!used.has(k)) lead.details[k] = v;
  }
  if (formName === "pole-configurator" && lead.details.estimatedTotal) {
    const n = Number(lead.details.estimatedTotal.replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n) && n > 0) lead.estimatedValue = Math.round(n);
  }
  return lead;
}

/* ─── Admin edits ───────────────────────────────────────────────────── */

const EDITABLE_TEXT = [
  "name", "phone", "email", "company", "address", "city", "zip",
  "service", "propertyType", "timeline",
] as const;

export interface LeadPatch {
  stage?: unknown;
  assessmentAt?: unknown;
  estimatedValue?: unknown;
  followUpOn?: unknown;
  addNote?: unknown;
  [k: string]: unknown;
}

export function applyPatch(lead: Lead, patch: LeadPatch, now: Date): Lead | { error: string } {
  const next: Lead = { ...lead, notes: [...lead.notes], stageHistory: [...lead.stageHistory] };
  const at = now.toISOString();

  for (const key of EDITABLE_TEXT) {
    if (key in patch) next[key] = clean(patch[key], key === "service" ? 300 : 200);
  }
  if (!next.name) return { error: "Name can't be empty" };

  if (patch.stage !== undefined) {
    const stage = clean(patch.stage) as Stage;
    if (!STAGES.includes(stage)) return { error: "Unknown stage" };
    if (stage !== lead.stage) {
      next.stage = stage;
      next.stageHistory.push({ at, from: lead.stage, to: stage });
    }
  }
  if (patch.assessmentAt !== undefined) {
    const v = clean(patch.assessmentAt, 40);
    if (v && Number.isNaN(Date.parse(v))) return { error: "Invalid assessment date" };
    next.assessmentAt = v;
  }
  if (patch.followUpOn !== undefined) {
    const v = clean(patch.followUpOn, 10);
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { error: "Invalid follow-up date" };
    next.followUpOn = v;
  }
  if (patch.estimatedValue !== undefined) {
    if (patch.estimatedValue === null || patch.estimatedValue === "") {
      next.estimatedValue = null;
    } else {
      const n = Number(patch.estimatedValue);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return { error: "Invalid estimated value" };
      next.estimatedValue = Math.round(n);
    }
  }
  if (patch.addNote !== undefined) {
    const text = clean(patch.addNote);
    if (text) next.notes.push({ at, text });
  }
  next.updatedAt = at;
  return next;
}

export async function listLeads(kv: KV): Promise<Lead[]> {
  const keys = await kv.list("leads/");
  const leads: Lead[] = [];
  for (let i = 0; i < keys.length; i += 25) {
    const batch = await Promise.all(keys.slice(i, i + 25).map(k => kv.get<Lead>(k)));
    for (const r of batch) if (r?.data) leads.push(r.data);
  }
  return leads.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/* ─── Click / conversion events ─────────────────────────────────────── */

export const EVENT_TYPES = ["call", "email", "directions", "cta", "form_submit"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface TrackedEvent {
  at: string;
  type: EventType;
  label: string;
  location: string;
  path: string;
}

/** YYYY-MM-DD in Houston time. */
export const houstonDay = (d: Date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);

export const eventsKey = (day: string) => `events/${day}`;

export function sanitizeEvent(body: unknown, now: Date): TrackedEvent | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const type = clean(b.type, 20) as EventType;
  // form_submit is only recorded server-side when a lead is actually saved.
  if (!EVENT_TYPES.includes(type) || type === "form_submit") return null;
  return {
    at: now.toISOString(),
    type,
    label: clean(b.label, 120),
    location: clean(b.location, 100),
    path: clean(b.path, 200),
  };
}

const MAX_EVENTS_PER_DAY = 5000;

/** Append an event to its day's list, retrying on concurrent writes. */
export async function appendEvent(kv: KV, ev: TrackedEvent): Promise<boolean> {
  const key = eventsKey(houstonDay(new Date(ev.at)));
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await kv.get<{ events: TrackedEvent[] }>(key);
    const events = existing?.data?.events ?? [];
    if (events.length >= MAX_EVENTS_PER_DAY) return false;
    const ok = await kv.set(
      key,
      { events: [...events, ev] },
      existing ? (existing.etag ? { onlyIfMatch: existing.etag } : {}) : { onlyIfNew: true },
    );
    if (ok) return true;
  }
  return false;
}

export interface ActivitySummary {
  days: number;
  totals: Record<EventType, number>;
  byDay: { day: string; call: number; form_submit: number; other: number }[];
  topCallPages: { label: string; count: number }[];
  callLocations: { label: string; count: number }[];
  topCtas: { label: string; count: number }[];
  formsByName: { label: string; count: number }[];
  businessHours: { open: number; afterHours: number };
}

const top = (m: Map<string, number>, n = 8) =>
  [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([label, count]) => ({ label, count }));

const bump = (m: Map<string, number>, k: string) => m.set(k || "(unknown)", (m.get(k || "(unknown)") ?? 0) + 1);

function isHoustonBusinessHours(iso: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", weekday: "short", hour: "numeric", hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const day = parts.find(p => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day)) return hour >= 8 && hour < 18;
  if (day === "Sat") return hour >= 8 && hour < 14;
  return false;
}

export async function summarizeActivity(kv: KV, days: number, now: Date): Promise<ActivitySummary> {
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(houstonDay(new Date(now.getTime() - i * 86_400_000)));
  const unique = [...new Set(dayList)];
  const results = await Promise.all(unique.map(d => kv.get<{ events: TrackedEvent[] }>(eventsKey(d))));

  const totals = Object.fromEntries(EVENT_TYPES.map(t => [t, 0])) as Record<EventType, number>;
  const callPages = new Map<string, number>();
  const callLocs = new Map<string, number>();
  const ctas = new Map<string, number>();
  const forms = new Map<string, number>();
  const hours = { open: 0, afterHours: 0 };

  const byDay = unique.map((day, i) => {
    const row = { day, call: 0, form_submit: 0, other: 0 };
    for (const ev of results[i]?.data?.events ?? []) {
      totals[ev.type] = (totals[ev.type] ?? 0) + 1;
      if (ev.type === "call") {
        row.call++;
        bump(callPages, ev.path);
        bump(callLocs, ev.location);
        if (isHoustonBusinessHours(ev.at)) hours.open++; else hours.afterHours++;
      } else if (ev.type === "form_submit") {
        row.form_submit++;
        bump(forms, ev.label);
      } else {
        row.other++;
        if (ev.type === "cta") bump(ctas, ev.label);
      }
    }
    return row;
  });

  return {
    days,
    totals,
    byDay,
    topCallPages: top(callPages),
    callLocations: top(callLocs),
    topCtas: top(ctas),
    formsByName: top(forms),
    businessHours: hours,
  };
}

/* ─── Admin auth ────────────────────────────────────────────────────── */

const enc = new TextEncoder();

async function hmacHex(secret: string, message: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/* ─── PIN storage (when ADMIN_PIN isn't set in Netlify) ─────────────
 * The PIN is chosen on /admin using a one-time setup key and stored in
 * Blobs as a salted PBKDF2 hash. Only the SHA-256 of the setup key is in
 * this (public) repo: the key is 100 random bits, so it can't be guessed
 * from the hash. The same key resets a forgotten PIN.
 */
export const SETUP_KEY_HASH = "c18547686b25e83ef6a101c19f6ecd0a917ef54971887654d9dbfc9bd56212d5";
export const AUTH_CONFIG_KEY = "auth/config";
const PBKDF2_ITERATIONS = 150_000;

export interface AuthConfig {
  pinHash: string;
  salt: string;
  iterations: number;
  sessionSecret: string;
  setAt: string;
}

const toHex = (buf: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");

const randomHex = (bytes: number) => toHex(crypto.getRandomValues(new Uint8Array(bytes)));

/** Setup keys are typed as XXXX-XXXX-…; ignore dashes, spaces and case. */
export const normalizeSetupKey = (key: string) => key.toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function isValidSetupKey(key: unknown, expectedHash = SETUP_KEY_HASH) {
  if (typeof key !== "string" || !key.trim()) return false;
  return safeEqual(await sha256Hex(normalizeSetupKey(key)), expectedHash);
}

export const isValidPin = (pin: unknown): pin is string => typeof pin === "string" && /^\d{4,12}$/.test(pin);

async function pbkdf2Hex(pin: string, saltHex: string, iterations: number) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g)!.map(h => parseInt(h, 16)));
  return toHex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** New PIN → new salt and new session secret (signs out every existing session). */
export async function createAuthConfig(pin: string, now: Date): Promise<AuthConfig> {
  const salt = randomHex(16);
  return {
    pinHash: await pbkdf2Hex(pin, salt, PBKDF2_ITERATIONS),
    salt,
    iterations: PBKDF2_ITERATIONS,
    sessionSecret: randomHex(32),
    setAt: now.toISOString(),
  };
}

export async function checkPin(config: AuthConfig, attempt: string) {
  return safeEqual(await pbkdf2Hex(attempt, config.salt, config.iterations), config.pinHash);
}

/** Length-independent constant-time string comparison. */
export function safeEqual(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export const SESSION_MS = 12 * 60 * 60 * 1000;

export async function signToken(secret: string, nowMs: number) {
  const exp = String(nowMs + SESSION_MS);
  return `${exp}.${await hmacHex(secret, exp)}`;
}

export async function verifyToken(secret: string, token: string, nowMs: number) {
  const [exp, sig] = token.split(".");
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < nowMs) return false;
  return safeEqual(sig, await hmacHex(secret, exp));
}

const LOCK_AFTER = 5;
const WINDOW_MS = 15 * 60 * 1000;
interface FailRecord { count: number; firstAt: number; lockedUntil: number }

const failKey = async (ip: string) => `auth/fails/${(await sha256Hex(ip || "unknown")).slice(0, 24)}`;

/** Returns ms remaining on a lockout, or 0. */
export async function lockRemaining(kv: KV, ip: string, nowMs: number) {
  const r = await kv.get<FailRecord>(await failKey(ip));
  return r?.data && r.data.lockedUntil > nowMs ? r.data.lockedUntil - nowMs : 0;
}

export async function recordFailedLogin(kv: KV, ip: string, nowMs: number) {
  const key = await failKey(ip);
  const prev = (await kv.get<FailRecord>(key))?.data;
  const rec: FailRecord = prev && nowMs - prev.firstAt < WINDOW_MS
    ? { ...prev, count: prev.count + 1 }
    : { count: 1, firstAt: nowMs, lockedUntil: 0 };
  if (rec.count >= LOCK_AFTER) rec.lockedUntil = nowMs + WINDOW_MS;
  await kv.set(key, rec);
  return LOCK_AFTER - rec.count;
}

export async function clearFailedLogins(kv: KV, ip: string) {
  await kv.delete(await failKey(ip));
}

/* ─── HTTP helpers ──────────────────────────────────────────────────── */

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/** Reject cross-site posts from other websites (requests without an Origin header are allowed). */
export function allowedOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "texastotalsecurity.com" || host.endsWith(".texastotalsecurity.com")
      || host.endsWith(".netlify.app") || host === "localhost" || host === "127.0.0.1";
  } catch {
    return false;
  }
}
