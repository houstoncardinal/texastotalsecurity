// Texas Total Security — Lead Manager (/admin)
//
// PIN-protected. All data lives server-side (Netlify Blobs) via
// /.netlify/functions/admin — nothing here is demo data.
//   Pipeline  drag leads between stages
//   Leads     searchable list of every lead
//   Analytics built-in tracking: live visitors, calls, form leads, quote
//             clicks, traffic sources, pages, cities, devices
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Activity, ArrowRight, BarChart3, CalendarClock, Clock, Compass, DollarSign, ExternalLink, Eye, Inbox, KanbanSquare,
  List, Loader2, LogOut, Mail, MapPin, MessageSquare, MousePointerClick, Phone, Plus, RefreshCw, Search,
  Shield, Target, Timer, Trash2, Users,
} from "lucide-react";
import { toast } from "sonner";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  STAGES, STAGE_META,
  type LiveData, type LiveItem, type Lead, type Stage, type TrafficSummary,
} from "@/lib/crmTypes";
import { isTrackingDisabledOnThisDevice, setTrackingDisabledOnThisDevice } from "@/lib/analytics";

/* ─── API ───────────────────────────────────────────────────────────── */

const API = "/.netlify/functions/admin";
const TOKEN_KEY = "tts_admin_token";

class AuthError extends Error {}

async function api<T>(token: string, action: string, init?: { body?: unknown; params?: Record<string, string> }): Promise<T> {
  const qs = new URLSearchParams({ action, ...(init?.params ?? {}) });
  const res = await fetch(`${API}?${qs}`, {
    method: init?.body !== undefined ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new AuthError(data.error || "Session expired");
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data as T;
}

/* ─── Formatting helpers ───────────────────────────────────────────── */

const money = (n: number | null | undefined) =>
  n == null ? "" : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

function timeAgo(iso: string) {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return days < 30 ? `${days}d ago` : new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** ISO → value for <input type="datetime-local"> in the browser's time zone. */
const toLocalInput = (iso: string) => {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const prettyKey = (k: string) =>
  k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ").replace(/^./, c => c.toUpperCase());

const telHref = (p: string) => `tel:${p.replace(/[^\d+]/g, "")}`;
const smsHref = (p: string) => `sms:${p.replace(/[^\d+]/g, "")}`;
const mapsHref = (lead: Lead) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([lead.address, lead.city, lead.zip].filter(Boolean).join(", "))}`;
const locationText = (lead: Lead) => [lead.address, lead.city, lead.zip].filter(Boolean).join(", ");

const isFollowUpDue = (lead: Lead) =>
  !!lead.followUpOn && lead.followUpOn <= todayLocal() && lead.stage !== "won" && lead.stage !== "lost";

/* ─── Shared UI bits ───────────────────────────────────────────────── */

function StageBadge({ stage }: { stage: Stage }) {
  const m = STAGE_META[stage];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${m.tint}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${m.dot}`} />
      {m.label}
    </span>
  );
}

function Stat({ label, value, sub, icon: Icon, alert }: { label: string; value: ReactNode; sub?: string; icon: typeof Phone; alert?: boolean }) {
  return (
    <div className={`rounded-xl border bg-white px-4 py-3 ${alert ? "border-red-200" : "border-gray-200"}`}>
      <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">
        <Icon className={`h-3.5 w-3.5 ${alert ? "text-red-600" : "text-gray-400"}`} /> {label}
      </div>
      <div className={`mt-1 text-2xl font-bold tracking-tight ${alert ? "text-red-700" : "text-gray-900"}`}>{value}</div>
      {sub && <div className="text-xs text-gray-500">{sub}</div>}
    </div>
  );
}

const inputCls =
  "w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-900/5";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-gray-500">{label}</span>
      {children}
    </label>
  );
}

/* ─── PIN gate ─────────────────────────────────────────────────────── */

const pinInputCls =
  "w-full rounded-xl border border-gray-200 px-4 py-3 text-center text-2xl font-semibold tracking-[0.5em] text-gray-900 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-900/5";

function PinGate({ onUnlock }: { onUnlock: (token: string) => void }) {
  // "loading" until we know whether a PIN exists; "setup" = first time or forgot PIN.
  const [mode, setMode] = useState<"loading" | "login" | "setup">("loading");
  const [canReset, setCanReset] = useState(true);
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [setupKey, setSetupKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`${API}?action=status`)
      .then(r => r.json())
      .then(d => { setCanReset(!d.managedByEnv); setMode(d.setupRequired ? "setup" : "login"); })
      .catch(() => setMode("login"));
  }, []);

  const post = async (action: string, body: unknown) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${API}?action=${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.token) {
        sessionStorage.setItem(TOKEN_KEY, data.token);
        onUnlock(data.token);
        return;
      }
      if (data.setupRequired) setMode("setup");
      setError(data.error || "Couldn't sign in. Try again.");
    } catch {
      setError("Can't reach the server. Check your connection.");
    } finally {
      setBusy(false);
    }
  };

  const login = async (e: FormEvent) => {
    e.preventDefault();
    if (pin.length < 4 || busy) return;
    await post("login", { pin });
    setPin("");
  };

  const setup = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (pin !== confirmPin) { setError("The two PINs don't match."); return; }
    await post("setup", { setupKey, pin });
  };

  const switchMode = (m: "login" | "setup") => { setMode(m); setError(""); setPin(""); setConfirmPin(""); };

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-sm rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm">
        <img src="/logo.png" alt="Texas Total Security" className="mx-auto h-16 w-16 object-contain" />
        <h1 className="mt-4 text-xl font-bold text-gray-900">Lead Manager</h1>

        {mode === "loading" && <Loader2 className="mx-auto mt-6 h-5 w-5 animate-spin text-gray-400" />}

        {mode === "login" && (
          <form onSubmit={login}>
            <p className="mt-1 text-sm text-gray-500">Enter your PIN to continue</p>
            <input
              autoFocus type="password" inputMode="numeric" autoComplete="current-password" maxLength={12}
              value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))}
              aria-label="PIN" className={`mt-6 ${pinInputCls}`}
            />
            {error && <p role="alert" className="mt-3 text-sm font-medium text-red-600">{error}</p>}
            <button type="submit" disabled={pin.length < 4 || busy}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-gray-900 py-3 text-sm font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-40">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />} Unlock
            </button>
            {canReset && (
              <button type="button" onClick={() => switchMode("setup")} className="mt-3 text-xs text-gray-500 hover:text-gray-800">
                Forgot PIN? Reset it with the setup key
              </button>
            )}
          </form>
        )}

        {mode === "setup" && (
          <form onSubmit={setup} className="text-left">
            <p className="mt-1 text-center text-sm text-gray-500">Set your admin PIN using the setup key.</p>
            <label className="mt-5 block">
              <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-gray-500">Setup key</span>
              <input autoFocus value={setupKey} onChange={e => setSetupKey(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
                autoComplete="off" autoCapitalize="characters" spellCheck={false} className={`${inputCls} font-mono uppercase`} />
            </label>
            <label className="mt-3 block">
              <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-gray-500">New PIN (4–12 digits)</span>
              <input type="password" inputMode="numeric" autoComplete="new-password" maxLength={12}
                value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))} className={pinInputCls} />
            </label>
            <label className="mt-3 block">
              <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-gray-500">Confirm PIN</span>
              <input type="password" inputMode="numeric" autoComplete="new-password" maxLength={12}
                value={confirmPin} onChange={e => setConfirmPin(e.target.value.replace(/\D/g, ""))} className={pinInputCls} />
            </label>
            {error && <p role="alert" className="mt-3 text-center text-sm font-medium text-red-600">{error}</p>}
            <button type="submit" disabled={busy || !setupKey.trim() || pin.length < 4 || confirmPin.length < 4}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-gray-900 py-3 text-sm font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-40">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />} Save PIN & open
            </button>
            <button type="button" onClick={() => switchMode("login")} className="mt-3 block w-full text-center text-xs text-gray-500 hover:text-gray-800">
              I already have a PIN
            </button>
          </form>
        )}

        <Link to="/" className="mt-4 inline-block text-xs text-gray-400 hover:text-gray-600">← Back to website</Link>
      </div>
    </div>
  );
}

