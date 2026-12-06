// functions/api/prepguide/free.js
// POST /api/prepguide/free — FREEMIUM gated claim for the full playbook.
// Session required (Sign in with Google — the sign-in IS the capture; the
// email comes from the verified session, never the body). Body: the intake
// { adults, kids, pets, home_type, region, budget_tier } (may arrive nested
// under .intake/.params).
//
// Entitlement order: covered (a real paid order, payment_id > 0) → serve
// uncounted · free allowance (FREE_USES, default 2 full playbooks, counted
// in product_usage action 'playbook') → serve + usage row · else 402
// paywall on the pre-existing $37 tier (SKU prepguide-playbook, hub
// checkout — the paid Stripe path in app.js is untouched behind FREE_MODE).
// Silent backstops behind the meter, counted in prepguide_free_claims:
// per-account 3/day, per-IP 10/day, global 300/day. Injection screen first,
// unchanged patterns (user content is data only); intake is enum-validated
// by the shared validator. Free orders land in prepguide_orders (status
// 'paid', synthetic negative payment_id — no Stripe payment exists) in the
// exact shape generate.js reads; success.html?free=1 drives generate.
import { FREE_MODE, LIMITS, looksLikeInjection, json, sha256Hex, clientIp, randomToken } from "../../_lib/free.js";
import { validateIntake } from "../../_lib/validate.js";
import { readAccountSession, entitlement, recordUse, USE_ACTION, COVERED_ACTION } from "../_gate.js";

export async function onRequestPost({ request, env }) {
  if (!FREE_MODE) return json({ ok: false, error: "free_mode_off" }, 404);
  const db = env && env.LEADS_DB;
  if (!db || typeof db.prepare !== "function") return json({ ok: false, error: "db_unavailable" }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  body = body && typeof body === "object" ? body : {};

  // Injection screen first: canned probes are rejected inert, before any
  // session oracle or DB write. The only free-text surface left is an
  // optional display name; the intake itself is enum-validated below.
  const name = String(body.name || "").trim();
  if (looksLikeInjection(name) || name.length > 80) {
    return json({ ok: false, error: "input_rejected" }, 400);
  }

  const session = await readAccountSession(request, env);
  if (!session) return json({ ok: false, error: "signin_required" }, 401);
  const email = session.email;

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

  // Entitlement BEFORE the backstops: the paywall is the user-facing
  // control; backstops only gate actual serves (and must never block a
  // covered buyer or shadow the paywall with a 429).
  const ent = await entitlement(db, env, email);
  if (!ent.covered && ent.uses >= ent.free_uses) {
    return json({
      ok: false, error: "paywall", uses_used: ent.uses, free_uses: ent.free_uses,
      buy: [{ product_id: "prepguide-playbook", price: 37 }],
    }, 402);
  }

  // Silent backstops (never the user-facing limit — the paywall is). The
  // per-account / per-IP budgets gate free serves; covered accounts paid,
  // so only the global AI-spend breaker applies to them.
  const counts = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM prepguide_free_claims WHERE email=? AND claimed_at>=?) AS email_n,
       (SELECT COUNT(*) FROM prepguide_free_claims WHERE ip=? AND claimed_at>=?) AS ip_n,
       (SELECT COUNT(*) FROM prepguide_free_claims WHERE claimed_at>=?) AS global_n`
  ).bind(email, since, ipHash, since, since).first();

  if (!ent.covered && (counts?.email_n ?? 0) >= LIMITS.perEmailPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "per_email_day", limit: "per_email_day", max: LIMITS.perEmailPerDay }, 429);
  }
  if (!ent.covered && (counts?.ip_n ?? 0) >= LIMITS.perIpPerDay) {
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
  await recordUse(db, email, ent.covered ? COVERED_ACTION : USE_ACTION, { token_hint: token.slice(0, 6) });
  const after = await entitlement(db, env, email);

  return json({
    ok: true,
    free: true,
    covered: ent.covered,
    uses_used: after.uses, free_uses: after.free_uses, uses_left: after.left,
    token,
    success_url: `/success.html?token=${token}&free=1`,
  });
}

export async function onRequest(context) {
  if (context.request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  return onRequestPost(context);
}
