// GET /api/auth/me — { signed_in, email, covered, uses_used, free_uses, uses_left }
import { readAccountSession, entitlement } from "../_gate.js";
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
export async function onRequestGet({ request, env }) {
  try {
    if (!env?.LEADS_DB) return json({ signed_in: false, error: "service_unavailable" }, 503);
    const session = await readAccountSession(request, env);
    if (!session) return json({ signed_in: false });
    const ent = await entitlement(env.LEADS_DB, env, session.email);
    return json({
      signed_in: true,
      email: session.email,
      covered: ent.covered,
      uses_used: ent.uses,
      free_uses: ent.free_uses,
      uses_left: ent.left,
    });
  } catch (e) {
    console.error("auth/me error", e && e.message);
    return json({ signed_in: false, error: "me_failed" }, 500);
  }
}
