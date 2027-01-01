import { limitRequest } from "./_request-limits.js";

// Comes from the Cloudflare Pages variable of the same name (served by /auth-config).
const PUBLIC_CLERK_PUBLISHABLE_KEY = "";

export async function onRequestGet({ request, env }) {
  const limited = await limitRequest(request, env, "auth-config");
  if (limited) return limited;
  const publishableKey =
    env.PUBLIC_CLERK_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ||
    env.CLERK_PUBLISHABLE_KEY ||
    PUBLIC_CLERK_PUBLISHABLE_KEY;

  return new Response(
    JSON.stringify({
      publishableKey,
      configured: Boolean(publishableKey),
    }),
    {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    }
  );
}