/* ─── Lead card (pipeline) ─────────────────────────────────────────── */

function LeadCard({ lead, onOpen }: { lead: Lead; onOpen: () => void }) {
  const due = isFollowUpDue(lead);
  const stale = lead.stage === "new" && Date.now() - Date.parse(lead.createdAt) > 60 * 60 * 1000;
  return (
    <div
      draggable
      onDragStart={e => { e.dataTransfer.setData("text/plain", lead.id); e.dataTransfer.effectAllowed = "move"; }}
      onClick={onOpen}
      onKeyDown={e => { if (e.key === "Enter") onOpen(); }}
      role="button"
      tabIndex={0}
      className="cursor-grab rounded-lg border border-gray-200 bg-white p-3 text-left shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition hover:border-gray-300 hover:shadow-sm active:cursor-grabbing"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="truncate text-sm font-semibold text-gray-900">{lead.name}</p>
        <span className={`shrink-0 text-[11px] ${stale ? "font-semibold text-red-600" : "text-gray-400"}`}>{timeAgo(lead.createdAt)}</span>
      </div>
      {lead.service && <p className="mt-0.5 line-clamp-2 text-xs text-gray-600">{lead.service}</p>}
      {locationText(lead) && (
        <p className="mt-1 flex items-center gap-1 truncate text-xs text-gray-500">
          <MapPin className="h-3 w-3 shrink-0" /> <span className="truncate">{locationText(lead)}</span>
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-600">{lead.formLabel}</span>
        {lead.estimatedValue != null && (
          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">{money(lead.estimatedValue)}</span>
        )}
        {lead.assessmentAt && (
          <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700">Visit {fmtDateTime(lead.assessmentAt)}</span>
        )}
        {due && <span className="rounded bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-red-700">Follow up</span>}
      </div>
    </div>
  );
}

/* ─── Pipeline view ────────────────────────────────────────────────── */

function PipelineView({ leads, onOpen, onMove }: { leads: Lead[]; onOpen: (id: string) => void; onMove: (id: string, stage: Stage) => void }) {
  const [over, setOver] = useState<Stage | null>(null);
  return (
    <div className="-mx-4 overflow-x-auto px-4 pb-4 sm:-mx-6 sm:px-6">
      <div className="flex gap-3">
        {STAGES.map(stage => {
          const items = leads.filter(l => l.stage === stage);
          const value = items.reduce((s, l) => s + (l.estimatedValue ?? 0), 0);
          return (
            <section
              key={stage}
              aria-label={STAGE_META[stage].label}
              onDragOver={e => { e.preventDefault(); setOver(stage); }}
              onDragLeave={() => setOver(o => (o === stage ? null : o))}
              onDrop={e => {
                e.preventDefault();
                setOver(null);
                const id = e.dataTransfer.getData("text/plain");
                if (id) onMove(id, stage);
              }}
              className={`flex min-w-[80vw] flex-1 shrink-0 flex-col rounded-xl border p-2.5 transition-colors sm:min-w-[200px] ${
                over === stage ? "border-gray-400 bg-gray-100" : "border-gray-200 bg-gray-50/80"
              }`}
            >
              <header className="mb-2 px-1">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-900">
                    <span className={`h-2 w-2 rounded-full ${STAGE_META[stage].dot}`} />
                    {STAGE_META[stage].label}
                    <span className="rounded-full bg-white px-1.5 text-xs font-medium text-gray-500 ring-1 ring-gray-200">{items.length}</span>
                  </h3>
                  {value > 0 && <span className="text-xs font-medium text-gray-500">{money(value)}</span>}
                </div>
                <p className="mt-0.5 text-[11px] text-gray-400">{STAGE_META[stage].hint}</p>
              </header>
              <div className="flex min-h-[120px] flex-1 flex-col gap-2">
                {items.map(l => <LeadCard key={l.id} lead={l} onOpen={() => onOpen(l.id)} />)}
                {items.length === 0 && (
                  <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-gray-200 text-xs text-gray-400">
                    Drop leads here
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/* ─── Leads list view ──────────────────────────────────────────────── */

function LeadsView({ leads, onOpen, onMove }: { leads: Lead[]; onOpen: (id: string) => void; onMove: (id: string, stage: Stage) => void }) {
  const [q, setQ] = useState("");
  const [stage, setStage] = useState<Stage | "all">("all");
  const [form, setForm] = useState("all");

  const forms = useMemo(() => [...new Set(leads.map(l => l.formLabel))].sort(), [leads]);
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return leads.filter(l =>
      (stage === "all" || l.stage === stage) &&
      (form === "all" || l.formLabel === form) &&
      (!s || [l.name, l.phone, l.email, l.address, l.city, l.zip, l.service, l.company].join(" ").toLowerCase().includes(s)));
  }, [leads, q, stage, form]);

  return (
    <div>
      <div className="mb-3 flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search name, phone, email, address…" className={`${inputCls} pl-9`} />
        </div>
        <select value={stage} onChange={e => setStage(e.target.value as Stage | "all")} className={`${inputCls} sm:w-44`} aria-label="Filter by stage">
          <option value="all">All stages</option>
          {STAGES.map(s => <option key={s} value={s}>{STAGE_META[s].label}</option>)}
        </select>
        <select value={form} onChange={e => setForm(e.target.value)} className={`${inputCls} sm:w-52`} aria-label="Filter by source">
          <option value="all">All sources</option>
          {forms.map(f => <option key={f} value={f}>{f}</option>)}
        </select>
      </div>

      <p className="mb-2 text-xs text-gray-500">{filtered.length} of {leads.length} leads</p>

      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
        <table className="hidden w-full text-sm md:table">
          <thead className="border-b border-gray-200 bg-gray-50 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">
            <tr>
              <th className="px-4 py-2.5">Lead</th>
              <th className="px-4 py-2.5">Project</th>
              <th className="px-4 py-2.5">Location</th>
              <th className="px-4 py-2.5">Stage</th>
              <th className="px-4 py-2.5 text-right">Received</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {filtered.map(l => (
              <tr key={l.id} onClick={() => onOpen(l.id)} className="cursor-pointer hover:bg-gray-50">
                <td className="px-4 py-3">
                  <p className="font-semibold text-gray-900">{l.name}</p>
                  <p className="text-xs text-gray-500">{[l.phone, l.email].filter(Boolean).join(" · ")}</p>
                </td>
                <td className="max-w-[240px] px-4 py-3">
                  <p className="truncate text-gray-700">{l.service || "—"}</p>
                  <p className="text-xs text-gray-400">{l.formLabel}{l.attribution ? ` · via ${l.attribution.channel}` : ""}</p>
                </td>
                <td className="max-w-[220px] truncate px-4 py-3 text-gray-600">{locationText(l) || "—"}</td>
                <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                  <select
                    value={l.stage}
                    onChange={e => onMove(l.id, e.target.value as Stage)}
                    className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs font-medium"
                    aria-label={`Stage for ${l.name}`}
                  >
                    {STAGES.map(s => <option key={s} value={s}>{STAGE_META[s].label}</option>)}
                  </select>
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-gray-500">{timeAgo(l.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {/* Mobile list */}
        <ul className="divide-y divide-gray-100 md:hidden">
          {filtered.map(l => (
            <li key={l.id}>
              <button onClick={() => onOpen(l.id)} className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left">
                <div className="min-w-0">
                  <p className="truncate font-semibold text-gray-900">{l.name}</p>
                  <p className="truncate text-xs text-gray-500">{l.service || l.formLabel}</p>
                  <p className="truncate text-xs text-gray-400">{locationText(l)}</p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <StageBadge stage={l.stage} />
                  <span className="text-[11px] text-gray-400">{timeAgo(l.createdAt)}</span>
                </div>
              </button>
            </li>
          ))}
        </ul>

        {filtered.length === 0 && <p className="px-4 py-10 text-center text-sm text-gray-500">No leads match these filters.</p>}
      </div>
    </div>
  );
}

/* ─── Lead detail drawer ───────────────────────────────────────────── */

type Editable = Pick<Lead, "name" | "phone" | "email" | "company" | "address" | "city" | "zip" | "service" | "propertyType" | "timeline">;
const EDIT_FIELDS: { key: keyof Editable; label: string; type?: string }[] = [
  { key: "name", label: "Name" },
  { key: "phone", label: "Phone", type: "tel" },
  { key: "email", label: "Email", type: "email" },
  { key: "company", label: "Company / HOA" },
  { key: "address", label: "Address" },
  { key: "city", label: "City / Area" },
  { key: "zip", label: "ZIP" },
];
const PROJECT_FIELDS: { key: keyof Editable; label: string }[] = [
  { key: "service", label: "Service needed" },
  { key: "propertyType", label: "Property type" },
  { key: "timeline", label: "Timeline" },
];

function LeadDrawer({
  lead, onClose, onPatch, onDelete,
}: {
  lead: Lead | null;
  onClose: () => void;
  onPatch: (id: string, patch: Record<string, unknown>) => Promise<boolean>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<Editable | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!lead) return;
    setDraft({
      name: lead.name, phone: lead.phone, email: lead.email, company: lead.company,
      address: lead.address, city: lead.city, zip: lead.zip,
      service: lead.service, propertyType: lead.propertyType, timeline: lead.timeline,
    });
    setNote("");
    // Reset only when switching to a different lead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead?.id]);

  if (!lead || !draft) return null;

  const dirty = (Object.keys(draft) as (keyof Editable)[]).some(k => draft[k] !== lead[k]);
  const save = async () => {
    setSaving(true);
    if (await onPatch(lead.id, draft)) toast.success("Saved");
    setSaving(false);
  };
  const addNote = async () => {
    if (!note.trim()) return;
    if (await onPatch(lead.id, { addNote: note })) setNote("");
  };
  const details = Object.entries(lead.details);

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent side="right" className="w-full overflow-y-auto p-0 sm:max-w-xl">
        <SheetHeader className="space-y-1 border-b border-gray-200 px-5 pb-4 pt-5 text-left">
          <SheetTitle className="pr-8 text-xl">{lead.name}</SheetTitle>
          <SheetDescription>
            {lead.formLabel} · received {fmtDateTime(lead.createdAt)} ({timeAgo(lead.createdAt)})
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-6 px-5 py-5">
          {/* Stage */}
          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">Pipeline stage</p>
            <div className="grid grid-cols-3 gap-1.5">
              {STAGES.map(s => (
                <button
                  key={s}
                  onClick={() => onPatch(lead.id, { stage: s })}
                  aria-pressed={lead.stage === s}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-semibold transition ${
                    lead.stage === s ? STAGE_META[s].tint : "border-gray-200 bg-white text-gray-600 hover:border-gray-300"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${STAGE_META[s].dot}`} /> {STAGE_META[s].label}
                </button>
              ))}
            </div>
          </div>

          {/* Quick actions */}
          <div className="grid grid-cols-4 gap-2">
            {[
              { href: lead.phone ? telHref(lead.phone) : "", icon: Phone, label: "Call" },
              { href: lead.phone ? smsHref(lead.phone) : "", icon: MessageSquare, label: "Text" },
              { href: lead.email ? `mailto:${lead.email}` : "", icon: Mail, label: "Email" },
              { href: locationText(lead) ? mapsHref(lead) : "", icon: MapPin, label: "Map" },
            ].map(a => a.href ? (
              <a key={a.label} href={a.href} target={a.label === "Map" ? "_blank" : undefined} rel="noreferrer"
                className="flex flex-col items-center gap-1 rounded-lg border border-gray-200 py-2.5 text-xs font-semibold text-gray-800 hover:bg-gray-50">
                <a.icon className="h-4 w-4" /> {a.label}
              </a>
            ) : (
              <span key={a.label} className="flex flex-col items-center gap-1 rounded-lg border border-gray-100 py-2.5 text-xs font-semibold text-gray-300">
                <a.icon className="h-4 w-4" /> {a.label}
              </span>
            ))}
          </div>

          {/* How they found the site (built-in analytics) */}
          {lead.attribution && (
            <div className="rounded-lg border border-gray-200 px-3 py-3">
              <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                <Compass className="h-3.5 w-3.5" /> How they found you
              </p>
              <p className="text-sm text-gray-900">
                <span className="font-semibold">{lead.attribution.channel}</span>
                {lead.attribution.source && lead.attribution.source !== "(direct)" && <> · {lead.attribution.source}</>}
                {lead.attribution.campaign && <> · campaign “{lead.attribution.campaign}”</>}
              </p>
              <p className="mt-0.5 text-xs text-gray-500">
                {lead.attribution.visits <= 1 ? "First visit to the site" : `Visit #${lead.attribution.visits}`}
                {lead.attribution.visits > 1 && lead.attribution.firstSeen && (
                  <> · first came {new Date(lead.attribution.firstSeen).toLocaleDateString("en-US", { month: "short", day: "numeric" })} via {lead.attribution.firstChannel}</>
                )}
              </p>
              {lead.attribution.pages.length > 0 && (
                <ol className="mt-2 flex flex-wrap items-center gap-1 text-xs">
                  {lead.attribution.pages.map((pg, i) => (
                    <li key={`${pg}-${i}`} className="flex items-center gap-1">
                      {i > 0 && <ArrowRight className="h-3 w-3 text-gray-300" />}
                      <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-700">{pg === "/" ? "Home" : pg}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}

          {/* Scheduling & value */}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Site assessment">
              <input type="datetime-local" className={inputCls} value={toLocalInput(lead.assessmentAt)}
                onChange={e => onPatch(lead.id, { assessmentAt: e.target.value ? new Date(e.target.value).toISOString() : "" })} />
            </Field>
            <Field label="Follow up on">
              <input type="date" className={inputCls} value={lead.followUpOn}
                onChange={e => onPatch(lead.id, { followUpOn: e.target.value })} />
            </Field>
            <Field label="Est. value ($)">
              <input type="number" min={0} step={50} className={inputCls} defaultValue={lead.estimatedValue ?? ""}
                key={`${lead.id}-${lead.estimatedValue}`}
                onBlur={e => {
                  const v = e.target.value === "" ? null : Number(e.target.value);
                  if (v !== lead.estimatedValue) onPatch(lead.id, { estimatedValue: v });
                }} />
            </Field>
          </div>

          {/* Contact & location */}
          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">Contact & location</p>
            <div className="grid gap-3 sm:grid-cols-2">
              {EDIT_FIELDS.map(f => (
                <Field key={f.key} label={f.label}>
                  <input type={f.type ?? "text"} className={inputCls} value={draft[f.key]}
                    onChange={e => setDraft({ ...draft, [f.key]: e.target.value })} />
                </Field>
              ))}
            </div>
          </div>

          {/* Project */}
          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">Project</p>
            <div className="grid gap-3">
              {PROJECT_FIELDS.map(f => (
                <Field key={f.key} label={f.label}>
                  <input className={inputCls} value={draft[f.key]} onChange={e => setDraft({ ...draft, [f.key]: e.target.value })} />
                </Field>
              ))}
            </div>
            {details.length > 0 && (
              <dl className="mt-3 divide-y divide-gray-100 rounded-lg border border-gray-200">
                {details.map(([k, v]) => (
                  <div key={k} className="grid grid-cols-[38%_1fr] gap-3 px-3 py-2 text-sm">
                    <dt className="text-gray-500">{prettyKey(k)}</dt>
                    <dd className="whitespace-pre-wrap break-words text-gray-900">{v}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>

          {dirty && (
            <div className="sticky bottom-0 -mx-5 flex justify-end gap-2 border-t border-gray-200 bg-white px-5 py-3">
              <button onClick={() => setDraft({ ...draft, ...Object.fromEntries((Object.keys(draft) as (keyof Editable)[]).map(k => [k, lead[k]])) })}
                className="rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100">Discard</button>
              <button onClick={save} disabled={saving}
                className="flex items-center gap-2 rounded-lg bg-gray-900 px-4 py-2 text-sm font-semibold text-white hover:bg-gray-800 disabled:opacity-50">
                {saving && <Loader2 className="h-4 w-4 animate-spin" />} Save changes
              </button>
            </div>
          )}

          {/* Notes */}
          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">Notes</p>
            <div className="flex gap-2">
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="Call notes, gate code, quote details…"
                className={`${inputCls} resize-none`}
                onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) addNote(); }} />
              <button onClick={addNote} disabled={!note.trim()}
                className="shrink-0 self-end rounded-lg bg-gray-900 px-3 py-2 text-sm font-semibold text-white disabled:opacity-30">Add</button>
            </div>
            <ul className="mt-3 space-y-2">
              {[...lead.notes].reverse().map((n, i) => (
                <li key={`${n.at}-${i}`} className="rounded-lg bg-gray-50 px-3 py-2">
                  <p className="whitespace-pre-wrap text-sm text-gray-900">{n.text}</p>
                  <p className="mt-1 text-[11px] text-gray-400">{fmtDateTime(n.at)}</p>
                </li>
              ))}
            </ul>
          </div>

          {/* History & source */}
          <div className="rounded-lg border border-gray-200 px-3 py-3 text-xs text-gray-500">
            <p className="mb-1.5 font-semibold uppercase tracking-wider">History</p>
            <ul className="space-y-1">
              {[...lead.stageHistory].reverse().map((h, i) => (
                <li key={`${h.at}-${i}`}>
                  {fmtDateTime(h.at)} — {h.from ? `${STAGE_META[h.from].label} → ` : "Created as "}{STAGE_META[h.to].label}
                </li>
              ))}
            </ul>
            <p className="mt-3">
              Submitted from <span className="font-medium text-gray-700">{lead.sourcePage || "unknown page"}</span>
              {lead.referrer && <> · came from <span className="break-all">{lead.referrer}</span></>}
            </p>
          </div>

          <button
            onClick={async () => {
              if (window.confirm(`Delete ${lead.name}? This can't be undone.`)) await onDelete(lead.id);
            }}
            className="flex items-center gap-2 text-sm font-medium text-red-600 hover:text-red-700"
          >
            <Trash2 className="h-4 w-4" /> Delete lead
          </button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

/* ─── Add lead (phone-in, walk-in, referral) ───────────────────────── */

function AddLeadSheet({ open, onClose, onCreate }: { open: boolean; onClose: () => void; onCreate: (fields: Record<string, string>) => Promise<boolean> }) {
  const empty = { name: "", phone: "", email: "", address: "", city: "", serviceType: "", leadSource: "Phone call", notes: "" };
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setF(empty); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    if (await onCreate(f)) onClose();
    setBusy(false);
  };

  return (
    <Sheet open={open} onOpenChange={o => { if (!o) onClose(); }}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="text-left">
          <SheetTitle>Add a lead</SheetTitle>
          <SheetDescription>For calls, walk-ins, and referrals that didn't come through the website.</SheetDescription>
        </SheetHeader>
        <form onSubmit={submit} className="mt-5 space-y-3">
          <Field label="Name *"><input required className={inputCls} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Phone"><input type="tel" className={inputCls} value={f.phone} onChange={e => setF({ ...f, phone: e.target.value })} /></Field>
            <Field label="Email"><input type="email" className={inputCls} value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></Field>
          </div>
          <Field label="Address"><input className={inputCls} value={f.address} onChange={e => setF({ ...f, address: e.target.value })} /></Field>
          <Field label="City / Area"><input className={inputCls} value={f.city} onChange={e => setF({ ...f, city: e.target.value })} /></Field>
          <Field label="Service needed"><input className={inputCls} placeholder="e.g. 8 cameras + alarm takeover" value={f.serviceType} onChange={e => setF({ ...f, serviceType: e.target.value })} /></Field>
          <Field label="How they found us">
            <select className={inputCls} value={f.leadSource} onChange={e => setF({ ...f, leadSource: e.target.value })}>
              {["Phone call", "Google Business Profile", "Referral", "Walk-in", "Repeat customer", "Other"].map(o => <option key={o}>{o}</option>)}
            </select>
          </Field>
          <Field label="Notes"><textarea rows={3} className={`${inputCls} resize-none`} value={f.notes} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
          <p className="text-xs text-gray-500">A phone number or email is required.</p>
          <button type="submit" disabled={busy || !f.name.trim() || (!f.phone.trim() && !f.email.trim())}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-gray-900 py-2.5 text-sm font-semibold text-white disabled:opacity-40">
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} Add to pipeline
          </button>
        </form>
      </SheetContent>
    </Sheet>
  );
}

/* ─── Analytics (built-in) ─────────────────────────────────────────── */

const fmtNum = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtPct = (n: number) => `${Math.round(n * 100)}%`;
const fmtDuration = (s: number) => {
  if (!s) return "0s";
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return m ? `${m}m ${sec}s` : `${sec}s`;
};
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const pageLabel = (p: string) => (p === "/" ? "/ (home page)" : p);
const dayLabel = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const hourLabel = (h: number) => `${h % 12 || 12}${h < 12 ? "a" : "p"}`;

function vsPrevious(cur: number, prev: number, days: number) {
  const period = days === 1 ? "yesterday" : `previous ${days} days`;
  if (prev <= 0) return cur > 0 ? `New vs ${period}` : `Same as ${period}`;
  const c = Math.round(((cur - prev) / prev) * 100);
  if (c === 0) return `Same as ${period}`;
  return `${c > 0 ? "▲" : "▼"} ${Math.abs(c)}% vs ${period}`;
}

const CHANNEL_HINT: Record<string, string> = {
  "Organic Search": "Google, Bing & others (unpaid)",
  "Google Business Profile": "Your Google Maps / Business listing",
  "Direct": "Typed the address, bookmark, or app",
  "Referral": "Links on other websites",
  "Social": "Facebook, Nextdoor, Instagram…",
  "AI Assistants": "ChatGPT, Perplexity, Gemini…",
  "Google Ads": "Paid Google ads",
  "Microsoft Ads": "Paid Bing ads",
  "Paid Ads": "Other paid ads (UTM tagged)",
  "Email": "Email links",
  "Other Campaigns": "Tagged links (UTM)",
  "(unknown)": "Clicks recorded before visit tracking began",
};

function RankList({ title, rows, empty, format = fmtNum }: { title: string; rows: { label: string; count: number }[]; empty: string; format?: (n: number) => string }) {
  const max = Math.max(1, ...rows.map(r => r.count));
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <h3 className="mb-3 text-sm font-semibold text-gray-900">{title}</h3>
      {rows.length === 0 ? <p className="text-sm text-gray-400">{empty}</p> : (
        <ul className="space-y-2">
          {rows.map(r => (
            <li key={r.label}>
              <div className="flex justify-between gap-3 text-sm">
                <span className="truncate text-gray-700" title={r.label}>{r.label}</span>
                <span className="font-semibold tabular-nums text-gray-900">{format(r.count)}</span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-gray-100">
                <div className="h-1.5 rounded-full bg-gray-800" style={{ width: `${(r.count / max) * 100}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Single-series line chart with crosshair + readout (one axis, no legend). */
function LineChart({ title, points }: { title: string; points: { key: string; value: number; tip: string; axis: string }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = points.length;
  const max = Math.max(1, ...points.map(p => p.value));
  const x = (i: number) => (n <= 1 ? 50 : (i / (n - 1)) * 100);
  const y = (v: number) => 100 - (v / max) * 92;
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`).join(" ");
  const area = n ? `${line} L${x(n - 1)},100 L${x(0)},100 Z` : "";
  const pick = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setHover(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1)))));
  };
  const h = hover != null ? points[hover] : null;
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
        <p className="min-h-[1.25rem] text-right text-xs text-gray-500" aria-live="polite">{h ? h.tip : `Peak ${fmtNum(max)}`}</p>
      </div>
      <div className="relative h-44 touch-none" onPointerMove={pick} onPointerDown={pick} onPointerLeave={() => setHover(null)}>
        {[8, 54].map(top => <div key={top} className="absolute inset-x-0 border-t border-gray-100" style={{ top: `${top}%` }} />)}
        <div className="absolute inset-x-0 bottom-0 border-t border-gray-200" />
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden="true">
          <path d={area} fill="rgb(220 38 38 / 0.07)" />
          <path d={line} fill="none" stroke="rgb(220 38 38)" strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
          {hover != null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={100} stroke="rgb(156 163 175)" strokeWidth={1} strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
        </svg>
        {h && hover != null && (
          <div className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-red-600 shadow"
            style={{ left: `${x(hover)}%`, top: `${y(h.value)}%` }} />
        )}
      </div>
      <div className="mt-2 flex justify-between text-[11px] text-gray-400">
        <span>{n > 0 && points[0].axis}</span><span>{n > 0 && points[n - 1].axis}</span>
      </div>
      <table className="sr-only">
        <caption>{title}</caption>
        <tbody>{points.map(p => <tr key={p.key}><td>{p.tip}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

/** Single-series bar chart with per-bar hover readout. */
function BarChart({ title, bars, ticks, color = "bg-red-600", hoverColor = "bg-red-700", note }: {
  title: string; bars: { key: string; value: number; tip: string }[]; ticks: { at: number; label: string }[];
  color?: string; hoverColor?: string; note?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...bars.map(b => b.value));
  const n = bars.length;
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
        <p className="min-h-[1.25rem] text-right text-xs text-gray-500" aria-live="polite">
          {hover != null ? bars[hover].tip : note ?? `Peak ${fmtNum(max)}`}
        </p>
      </div>
      <div className="relative h-36">
        {[0.5, 1].map(f => <div key={f} className="absolute inset-x-0 border-t border-gray-100" style={{ bottom: `${f * 100}%` }} />)}
        <div className="absolute inset-0 flex items-end gap-[2px]" onMouseLeave={() => setHover(null)}>
          {bars.map((b, i) => (
            <div key={b.key} className="flex h-full flex-1 items-end" onMouseEnter={() => setHover(i)} onPointerDown={() => setHover(i)} title={b.tip}>
              <div className={`w-full rounded-t-[4px] ${hover === i ? hoverColor : color}`}
                style={{ height: b.value ? `${(b.value / max) * 100}%` : 0, minHeight: b.value ? 3 : 0 }} />
            </div>
          ))}
        </div>
      </div>
      <div className="relative mt-2 h-4 text-[11px] text-gray-400">
        {ticks.map(t => (
          <span key={t.at} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${((t.at + 0.5) / n) * 100}%` }}>{t.label}</span>
        ))}
      </div>
      <table className="sr-only"><caption>{title}</caption><tbody>{bars.map(b => <tr key={b.key}><td>{b.tip}</td></tr>)}</tbody></table>
    </div>
  );
}

const FEED_META: Record<LiveItem["k"], { icon: typeof Phone; text: (i: LiveItem) => string; hot?: boolean }> = {
  pv: { icon: Eye, text: i => `Viewed ${pageLabel(i.p)}` },
  call: { icon: Phone, text: i => `Tapped Call on ${pageLabel(i.p)}`, hot: true },
  form: { icon: Inbox, text: i => `Submitted ${i.l || "a form"}`, hot: true },
  cta: { icon: ArrowRight, text: i => `Clicked “${i.l || "quote button"}”` },
  email: { icon: Mail, text: () => "Clicked the email link" },
  dir: { icon: MapPin, text: () => "Opened directions" },
  en: { icon: Eye, text: i => `Read ${pageLabel(i.p)}` },
};

function LivePanel({ data }: { data: LiveData | null }) {
  return (
    <div className="grid gap-3 lg:grid-cols-3">
      <div className="rounded-xl border border-gray-200 bg-white p-4">
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
          On the site now
        </div>
        <div className="mt-1 text-4xl font-bold tracking-tight text-gray-900">{data ? fmtNum(data.activeNow) : "—"}</div>
        <p className="text-xs text-gray-500">{data ? `${fmtNum(data.last30)} in the last 30 minutes` : "Loading…"} · updates every 15s</p>
        {data && data.last30 > 0 && (
          <div className="mt-3 space-y-3 border-t border-gray-100 pt-3 text-sm">
            {data.pages.length > 0 && (
              <div>
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-gray-400">Viewing</p>
                <ul className="space-y-1">
                  {data.pages.slice(0, 4).map(r => (
                    <li key={r.label} className="flex justify-between gap-3"><span className="truncate text-gray-700">{pageLabel(r.label)}</span><span className="font-semibold tabular-nums">{r.count}</span></li>
                  ))}
                </ul>
              </div>
            )}
            {data.cities.length > 0 && (
              <div>
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-gray-400">From</p>
                <p className="text-gray-700">{data.cities.slice(0, 4).map(c => `${c.label} (${c.count})`).join(" · ")}</p>
              </div>
            )}
            {data.channels.length > 0 && (
              <div>
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-gray-400">Came from</p>
                <p className="text-gray-700">{data.channels.map(c => `${c.label} (${c.count})`).join(" · ")}</p>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-gray-200 bg-white p-4 lg:col-span-2">
        <h3 className="mb-3 text-sm font-semibold text-gray-900">Live activity <span className="font-normal text-gray-400">· last 30 minutes</span></h3>
        {!data ? <Loader2 className="h-5 w-5 animate-spin text-gray-300" /> : data.feed.length === 0 ? (
          <p className="py-6 text-center text-sm text-gray-400">No one on the site right now. Activity appears here as it happens.</p>
        ) : (
          <ul className="max-h-[300px] divide-y divide-gray-100 overflow-y-auto pr-1">
            {data.feed.map((i, n) => {
              const meta = FEED_META[i.k];
              return (
                <li key={`${i.t}-${n}`} className={`flex items-start gap-3 py-2 ${meta.hot ? "-mx-2 rounded-lg bg-red-50 px-2" : ""}`}>
                  <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${meta.hot ? "bg-red-600 text-white" : "bg-gray-100 text-gray-500"}`}>
                    <meta.icon className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-gray-900">{meta.text(i)}</p>
                    <p className="truncate text-xs text-gray-500">
                      {[i.who ? `Visitor ${i.who}` : "", i.city, i.nv ? "first visit" : "", i.ch ? `from ${i.ch}` : ""].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <span className="shrink-0 text-[11px] text-gray-400">{timeAgo(new Date(i.t).toISOString())}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

const RANGES = [{ days: 1, label: "Today" }, { days: 7, label: "7 days" }, { days: 30, label: "30 days" }, { days: 90, label: "90 days" }];

function AnalyticsView({ token, onAuthError }: { token: string; onAuthError: () => void }) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<TrafficSummary | null>(null);
  const [liveData, setLiveData] = useState<LiveData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [countMe, setCountMe] = useState(() => !isTrackingDisabledOnThisDevice());

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      setData(await api<TrafficSummary>(token, "analytics", { params: { days: String(days) } }));
      setError("");
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
      else setError(e instanceof Error ? e.message : "Couldn't load analytics");
    } finally {
      setLoading(false);
    }
  }, [token, days, onAuthError]);

  useEffect(() => {
    setData(null);
    load();
    const id = window.setInterval(() => { if (document.visibilityState === "visible") load(true); }, days === 1 ? 60_000 : 300_000);
    return () => window.clearInterval(id);
  }, [load, days]);

  useEffect(() => {
    let live = true;
    const tick = () => api<LiveData>(token, "live")
      .then(d => { if (live) setLiveData(d); })
      .catch(e => { if (e instanceof AuthError) onAuthError(); });
    tick();
    const id = window.setInterval(() => { if (document.visibilityState === "visible") tick(); }, 15_000);
    return () => { live = false; window.clearInterval(id); };
  }, [token, onAuthError]);

  const t = data?.totals;
  const p = data?.previous;
  // Charts start on the day tracking began, not weeks of empty zeros.
  const chartDays = data ? data.byDay.filter(d => d.day >= data.trackingSince) : [];
  const peakCallHour = data ? data.callHours.indexOf(Math.max(...data.callHours)) : -1;
  const callsByHourNote = data && t && t.calls > 0
    ? `Most call taps ${hourLabel(peakCallHour)}–${hourLabel((peakCallHour + 1) % 24)} · ${fmtPct(t.callsAfterHours / t.calls)} after hours`
    : undefined;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-gray-500">Built-in website analytics · {data ? `updated ${timeAgo(data.generatedAt)}` : "loading…"}</p>
        <div className="flex items-center gap-2">
          <button onClick={() => load()} disabled={loading} title="Refresh"
            className="rounded-lg p-2 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-40">
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </button>
          <div className="flex rounded-lg border border-gray-200 bg-white p-0.5" role="group" aria-label="Date range">
            {RANGES.map(r => (
              <button key={r.days} onClick={() => setDays(r.days)} aria-pressed={days === r.days}
                className={`rounded-md px-2.5 py-1 text-xs font-semibold sm:px-3 ${days === r.days ? "bg-gray-900 text-white" : "text-gray-600 hover:text-gray-900"}`}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <LivePanel data={liveData} />

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error} <button onClick={() => load()} className="ml-2 font-semibold underline">Try again</button>
        </div>
      )}

      {!data || !t || !p ? (!error && <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>) : (
        <>
          <div>
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-gray-500">Calls &amp; leads</h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat icon={Phone} label="Call taps" value={fmtNum(t.calls)} sub={vsPrevious(t.calls, p.calls, days)} />
              <Stat icon={Inbox} label="Form leads" value={fmtNum(t.forms)} sub={vsPrevious(t.forms, p.forms, days)} />
              <Stat icon={MousePointerClick} label="Quote button clicks" value={fmtNum(t.ctas)} sub={vsPrevious(t.ctas, p.ctas, days)} />
              <Stat icon={Target} label="Visits that called or wrote" value={fmtPct(t.conversionRate)} sub={`${fmtNum(t.emails)} email · ${fmtNum(t.directions)} directions clicks`} />
            </div>
          </div>

          <div>
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-gray-500">Visitors</h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat icon={Users} label="Visitors" value={fmtNum(t.visitors)} sub={`${fmtNum(t.newVisitors)} new · ${vsPrevious(t.visitors, p.visitors, days)}`} />
              <Stat icon={Activity} label="Visits" value={fmtNum(t.sessions)} sub={vsPrevious(t.sessions, p.sessions, days)} />
              <Stat icon={Eye} label="Page views" value={fmtNum(t.pageviews)} sub={`${t.pagesPerSession.toFixed(1)} pages per visit`} />
              <Stat icon={Timer} label="Engaged visits" value={fmtPct(t.engagedRate)} sub={`Avg. visit ${fmtDuration(t.avgSessionSec)}`} />
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            {days === 1 ? (
              <BarChart title="Visits by hour today" color="bg-gray-800" hoverColor="bg-gray-950"
                bars={data.hours.map((v, h) => ({ key: String(h), value: v, tip: `${hourLabel(h)}–${hourLabel((h + 1) % 24)}: ${fmtNum(v)} visit${v === 1 ? "" : "s"}` }))}
                ticks={[0, 6, 12, 18].map(h => ({ at: h, label: hourLabel(h) }))} />
            ) : (
              <LineChart title="Visitors per day"
                points={chartDays.map(d => ({ key: d.day, value: d.visitors, axis: dayLabel(d.day), tip: `${dayLabel(d.day)}: ${fmtNum(d.visitors)} visitor${d.visitors === 1 ? "" : "s"}, ${fmtNum(d.pageviews)} page views` }))} />
            )}
            {days === 1 ? (
              <BarChart title="Call taps by hour today" note={callsByHourNote}
                bars={data.callHours.map((v, h) => ({ key: String(h), value: v, tip: `${hourLabel(h)}–${hourLabel((h + 1) % 24)}: ${fmtNum(v)} call tap${v === 1 ? "" : "s"}` }))}
                ticks={[0, 6, 12, 18].map(h => ({ at: h, label: hourLabel(h) }))} />
            ) : (
              <BarChart title="Call taps + form leads per day"
                bars={chartDays.map(d => ({ key: d.day, value: d.calls + d.forms, tip: `${dayLabel(d.day)}: ${d.calls} call tap${d.calls === 1 ? "" : "s"}, ${d.forms} form lead${d.forms === 1 ? "" : "s"}` }))}
                ticks={[...new Set([0, chartDays.length - 1])].map(i => ({ at: i, label: dayLabel(chartDays[i].day) }))} />
            )}
          </div>

          <div className="rounded-xl border border-gray-200 bg-white">
            <div className="px-4 pb-2 pt-4">
              <h3 className="text-sm font-semibold text-gray-900">Where visits, calls and leads come from</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead className="border-y border-gray-100 bg-gray-50 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                  <tr>
                    <th className="px-4 py-2">Source</th>
                    <th className="px-3 py-2 text-right">Visits</th>
                    <th className="px-3 py-2 text-right">Engaged</th>
                    <th className="px-3 py-2 text-right">Call taps</th>
                    <th className="px-3 py-2 text-right">Form leads</th>
                    <th className="px-3 py-2 text-right">Quote clicks</th>
                    <th className="px-4 py-2 text-right">Called / wrote</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {data.channels.length === 0 && <tr><td colSpan={7} className="px-4 py-6 text-center text-gray-400">No visits yet.</td></tr>}
                  {data.channels.map(c => (
                    <tr key={c.label}>
                      <td className="px-4 py-2.5">
                        <p className="font-medium text-gray-900">{c.label}</p>
                        {CHANNEL_HINT[c.label] && <p className="text-xs text-gray-400">{CHANNEL_HINT[c.label]}</p>}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{fmtNum(c.sessions)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-gray-600">{c.sessions ? fmtPct(c.engagedRate) : "—"}</td>
                      <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{fmtNum(c.calls)}</td>
                      <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{fmtNum(c.forms)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{fmtNum(c.ctas)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-gray-600">{c.sessions ? fmtPct(c.convRate) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <div className="rounded-xl border border-gray-200 bg-white lg:col-span-2">
              <h3 className="px-4 pb-2 pt-4 text-sm font-semibold text-gray-900">Pages</h3>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-sm">
                  <thead className="border-y border-gray-100 bg-gray-50 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                    <tr>
                      <th className="px-4 py-2">Page</th>
                      <th className="px-3 py-2 text-right">Views</th>
                      <th className="px-3 py-2 text-right">Avg. time</th>
                      <th className="px-4 py-2 text-right">Avg. scrolled</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {data.pages.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-center text-gray-400">No page views yet.</td></tr>}
                    {data.pages.map(pg => (
                      <tr key={pg.label}>
                        <td className="max-w-[360px] px-4 py-2.5">
                          <p className="truncate font-medium text-gray-900">{pageLabel(pg.label)}</p>
                          {pg.title && <p className="truncate text-xs text-gray-400">{pg.title}</p>}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">{fmtNum(pg.views)}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-gray-600">{fmtDuration(pg.avgSec)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-gray-600">{pg.avgScroll ? `${Math.round(pg.avgScroll)}%` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <RankList title="Pages people land on first" rows={data.landing.map(l => ({ label: `${pageLabel(l.label)}${l.conv ? ` · ${l.conv} called/wrote` : ""}`, count: l.sessions }))} empty="No visits yet." />
            <RankList title="Pages where people tap Call" rows={data.callPages.map(r => ({ ...r, label: pageLabel(r.label) }))} empty="No call taps yet." />
            <RankList title="Where on the page they tap Call" rows={data.callLocations} empty="No call taps yet." />
            <RankList title="Quote buttons clicked" rows={data.ctas} empty="No quote button clicks yet." />
            <RankList title="Forms submitted" rows={data.forms} empty="No form leads yet." />
            <RankList title="Websites & sources that sent visitors" rows={data.sources} empty="No visits yet." />
            {data.campaigns.length > 0 && <RankList title="Campaigns (UTM tagged links)" rows={data.campaigns} empty="" />}
            <RankList title="Visitor cities" rows={data.cities} empty="No visitors yet." />
            <RankList title="Devices" rows={data.devices.map(d => ({ ...d, label: titleCase(d.label) }))} empty="No visitors yet." />
            <RankList title="Browsers" rows={data.browsers} empty="No visitors yet." />
            <RankList title="Operating systems" rows={data.os} empty="No visitors yet." />
            {days !== 1 && (
              <BarChart title="Busiest hours (visits)" color="bg-gray-800" hoverColor="bg-gray-950" note={callsByHourNote}
                bars={data.hours.map((v, h) => ({ key: String(h), value: v, tip: `${hourLabel(h)}–${hourLabel((h + 1) % 24)}: ${fmtNum(v)} visit${v === 1 ? "" : "s"}, ${data.callHours[h]} call tap${data.callHours[h] === 1 ? "" : "s"}` }))}
                ticks={[0, 6, 12, 18].map(h => ({ at: h, label: hourLabel(h) }))} />
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-xl border border-gray-200 bg-white px-4 py-3 text-xs text-gray-500 sm:flex-row sm:items-center sm:justify-between">
            <p>
              Counting since {dayLabel(data.trackingSince)} · anonymous, no cookies · bots filtered out · Houston time.
              Call taps are taps on the phone number, not completed calls.
            </p>
            <label className="flex shrink-0 cursor-pointer items-center gap-2 font-medium text-gray-700">
              <input type="checkbox" className="h-4 w-4 accent-gray-900" checked={countMe}
                onChange={e => { setCountMe(e.target.checked); setTrackingDisabledOnThisDevice(!e.target.checked); }} />
              Count my own visits on this device
            </label>
          </div>
        </>
      )}
    </div>
  );
}

/* ─── App shell ────────────────────────────────────────────────────── */

type Tab = "pipeline" | "leads" | "analytics";

function AdminApp({ token, onSignOut }: { token: string; onSignOut: () => void }) {
  const [tab, setTab] = useState<Tab>("pipeline");
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const knownIds = useRef<Set<string> | null>(null);

  const handleError = useCallback((e: unknown) => {
    if (e instanceof AuthError) { toast.error(e.message); onSignOut(); return; }
    toast.error(e instanceof Error ? e.message : "Something went wrong");
  }, [onSignOut]);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const { leads: list } = await api<{ leads: Lead[] }>(token, "leads");
      if (knownIds.current) {
        const fresh = list.filter(l => !knownIds.current!.has(l.id));
        if (fresh.length) toast.success(`${fresh.length} new lead${fresh.length > 1 ? "s" : ""}: ${fresh.map(l => l.name).join(", ")}`);
      }
      knownIds.current = new Set(list.map(l => l.id));
      setLeads(list);
      setError("");
    } catch (e) {
      if (e instanceof AuthError) handleError(e);
      else setError(e instanceof Error ? e.message : "Couldn't load leads");
    } finally {
      setLoading(false);
    }
  }, [token, handleError]);

  useEffect(() => {
    load();
    const id = window.setInterval(() => { if (document.visibilityState === "visible") load(true); }, 60_000);
    return () => window.clearInterval(id);
  }, [load]);

  const patch = useCallback(async (id: string, p: Record<string, unknown>) => {
    const before = leads;
    // Optimistic update for stage moves so drag-and-drop feels instant.
    if (typeof p.stage === "string") setLeads(ls => ls?.map(l => (l.id === id ? { ...l, stage: p.stage as Stage } : l)) ?? ls);
    try {
      const { lead } = await api<{ lead: Lead }>(token, "update", { body: { id, patch: p } });
      setLeads(ls => ls?.map(l => (l.id === id ? lead : l)) ?? ls);
      return true;
    } catch (e) {
      setLeads(before);
      handleError(e);
      return false;
    }
  }, [token, leads, handleError]);

  const move = useCallback((id: string, stage: Stage) => {
    const lead = leads?.find(l => l.id === id);
    if (lead && lead.stage !== stage) patch(id, { stage });
  }, [leads, patch]);

  const create = async (fields: Record<string, string>) => {
    try {
      const { lead } = await api<{ lead: Lead }>(token, "create", { body: { fields } });
      knownIds.current?.add(lead.id);
      setLeads(ls => [lead, ...(ls ?? [])]);
      toast.success(`${lead.name} added`);
      return true;
    } catch (e) {
      handleError(e);
      return false;
    }
  };

  const remove = async (id: string) => {
    try {
      await api(token, "delete", { body: { id } });
      setLeads(ls => ls?.filter(l => l.id !== id) ?? ls);
      setOpenId(null);
      toast.success("Lead deleted");
    } catch (e) {
      handleError(e);
    }
  };

  const all = leads ?? [];
  const open = all.filter(l => l.stage !== "won" && l.stage !== "lost");
  const newCount = all.filter(l => l.stage === "new").length;
  const due = all.filter(isFollowUpDue).length;
  const weekAhead = Date.now() + 7 * 86_400_000;
  const visits = all.filter(l => l.assessmentAt && Date.parse(l.assessmentAt) >= Date.now() - 3_600_000 && Date.parse(l.assessmentAt) <= weekAhead).length;
  const pipelineValue = open.reduce((s, l) => s + (l.estimatedValue ?? 0), 0);
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const wonAt = (l: Lead) => [...l.stageHistory].reverse().find(h => h.to === "won")?.at ?? l.updatedAt;
  const wonThisMonth = all.filter(l => l.stage === "won" && Date.parse(wonAt(l)) >= monthStart);

  const tabs: { id: Tab; label: string; icon: typeof List }[] = [
    { id: "pipeline", label: "Pipeline", icon: KanbanSquare },
    { id: "leads", label: "Leads", icon: List },
    { id: "analytics", label: "Analytics", icon: BarChart3 },
  ];

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="sticky top-0 z-30 border-b border-gray-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] items-center gap-3 px-4 py-3 sm:px-6">
          <img src="/logo.png" alt="" className="h-9 w-9 object-contain" />
          <div className="mr-auto leading-tight">
            <p className="text-sm font-bold text-gray-900">Texas Total Security</p>
            <p className="text-[11px] text-gray-500">Lead Manager</p>
          </div>
          <button onClick={() => load()} disabled={loading} title="Refresh"
            className="rounded-lg p-2 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:opacity-40">
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </button>
          <button onClick={() => setAdding(true)} aria-label="Add lead"
            className="flex items-center gap-1.5 rounded-lg bg-gray-900 px-3 py-2 text-sm font-semibold text-white hover:bg-gray-800">
            <Plus className="h-4 w-4" /> <span className="hidden sm:inline">Add lead</span>
          </button>
          <button onClick={onSignOut} title="Sign out" className="rounded-lg p-2 text-gray-500 hover:bg-gray-100 hover:text-gray-900">
            <LogOut className="h-4 w-4" />
          </button>
        </div>
        <nav className="mx-auto flex max-w-[1600px] gap-1 overflow-x-auto whitespace-nowrap px-4 sm:px-6" aria-label="Admin sections">
          {tabs.map(t => (
            <button key={t.id} onClick={() => setTab(t.id)} aria-current={tab === t.id ? "page" : undefined}
              className={`flex items-center gap-1.5 border-b-2 px-3 pb-2.5 pt-1 text-sm font-semibold transition-colors ${
                tab === t.id ? "border-red-600 text-gray-900" : "border-transparent text-gray-500 hover:text-gray-900"
              }`}>
              <t.icon className="h-4 w-4" /> {t.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-[1600px] px-4 py-5 sm:px-6">
        {(tab === "pipeline" || tab === "leads") && (
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat icon={Inbox} label="New — call back" value={newCount} alert={newCount > 0} sub="Not contacted yet" />
            <Stat icon={Clock} label="Follow-ups due" value={due} alert={due > 0} sub="Today or overdue" />
            <Stat icon={CalendarClock} label="Visits this week" value={visits} sub="Site assessments" />
            <Stat icon={DollarSign} label="Open pipeline" value={money(pipelineValue) || "$0"} sub={`${open.length} active leads`} />
            <div className="col-span-2 lg:col-span-1">
              <Stat icon={Shield} label="Won this month" value={wonThisMonth.length}
                sub={money(wonThisMonth.reduce((s, l) => s + (l.estimatedValue ?? 0), 0)) || "Log values to track revenue"} />
            </div>
          </div>
        )}

        {error && (tab === "pipeline" || tab === "leads") && (
          <div className="mb-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            {error} <button onClick={() => load()} className="ml-2 font-semibold underline">Try again</button>
          </div>
        )}

        {tab === "analytics" ? (
          <AnalyticsView token={token} onAuthError={onSignOut} />
        ) : leads === null ? (
          <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
        ) : leads.length === 0 ? (
          <div className="rounded-xl border border-dashed border-gray-300 bg-white px-6 py-16 text-center">
            <Inbox className="mx-auto h-8 w-8 text-gray-300" />
            <p className="mt-3 font-semibold text-gray-900">No leads yet</p>
            <p className="mx-auto mt-1 max-w-sm text-sm text-gray-500">
              Every form on the website lands here automatically. You can also add phone-in leads with “Add lead.”
            </p>
          </div>
        ) : tab === "pipeline" ? (
          <PipelineView leads={leads} onOpen={setOpenId} onMove={move} />
        ) : (
          <LeadsView leads={leads} onOpen={setOpenId} onMove={move} />
        )}
      </main>

      <LeadDrawer lead={all.find(l => l.id === openId) ?? null} onClose={() => setOpenId(null)} onPatch={patch} onDelete={remove} />
      <AddLeadSheet open={adding} onClose={() => setAdding(false)} onCreate={create} />

      <footer className="mx-auto max-w-[1600px] px-4 pb-6 text-xs text-gray-400 sm:px-6">
        <a href="/" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-gray-600">
          View website <ExternalLink className="h-3 w-3" />
        </a>
      </footer>
    </div>
  );
}

export default function AdminDashboard() {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem(TOKEN_KEY));

  // Keep the admin out of search results.
  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    document.title = "Lead Manager | Texas Total Security";
    return () => { meta.remove(); };
  }, []);

  // The first time someone signs in on a device, stop counting that device's
  // visits so the owner's own browsing doesn't inflate the numbers.
  // (Can be switched back on at the bottom of the Analytics tab.)
  useEffect(() => {
    if (!token) return;
    try {
      if (!localStorage.getItem("tts_notrack_set")) {
        setTrackingDisabledOnThisDevice(true);
        localStorage.setItem("tts_notrack_set", "1");
      }
    } catch { /* ignore */ }
  }, [token]);

  const signOut = useCallback(() => {
    sessionStorage.removeItem(TOKEN_KEY);
    setToken(null);
  }, []);

  return token ? <AdminApp token={token} onSignOut={signOut} /> : <PinGate onUnlock={setToken} />;
}
