// Keeps the API keys on Cloudflare: the app sends a password, this adds the key.
const UPSTREAM = {
  gemini: {
    base: "https://generativelanguage.googleapis.com/v1beta/",
    names: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    pattern: /gemini|google/i,
    allow: { GET: /^models$/, POST: /^models\/[\w.-]+:streamGenerateContent$/ },
    auth: (key) => ({ "x-goog-api-key": key }),
  },
  openai: {
    base: "https://api.openai.com/v1/",
    names: ["OPENAI_API_KEY"],
    pattern: /open.?a/i,
    allow: { GET: /^models$/, POST: /^chat\/completions$/ },
    auth: (key) => ({ Authorization: `Bearer ${key}` }),
  },
};

// Accept the usual secret names first, then any name that mentions the service.
function findKey(env, { names, pattern }) {
  const name = [...names, ...Object.keys(env).filter((n) => pattern.test(n))]
    .find((n) => typeof env[n] === "string" && env[n].trim());
  return name ? env[name].trim() : "";
}

const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (status, message) => json({ error: { message, app: true } }, status);

async function samePassword(given, expected) {
  const hash = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([hash(given), hash(expected)]);
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    const password = (env.APP_PASSWORD || "").trim();
    if (url.pathname === "/api/status") {
      const providers = {};
      for (const [id, service] of Object.entries(UPSTREAM)) providers[id] = Boolean(findKey(env, service));
      return json({ server: true, locked: Boolean(password), providers });
    }

    const [, , id, ...rest] = url.pathname.split("/");
    const service = Object.hasOwn(UPSTREAM, id) ? UPSTREAM[id] : null;
    const path = rest.join("/");
    if (!service || !service.allow[request.method]?.test(path)) return refuse(404, "این مسیر وجود ندارد.");

    // Without a password anyone who finds the address could spend the keys.
    if (!password) return refuse(503, "اول APP_PASSWORD را در کلودفلر تنظیم کن.");
    let given = "";
    try { given = decodeURIComponent(request.headers.get("x-app-password") || ""); } catch { /* malformed */ }
    if (!(await samePassword(given.trim(), password))) return refuse(401, "رمز اپ درست نیست.");

    const key = findKey(env, service);
    if (!key) return refuse(503, "کلید این سرویس در کلودفلر پیدا نشد.");

    const target = new URL(service.base + path);
    for (const name of ["alt", "pageSize"]) {
      if (url.searchParams.has(name)) target.searchParams.set(name, url.searchParams.get(name));
    }
    const upstream = await fetch(target, {
      method: request.method,
      headers: { "Content-Type": "application/json", ...service.auth(key) },
      body: request.method === "POST" ? request.body : undefined,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") || "application/json",
        "Cache-Control": "no-store",
      },
    });
  },
};
