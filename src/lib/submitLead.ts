// Every website form submits through here.
//  1. Saves the lead to the admin pipeline (/.netlify/functions/lead) — primary.
//  2. Also posts to Netlify Forms — backup + existing email notifications.
// Resolves true if either one succeeded, so the visitor only sees an error
// when the request truly failed.
import { PHONE_DISPLAY, getVisitInfo } from "./analytics";

export const LEAD_ERROR_MESSAGE =
  `Sorry, your request didn't go through. Please try again or call us at ${PHONE_DISPLAY}.`;

export async function submitLead(
  form: string,
  fields: Record<string, string> | URLSearchParams,
): Promise<boolean> {
  const data: Record<string, string> = {};
  const entries = fields instanceof URLSearchParams ? [...fields.entries()] : Object.entries(fields);
  for (const [k, v] of entries) {
    if (k === "form-name") continue;
    data[k] = v == null ? "" : String(v);
  }

  // Local dev has no Netlify backend; don't block testing the UI.
  if (import.meta.env.DEV) {
    console.info(`[submitLead] dev mode — not sent: ${form}`, data);
    return true;
  }

  const toAdmin = fetch("/.netlify/functions/lead", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      form,
      fields: data,
      page: window.location.pathname,
      referrer: document.referrer,
      visit: getVisitInfo(), // how they found the site + pages viewed (built-in analytics)
    }),
  }).then(r => r.ok).catch(() => false);

  const toNetlifyForms = fetch("/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ "form-name": form, "bot-field": "", ...data }).toString(),
  }).then(r => r.ok).catch(() => false);

  const [savedToAdmin, savedToForms] = await Promise.all([toAdmin, toNetlifyForms]);
  const ok = savedToAdmin || savedToForms;

  if (ok) {
    try {
      window.gtag?.("event", "generate_lead", { form_name: form, page_path: window.location.pathname });
      window.hj?.("event", "generate_lead");
    } catch { /* ignore */ }
  }
  return ok;
}
