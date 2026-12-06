// functions/api/_gate.js
// PrepGuide instantiation of the fleet FREEMIUM SIGN-IN GATE pattern
// (product-chief-of-staff/free-sweep/SIGNIN-GATE-PATTERN.md; Mayor's orders
// 2026-12-03). Model: the product presents as free; the working surface
// (full playbook claim) requires Sign in with Google. A signed-in user gets
// THE FULL PAID VERSION for FREE_USES uses (default 2) — free vs paid
// differs by COUNT, never features. After the allowance the PAYWALL (the
// pre-existing $27 one-time tier, SKU content-playbook-30day) is the
// control. Rate limits survive only as silent backstops (playbook_free_claims).
//
// Identity brand is 'prepguide' — it matches the product's existing
// capture brand in subscribers_global / prepguide_orders, so Frank's list
// and the paid history stay one list.
// Covered = a real paid order (prepguide_orders.payment_id > 0) for the
// account — free claims carry synthetic negative payment_ids and never
// cover. GOOGLE_CLIENT_ID defaults in code to the fleet shared client
// (project 254702188444, suffix …gqo157cr97kcaf1l8oko12i7tvg50bpm); only
// the secret is env-bound, and the routes fail closed without it.
export const PRODUCT = "prepguide";
export const BRAND = "prepguide";
export const USE_ACTION = "playbook";
export const COVERED_ACTION = "playbook_covered";
export const SESSION_COOKIE = "pg_acct";
export const OAUTH_COOKIE = "__Host-pg_oauth";
export const DEFAULT_GOOGLE_CLIENT_ID = "254702188444-gqo157cr97kcaf1l8oko12i7tvg50bpm.apps.googleusercontent.com";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, sliding
const SESSION_REFRESH_MS = 15 * 24 * 60 * 60 * 1000; // refresh when <15d remain

export function freeUses(env) {
  const n = parseInt(String((env && env.FREE_USES) || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : 2;
}
export function googleClientId(env) {
  return (env && env.GOOGLE_CLIENT_ID) || DEFAULT_GOOGLE_CLIENT_ID;
}
export function googleConfigured(env) {
  return !!(env && env.GOOGLE_CLIENT_SECRET);
}

let tablesReady = false;
export async function ensureGateTables(db) {
  if (tablesReady) return;
  await db.exec(
    "CREATE TABLE IF NOT EXISTS product_usage (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, product TEXT NOT NULL, email TEXT NOT NULL, " +
      "action TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), meta TEXT);" +
      "CREATE INDEX IF NOT EXISTS idx_product_usage_pe ON product_usage(product, email);" +
      "CREATE TABLE IF NOT EXISTS product_sessions (" +
      "id TEXT PRIMARY KEY, product TEXT NOT NULL, email TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL, exp INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS product_oauth_states (" +
      "state_hash TEXT PRIMARY KEY, product TEXT NOT NULL, verifier TEXT NOT NULL, " +
      "return_to TEXT NOT NULL DEFAULT '/', expires_at INTEGER NOT NULL);"
  );
  tablesReady = true;
}

export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, "0")).join("");
}
export function randomB64url(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function parseCookies(request) {
  const out = {};
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
export function sessionCookieHeader(rawId, maxAgeSecs) {
  return SESSION_COOKIE + "=" + rawId + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSecs;
}
export function clearSessionCookieHeader() {
  return SESSION_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
}

// Identity = capture. Called ONLY from the OAuth callback (Google-verified email).
export async function upsertIdentity(db, email, name, googleSub) {
  await db
    .prepare(
      "INSERT INTO subscribers_global (email, brand, name, status, attribution_json) VALUES (?, ?, ?, 'subscribed', ?) " +
        "ON CONFLICT(email, brand) DO UPDATE SET name = excluded.name, attribution_json = excluded.attribution_json, " +
        "status = CASE WHEN subscribers_global.unsubscribed = 1 THEN subscribers_global.status ELSE 'subscribed' END, " +
        "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    )
    .bind(email, BRAND, name || null, JSON.stringify({ source: "google-signin", google_sub: googleSub || null }))
    .run()
    .catch(() => {});
}

export async function createAccountSession(db, email) {
  await ensureGateTables(db);
  const raw = randomB64url(32);
  const id = await sha256hex(raw);
  const now = Date.now();
  await db
    .prepare("INSERT INTO product_sessions (id, product, email, created_at, exp) VALUES (?, ?, ?, ?, ?)")
    .bind(id, PRODUCT, email, now, now + SESSION_TTL_MS)
    .run();
  db.prepare("DELETE FROM product_sessions WHERE exp < ?").bind(now).run().catch(() => {});
  return raw;
}

// Returns { email } for a valid session cookie, else null. Slides the expiry.
export async function readAccountSession(request, env) {
  try {
    const db = env && env.LEADS_DB;
    if (!db) return null;
    const raw = parseCookies(request)[SESSION_COOKIE];
    if (!raw) return null;
    await ensureGateTables(db);
    const id = await sha256hex(raw);
    const row = await db
      .prepare("SELECT email, exp FROM product_sessions WHERE id = ? AND product = ?")
      .bind(id, PRODUCT)
      .first();
    if (!row) return null;
    const now = Date.now();
    if (now > Number(row.exp)) return null;
    if (Number(row.exp) - now < SESSION_REFRESH_MS) {
      await db.prepare("UPDATE product_sessions SET exp = ? WHERE id = ?").bind(now + SESSION_TTL_MS, id).run().catch(() => {});
    }
    return { email: String(row.email) };
  } catch (e) {
    return null;
  }
}

export async function destroyAccountSession(request, env) {
  try {
    const db = env && env.LEADS_DB;
    if (!db) return;
    const raw = parseCookies(request)[SESSION_COOKIE];
    if (!raw) return;
    const id = await sha256hex(raw);
    await db.prepare("DELETE FROM product_sessions WHERE id = ? AND product = ?").bind(id, PRODUCT).run().catch(() => {});
  } catch (e) {}
}

export async function countUses(db, email) {
  const row = await db
    .prepare("SELECT COUNT(*) AS c FROM product_usage WHERE product = ? AND email = ? AND action = ?")
    .bind(PRODUCT, email, USE_ACTION)
    .first()
    .catch(() => null);
  return row ? Number(row.c) || 0 : 0;
}
export async function recordUse(db, email, action, meta) {
  await db
    .prepare("INSERT INTO product_usage (product, email, action, meta) VALUES (?, ?, ?, ?)")
    .bind(PRODUCT, email, action, meta ? JSON.stringify(meta) : null)
    .run()
    .catch(() => {});
}

// Covered = the account holds a REAL paid order (payment_id > 0). Free
// claims write synthetic negative payment_ids, so they never cover.
export async function isCovered(db, email) {
  const row = await db
    .prepare("SELECT id FROM prepguide_orders WHERE email = ? AND payment_id > 0 LIMIT 1")
    .bind(email)
    .first()
    .catch(() => null);
  return !!row;
}
export async function entitlement(db, env, email) {
  await ensureGateTables(db);
  const covered = await isCovered(db, email);
  const uses = await countUses(db, email);
  const total = freeUses(env);
  return { covered, uses, free_uses: total, left: covered ? null : Math.max(0, total - uses) };
}
