const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 12000;
const PROVIDERS = {
  openai: { endpoint: "https://api.openai.com/v1/chat/completions", secret: "OPENAI_API_KEY" },
  openrouter: { endpoint: "https://openrouter.ai/api/v1/chat/completions", secret: "OPENROUTER_API_KEY" },
  gemini: { endpoint: "https://generativelanguage.googleapis.com/v1beta/models/", secret: "GEMINI_API_KEY" },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

function validMessages(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.length <= MAX_MESSAGES
    && messages.every((m) => m && ["user", "assistant"].includes(m.role)
      && typeof m.content === "string" && m.content.length <= MAX_MESSAGE_CHARS);
}

async function handleChat(request, env) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY_BYTES) return json({ error: { message: "درخواست بیش از حد بزرگ است." } }, 413);

  let input;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
      return json({ error: { message: "درخواست بیش از حد بزرگ است." } }, 413);
    }
    input = JSON.parse(raw);
  } catch { return json({ error: { message: "بدنه درخواست معتبر نیست." } }, 400); }
  const { provider, model, messages } = input || {};
  const config = PROVIDERS[provider];
  if (!config) return json({ error: { message: "سرویس انتخاب‌شده پشتیبانی نمی‌شود." } }, 400);
  if (typeof model !== "string" || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(model)) {
    return json({ error: { message: "شناسه مدل معتبر نیست." } }, 400);
  }
  if (!validMessages(messages)) return json({ error: { message: "ساختار پیام‌ها معتبر نیست." } }, 400);
  if (messages.some((m) => !m.content.trim())) return json({ error: { message: "پیام خالی مجاز نیست." } }, 400);

  const key = env[config.secret];
  if (!key) return json({ error: { message: "کلید این سرویس هنوز در تنظیمات Cloudflare ثبت نشده است." } }, 503);

  let url;
  let headers = { "content-type": "application/json" };
  let body;
  if (provider === "gemini") {
    url = config.endpoint + encodeURIComponent(model) + ":streamGenerateContent?alt=sse";
    headers["x-goog-api-key"] = key;
    body = {
      contents: messages.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      })),
    };
  } else {
    url = config.endpoint;
    headers.authorization = "Bearer " + key;
    body = { model, stream: true, messages };
    if (provider === "openrouter") headers["http-referer"] = new URL(request.url).origin;
  }

  let upstream;
  try {
    upstream = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
    });
  } catch {
    return json({ error: { message: "ارتباط با سرویس هوش مصنوعی برقرار نشد." } }, 502);
  }

  if (!upstream.ok) {
    let detail = "";
    try {
      const payload = await upstream.json();
      detail = payload?.error?.message || "";
    } catch { /* provider did not return JSON */ }
    return json({ error: { message: detail || "سرویس هوش مصنوعی درخواست را نپذیرفت.", status: upstream.status } }, upstream.status);
  }

  const responseHeaders = new Headers({
    "content-type": upstream.headers.get("content-type") || "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform",
    "x-content-type-options": "nosniff",
  });
  return new Response(upstream.body, { status: 200, headers: responseHeaders });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true, service: "jarvis-api" });
    }
    if (url.pathname === "/api/models" && request.method === "GET") {
      return json({
        providers: {
          openai: { configured: Boolean(env.OPENAI_API_KEY), models: ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4o"] },
          gemini: { configured: Boolean(env.GEMINI_API_KEY), models: ["gemini-2.5-flash", "gemini-2.0-flash"] },
          openrouter: { configured: Boolean(env.OPENROUTER_API_KEY), models: ["openrouter/auto"] },
        },
      });
    }
    if (url.pathname === "/api/chat") {
      if (request.method !== "POST") return json({ error: { message: "روش درخواست مجاز نیست." } }, 405);
      return handleChat(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
