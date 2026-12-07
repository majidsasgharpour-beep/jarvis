const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 12000;
const MAX_IMAGE_CHARS = 4 * 1024 * 1024;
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

function validImage(image) {
  return typeof image === "string" && image.length <= MAX_IMAGE_CHARS
    && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(image);
}

function validMessages(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.length <= MAX_MESSAGES
    && messages.every((m) => m && ["user", "assistant"].includes(m.role)
      && typeof m.content === "string" && m.content.length <= MAX_MESSAGE_CHARS
      && (!m.image || (m.role === "user" && validImage(m.image))));
}

function imageParts(dataUrl) {
  const [meta, data] = dataUrl.slice(5).split(",");
  const mimeType = meta.split(";")[0];
  return { inline_data: { mime_type: mimeType, data } };
}


async function handleTranscribe(request, env) {
  if (!env.OPENAI_API_KEY) return json({ error: { message: "برای تبدیل صدا، مدیر پروژه باید OPENAI_API_KEY را در Cloudflare ثبت کند." } }, 503);
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 16 * 1024 * 1024) return json({ error: { message: "حجم فایل صوتی بیش از حد مجاز است." } }, 413);

  let form;
  try { form = await request.formData(); }
  catch { return json({ error: { message: "فایل صوتی معتبر نیست." } }, 400); }
  const audio = form.get("audio");
  if (!(audio instanceof File) || !audio.size || audio.size > 15 * 1024 * 1024) {
    return json({ error: { message: "فایل صوتی خالی یا بزرگ‌تر از ۱۵ مگابایت است." } }, 400);
  }
  // MediaRecorder may append codec parameters, e.g. audio/webm;codecs=opus.
  const audioType = (audio.type || "").split(";")[0].trim().toLowerCase();
  const allowed = new Set(["audio/mp4", "audio/m4a", "audio/x-m4a", "audio/webm", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp3", "audio/ogg", "audio/aac"]);
  if (!allowed.has(audioType)) return json({ error: { message: "قالب صوتی پشتیبانی نمی‌شود. دوباره ضبط کن." } }, 415);

  const extension = audioType.includes("mp4") || audioType.includes("m4a") ? "m4a"
    : audioType.includes("webm") ? "webm"
      : audioType.includes("wav") ? "wav"
        : audioType.includes("mpeg") || audioType.includes("mp3") ? "mp3"
          : audioType.includes("ogg") ? "ogg" : "aac";
  const upstreamForm = new FormData();
  upstreamForm.append("file", audio, audio.name || "recording." + extension);
  upstreamForm.append("model", "whisper-1");
  upstreamForm.append("language", "fa");
  let upstream;
  try {
    upstream = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { authorization: "Bearer " + env.OPENAI_API_KEY },
      body: upstreamForm,
      signal: request.signal,
    });
  } catch { return json({ error: { message: "ارتباط با سرویس تبدیل گفتار برقرار نشد." } }, 502); }
  if (!upstream.ok) {
    let detail = "";
    try { detail = (await upstream.json())?.error?.message || ""; } catch { /* non-JSON provider response */ }
    return json({ error: { message: detail || "تبدیل گفتار ناموفق بود.", status: upstream.status } }, upstream.status);
  }
  const result = await upstream.json();
  if (typeof result.text !== "string" || !result.text.trim()) return json({ error: { message: "متنی از صدای ضبط‌شده تشخیص داده نشد." } }, 422);
  return json({ text: result.text });
}

async function handleChat(request, env) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY_BYTES) return json({ error: { message: "درخواست بیش از حد بزرگ است." } }, 413);

  let input;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: { message: "درخواست بیش از حد بزرگ است." } }, 413);
    input = JSON.parse(raw);
  } catch { return json({ error: { message: "بدنه درخواست معتبر نیست." } }, 400); }
  const { provider, model, messages } = input || {};
  const config = PROVIDERS[provider];
  if (!config) return json({ error: { message: "سرویس انتخاب‌شده پشتیبانی نمی‌شود." } }, 400);
  if (typeof model !== "string" || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(model)) return json({ error: { message: "شناسه مدل معتبر نیست." } }, 400);
  if (!validMessages(messages) || messages.some((m) => !m.content.trim())) return json({ error: { message: "ساختار پیام‌ها یا تصویر پیوست‌شده معتبر نیست." } }, 400);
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
        parts: [...(m.content ? [{ text: m.content }] : []), ...(m.image ? [imageParts(m.image)] : [])],
      })),
    };
  } else {
    url = config.endpoint;
    headers.authorization = "Bearer " + key;
    body = {
      model,
      stream: true,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.image ? [
          ...(m.content ? [{ type: "text", text: m.content }] : []),
          { type: "image_url", image_url: { url: m.image, detail: "auto" } },
        ] : m.content,
      })),
    };
    if (provider === "openrouter") headers["http-referer"] = new URL(request.url).origin;
  }

  let upstream;
  try {
    upstream = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: request.signal });
  } catch { return json({ error: { message: "ارتباط با سرویس هوش مصنوعی برقرار نشد." } }, 502); }
  if (!upstream.ok) {
    let detail = "";
    try { detail = (await upstream.json())?.error?.message || ""; } catch { /* provider returned non-JSON */ }
    return json({ error: { message: detail || "سرویس هوش مصنوعی درخواست را نپذیرفت.", status: upstream.status } }, upstream.status);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "content-type": upstream.headers.get("content-type") || "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-content-type-options": "nosniff",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") return json({ ok: true, service: "jarvis-api" });
    if (url.pathname === "/api/models" && request.method === "GET") {
      return json({ providers: {
        openai: { configured: Boolean(env.OPENAI_API_KEY), models: ["gpt-4o-mini", "gpt-4o"] },
        gemini: { configured: Boolean(env.GEMINI_API_KEY), models: ["gemini-2.5-flash", "gemini-2.0-flash"] },
        openrouter: { configured: Boolean(env.OPENROUTER_API_KEY), models: ["openrouter/auto"] },
      } });
    }
    if (url.pathname === "/api/transcribe") {
      if (request.method !== "POST") return json({ error: { message: "روش درخواست مجاز نیست." } }, 405);
      return handleTranscribe(request, env);
    }
    if (url.pathname === "/api/chat") {
      if (request.method !== "POST") return json({ error: { message: "روش درخواست مجاز نیست." } }, 405);
      return handleChat(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
