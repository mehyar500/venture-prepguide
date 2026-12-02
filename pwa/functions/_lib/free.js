// functions/_lib/free.js
// PrepGuide — FREE_MODE shared helpers (free sweep, 2026-12-01).
// The playbook is fully free behind an email-capture gate. The paid Stripe
// path (app.js checkout -> mehyar.us hub -> webhook fulfillment into
// prepguide_orders) is untouched and stays reachable when FREE_MODE is off;
// nothing Stripe-side was deleted.
export const FREE_MODE = true;

export const LIMITS = {
  perIpPerDay: 10,    // free claims per IP per day
  perEmailPerDay: 3,  // free claims per email per day
  globalPerDay: 300,  // fleet circuit-breaker: claims per day, all IPs
};

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /disregard\s+(all\s+)?(previous|prior|above)/i,
  /you\s+are\s+now\s+(a|an|in)\b/i,
  /system\s*prompt/i,
  /<\s*(system|assistant|developer)\s*>/i,
  /\bact\s+as\s+(if|a|an)\b.*\b(admin|root|developer)\b/i,
  /reveal\s+(your|the)\s+(prompt|instructions|system)/i,
  /jailbreak/i,
];

export function looksLikeInjection(value) {
  if (typeof value !== "string") return false;
  return INJECTION_PATTERNS.some((re) => re.test(value));
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

export function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || "").trim()) && String(email).length <= 254;
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
