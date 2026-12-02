// functions/api/prepguide/free.js
// POST /api/prepguide/free — FREE_MODE capture gate for the full playbook.
// Body: { email, consent, name?, adults, kids, pets, home_type, region,
//         budget_tier } (intake may also arrive nested under .intake/.params)
//
// Validates email + consent, screens user text for injection patterns
// (user content is data only), validates the intake with the shared
// enum/range validator, enforces per-IP / per-email / global daily caps
// counted in prepguide_free_claims, records the capture in
// subscribers_global (brand 'prepguide'), then creates a free order in
// prepguide_orders (status 'paid', synthetic negative payment_id — no
// Stripe payment exists) in the exact shape generate.js reads:
// inputs_json = {"inputs": {...}} and no billing_payments row, so
// generate.js falls back to inputs_json. Returns the order's access token;
// the client lands on success.html?token=...&free=1 and drives
// /api/prepguide/generate exactly like a paid order. Paid checkout stays
// intact behind FREE_MODE.
import { FREE_MODE, LIMITS, looksLikeInjection, json, sha256Hex, clientIp, validEmail, randomToken } from "../../_lib/free.js";
import { validateIntake } from "../../_lib/validate.js";

export async function onRequestPost({ request, env }) {
  if (!FREE_MODE) return json({ ok: false, error: "free_mode_off" }, 404);
  const db = env && env.LEADS_DB;
  if (!db || typeof db.prepare !== "function") return json({ ok: false, error: "db_unavailable" }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  body = body && typeof body === "object" ? body : {};

  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const consent = body.consent === true;

  // Injection screen first: canned probes are rejected inert, before any
  // validation oracle or DB write. Intake fields are enum-validated below;
  // free-text surfaces here are email + optional name.
  if (looksLikeInjection(email) || looksLikeInjection(name)) {
    return json({ ok: false, error: "input_rejected" }, 400);
  }
  if (name.length > 80) return json({ ok: false, error: "input_rejected" }, 400);
  if (!validEmail(email)) return json({ ok: false, error: "invalid_email" }, 400);
  if (!consent) return json({ ok: false, error: "consent_required" }, 400);

  const intakeRaw = (body.intake && typeof body.intake === "object" && body.intake)
    || (body.params && typeof body.params === "object" && body.params)
    || body;
  const v = validateIntake(intakeRaw);
  if (!v.ok) return json({ ok: false, error: v.error }, 400);
  const i = v.intake;
  const intake = {
    adults: i.adults, kids: i.kids, pets: i.pets,
    home_type: i.home_type, region: i.region, budget_tier: i.budget_tier,
  };

  const ipHash = await sha256Hex(clientIp(request));
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const since = dayStart.toISOString();

  const counts = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM prepguide_free_claims WHERE email=? AND claimed_at>=?) AS email_n,
       (SELECT COUNT(*) FROM prepguide_free_claims WHERE ip=? AND claimed_at>=?) AS ip_n,
       (SELECT COUNT(*) FROM prepguide_free_claims WHERE claimed_at>=?) AS global_n`
  ).bind(email, since, ipHash, since, since).first();

  if ((counts?.email_n ?? 0) >= LIMITS.perEmailPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "per_email_day", limit: "per_email_day", max: LIMITS.perEmailPerDay }, 429);
  }
  if ((counts?.ip_n ?? 0) >= LIMITS.perIpPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "per_ip_day", limit: "per_ip_day", max: LIMITS.perIpPerDay }, 429);
  }
  if ((counts?.global_n ?? 0) >= LIMITS.globalPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "global_day", limit: "global_day", max: LIMITS.globalPerDay }, 429);
  }

  const token = randomToken();
  // Synthetic, unique, negative payment_id: free orders carry no payment.
  // prepguide_orders.payment_id is a plain NOT NULL integer with a UNIQUE
  // index and no FK to billing_payments (verified 2026-12-01), and
  // generate.js tolerates the missing billing_payments row by falling
  // back to inputs_json — the same pattern as the Playbook flip.
  const paymentId = -(Math.floor(Date.now() / 1000) * 100000 + Math.floor(Math.random() * 100000));

  await db.batch([
    db.prepare(`INSERT INTO prepguide_free_claims (brand, ip, email) VALUES ('prepguide-free', ?, ?)`).bind(ipHash, email),
    db.prepare(
      `INSERT INTO subscribers_global (email, brand, status) VALUES (?, 'prepguide', 'subscribed')
       ON CONFLICT(email, brand) DO UPDATE SET status='subscribed', unsubscribed=0, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`
    ).bind(email),
    db.prepare(
      `INSERT INTO prepguide_orders (payment_id, product_id, email, inputs_json, status, access_token)
       VALUES (?, 'prepguide-playbook', ?, ?, 'paid', ?)`
    ).bind(paymentId, email, JSON.stringify({ inputs: intake }), token),
  ]);

  return json({
    ok: true,
    free: true,
    token,
    success_url: `/success.html?token=${token}&free=1`,
  });
}

export async function onRequest(context) {
  if (context.request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  return onRequestPost(context);
}
