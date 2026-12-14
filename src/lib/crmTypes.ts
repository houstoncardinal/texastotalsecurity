// Browser-side copy of the CRM types (source of truth: netlify/lib/crm.mts).

export const STAGES = ["new", "contacted", "assessment", "proposal", "won", "lost"] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_META: Record<Stage, { label: string; hint: string; dot: string; tint: string }> = {
  new:        { label: "New",             hint: "Call back fast — speed wins the job", dot: "bg-red-600",     tint: "bg-red-50 text-red-700 border-red-200" },
  contacted:  { label: "Contacted",       hint: "Reached them, qualifying the need",   dot: "bg-amber-500",   tint: "bg-amber-50 text-amber-800 border-amber-200" },
  assessment: { label: "Site Assessment", hint: "Onsite visit scheduled or done",      dot: "bg-sky-600",     tint: "bg-sky-50 text-sky-800 border-sky-200" },
  proposal:   { label: "Proposal Sent",   hint: "Quote out, waiting on decision",      dot: "bg-violet-600",  tint: "bg-violet-50 text-violet-800 border-violet-200" },
  won:        { label: "Won",             hint: "Sold — schedule the install",         dot: "bg-emerald-600", tint: "bg-emerald-50 text-emerald-800 border-emerald-200" },
  lost:       { label: "Lost",            hint: "Didn't move forward",                 dot: "bg-gray-400",    tint: "bg-gray-100 text-gray-600 border-gray-200" },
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
  details: Record<string, string>;
  assessmentAt: string;
  estimatedValue: number | null;
  followUpOn: string;
  notes: LeadNote[];
  stageHistory: StageChange[];
}

export interface ActivitySummary {
  days: number;
  totals: Record<"call" | "email" | "directions" | "cta" | "form_submit", number>;
  byDay: { day: string; call: number; form_submit: number; other: number }[];
  topCallPages: { label: string; count: number }[];
  callLocations: { label: string; count: number }[];
  topCtas: { label: string; count: number }[];
  formsByName: { label: string; count: number }[];
  businessHours: { open: number; afterHours: number };
}
