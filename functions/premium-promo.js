import { loadPublicPremiumPromo } from "./_premium-ops.js";
import { limitRequest } from "./_request-limits.js";

export async function onRequestGet({ request, env, waitUntil }) {
  const limited = await limitRequest(request, env, "premium-promo");
  if (limited) return limited;
  const cache = globalThis.caches?.default;
  const key = cache && new Request(new URL("/premium-promo", request.url));
  try {
    const kept = cache && await cache.match(key);
    if (kept) return kept;
    const promo = await loadPublicPremiumPromo(env.franchise_db);
    const response = json(promo, {
      headers: {
        "Cache-Control": "public, max-age=900, stale-while-revalidate=3600",
      },
    });
    if (cache) waitUntil(cache.put(key, response.clone()));
    return response;
  } catch (_error) {
    return json({ enabled: false }, { status: 200 });
  }
}

function json(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    status: init.status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...(init.headers || {}),
    },
  });
}
