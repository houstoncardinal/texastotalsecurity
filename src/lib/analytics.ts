// Click tracking for the things that turn visitors into customers.
//
// One delegated listener classifies every click:
//   call        tel: links                       (GA4: phone_call_click)
//   email       mailto: links                    (GA4: email_click)
//   directions  Google Maps links                (GA4: directions_click)
//   cta         links to lead pages (below), or any element with
//               data-track-cta="Label"            (GA4: cta_click)
// Each is sent to GA4, Hotjar, and the admin dashboard (/admin → Activity).
// Form submissions are recorded server-side when the lead is saved.
//
// To name where a click happened, add data-call-location="some_name" to the
// element or a parent. Otherwise it's inferred (header / footer / section).

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    hj?: (...args: unknown[]) => void;
  }
}

export const PHONE_DISPLAY = "(713) 387-9937";
export const PHONE_HREF = "tel:7133879937";

type ClickType = "call" | "email" | "directions" | "cta";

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

const GA_EVENT: Record<ClickType, string> = {
  call: "phone_call_click",
  email: "email_click",
  directions: "directions_click",
  cta: "cta_click",
};

/** Office hours in Houston time (matches COMPANY.hours in seo.ts). */
function isBusinessHours(now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const day = parts.find(p => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day)) return hour >= 8 && hour < 18;
  if (day === "Sat") return hour >= 8 && hour < 14;
  return false;
}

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

function classify(el: Element): { type: ClickType; label: string } | null {
  const explicit = el.closest<HTMLElement>("[data-track-cta]");
  if (explicit) return { type: "cta", label: explicit.dataset.trackCta || "CTA" };

  const a = el.closest<HTMLAnchorElement>("a[href]");
  if (!a) return null;
  const href = a.getAttribute("href") ?? "";
  if (href.startsWith("tel:")) return { type: "call", label: href.slice(4) };
  if (href.startsWith("mailto:")) return { type: "email", label: href.slice(7) };
  if (/google\.[a-z.]+\/maps|maps\.app\.goo\.gl|maps\.google\./i.test(href)) return { type: "directions", label: "Google Maps" };
  try {
    const url = new URL(href, window.location.origin);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (url.origin === window.location.origin && CTA_ROUTES[path]) return { type: "cta", label: CTA_ROUTES[path] };
  } catch { /* ignore malformed hrefs */ }
  return null;
}

const shouldSendToAdmin = () => {
  const { hostname, pathname } = window.location;
  return hostname !== "localhost" && hostname !== "127.0.0.1" && !pathname.startsWith("/admin");
};

function sendToAdmin(payload: Record<string, string>) {
  if (!shouldSendToAdmin()) return;
  const body = JSON.stringify(payload);
  try {
    // sendBeacon survives the page switching to the phone dialer / navigating away.
    if (navigator.sendBeacon?.("/.netlify/functions/track", new Blob([body], { type: "text/plain" }))) return;
  } catch { /* fall through */ }
  fetch("/.netlify/functions/track", { method: "POST", body, keepalive: true }).catch(() => {});
}

export function trackClick(el: Element) {
  const hit = classify(el);
  if (!hit) return;
  const target = (el.closest("a, button, [data-track-cta]") ?? el) as HTMLElement;
  const location = inferLocation(target);
  const path = window.location.pathname;
  const linkText = (target.innerText || target.textContent || "").replace(/\s+/g, " ").trim().slice(0, 100);

  // Tracking must never block the call or navigation.
  try {
    window.gtag?.("event", GA_EVENT[hit.type], {
      call_location: location,
      link_label: hit.label,
      link_text: linkText,
      page_path: path,
      business_hours: isBusinessHours() ? "open" : "after_hours",
      device_type: window.matchMedia("(pointer: coarse)").matches ? "touch" : "desktop",
      transport_type: "beacon",
    });
  } catch { /* ignore */ }
  try { window.hj?.("event", GA_EVENT[hit.type]); } catch { /* ignore */ }
  sendToAdmin({ type: hit.type, label: hit.label, location, path });
}

let installed = false;

/** Call once at startup. Tracks key clicks site-wide. */
export function installClickTracking() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element | null;
      if (target?.closest) trackClick(target);
    },
    { capture: true },
  );
}
