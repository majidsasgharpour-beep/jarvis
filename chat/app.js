"use strict";

const PROVIDERS = {
  gemini: { base: "https://generativelanguage.googleapis.com/v1beta", keyUrl: "https://aistudio.google.com/apikey" },
  openai: { base: "https://api.openai.com/v1", keyUrl: "https://platform.openai.com/api-keys" },
  openrouter: { base: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys" },
  custom: { base: "", keyUrl: "" },
};

const $ = (id) => document.getElementById(id);

function load(name, fallback) {
  try { return JSON.parse(localStorage.getItem(name)) ?? fallback; } catch { return fallback; }
}
function save(name, value) {
  try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* storage full or blocked */ }
}

const cfg = Object.assign({ provider: "gemini", keys: {}, models: {}, lists: {}, base: "" }, load("jarvis.cfg", {}));
let chats = load("jarvis.chats", []);
let current = null; // chat on screen, null = new chat
let active = null;  // { chat, controller } while a reply is streaming

// On Cloudflare the keys can live on the server; then the app only needs a password.
let server = null;
const serverReady = fetch("../api/status", { cache: "no-store", signal: AbortSignal.timeout(8000) })
  .then((res) => (res.ok ? res.json() : null))
  .then((info) => { if (info?.server) server = info; })
  .catch(() => {});

const viaServer = (provider) => Boolean(server?.locked && server.providers?.[provider]);
const secretOf = (provider) => (viaServer(provider) ? cfg.appPass : cfg.keys[provider]) || "";
const baseOf = (provider) => {
  if (viaServer(provider)) return new URL(`../api/${provider}`, location.href).href;
  return provider === "custom" ? cfg.base : PROVIDERS[provider].base;
};
const connected = () => Boolean(secretOf(cfg.provider) && cfg.models[cfg.provider]);

/* ---------- Markdown (all input is escaped before any tag is added) ---------- */
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function inline(text) {
  return text.split(/(`[^`\n]+`)/).map((part) => {
    if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) return `<code>${esc(part.slice(1, -1))}</code>`;
    return esc(part)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }).join("");
}

function markdown(src) {
  const lines = src.split("\n");
  const out = [];
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const listType = (l) => (/^\s*[-*•]\s+/.test(l) ? "ul" : /^\s*[\d۰-۹]+[.)]\s+/.test(l) ? "ol" : null);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      const code = [];
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i]);
      out.push(`<div class="code"><div class="head"><span>${esc(fence[1].trim() || "code")}</span><button type="button" class="copy" data-copy="code">کپی</button></div><pre><code>${esc(code.join("\n"))}</code></pre></div>`);
    } else if (/^#{1,6}\s+/.test(line)) {
      out.push(`<h3 dir="auto">${inline(line.replace(/^#+\s+/, ""))}</h3>`);
    } else if (listType(line)) {
      const type = listType(line);
      const start = type === "ol" ? Number(line.trim().match(/^[\d۰-۹]+/)[0].replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))) : 1;
      const items = [];
      for (; i < lines.length && listType(lines[i]) === type; i++) items.push(`<li dir="auto">${inline(lines[i].replace(/^\s*([-*•]|[\d۰-۹]+[.)])\s+/, ""))}</li>`);
      i--;
      out.push(`<${type}${start > 1 ? ` start="${start}"` : ""}>${items.join("")}</${type}>`);
    } else if (isRow(line)) {
      const rows = [];
      for (; i < lines.length && isRow(lines[i]); i++) {
        if (/^[\s|:-]+$/.test(lines[i])) continue;
        const cells = lines[i].trim().slice(1, -1).split("|");
        const tag = rows.length ? "td" : "th";
        rows.push(`<tr>${cells.map((c) => `<${tag} dir="auto">${inline(c.trim())}</${tag}>`).join("")}</tr>`);
      }
      i--;
      out.push(`<div class="table"><table>${rows.join("")}</table></div>`);
    } else if (line.trim()) {
      out.push(`<p dir="auto">${inline(line)}</p>`);
    }
  }
  return out.join("");
}

/* ---------- API ---------- */
function headers(provider, key) {
  if (viaServer(provider)) return { "x-app-password": encodeURIComponent(key) };
  return provider === "gemini" ? { "x-goog-api-key": key } : { Authorization: `Bearer ${key}` };
}

async function failure(res) {
  let detail = "";
  let fromApp = false;
  try {
    const body = await res.json();
    const error = (Array.isArray(body) ? body[0] : body)?.error;
    detail = error?.message || "";
    fromApp = Boolean(error?.app);
  } catch { /* not JSON */ }
  const known = {
    400: "درخواست پذیرفته نشد. کلید و مدل را بررسی کن.",
    401: "کلید API درست نیست.",
    402: "اعتبار حساب کافی نیست.",
    403: "دسترسی رد شد. کلید یا کشور / VPN را بررسی کن.",
    404: "این مدل یا آدرس پیدا نشد. مدل دیگری انتخاب کن.",
    429: "سقف استفاده پر شده. کمی بعد دوباره امتحان کن.",
  };
  const err = new Error(fromApp ? detail : (known[res.status] || `خطای سرور (${res.status}).`) + (detail ? `\n${detail}` : ""));
  err.shown = true;
  return err;
}

const readable = (err) => (err.shown ? err.message : "ارتباط برقرار نشد. اینترنت، VPN و آدرس API را بررسی کن.");

async function listModels(provider, key, base) {
  const get = async (path) => {
    const res = await fetch(base + path, { headers: headers(provider, key), signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw await failure(res);
    return res.json();
  };
  if (provider === "gemini") {
    const data = await get("/models?pageSize=1000");
    return (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent") && !/tts|image|embedding|audio/i.test(m.name))
      .map((m) => m.name.replace(/^models\//, ""));
  }
  if (provider === "openrouter") await get("/key"); // its model list is public, so check the key separately
  const data = await get("/models");
  let ids = (data.data || []).map((m) => m.id);
  if (provider === "openai") ids = ids.filter((id) => !/embed|whisper|tts|dall-e|moderation|audio|realtime|image|transcribe|sora/i.test(id));
  return ids.sort();
}

function preferred(provider, ids) {
  const wanted = { gemini: ["gemini-flash-latest"], openrouter: ["openrouter/auto"] }[provider] || [];
  return wanted.find((id) => ids.includes(id))
    || (provider === "gemini" && ids.find((id) => /flash/.test(id)))
    || (provider === "openai" && ids.filter((id) => /^gpt-.*mini$/.test(id)).pop())
    || ids[0];
}

async function streamReply(history, signal, onText) {
  const p = cfg.provider;
  const model = cfg.models[p];
  let url, body;
  if (p === "gemini") {
    url = `${baseOf(p)}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    body = { contents: history.map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.text }] })) };
  } else {
    url = `${baseOf(p)}/chat/completions`;
    body = { model, stream: true, messages: history.map((m) => ({ role: m.role, content: m.text })) };
  }
  const res = await fetch(url, { method: "POST", signal, headers: { "Content-Type": "application/json", ...headers(p, secretOf(p)) }, body: JSON.stringify(body) });
  if (!res.ok) throw await failure(res);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (line) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let json;
    try { json = JSON.parse(data); } catch { return; }
    if (json.error) { const e = new Error(json.error.message || "خطا در پاسخ"); e.shown = true; throw e; }
    const piece = p === "gemini"
      ? (json.candidates?.[0]?.content?.parts || []).filter((x) => !x.thought).map((x) => x.text || "").join("")
      : json.choices?.[0]?.delta?.content || "";
    if (piece) onText(piece);
  };
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    lines.forEach(handle);
    if (done) break;
  }
}

/* ---------- Chat screen ---------- */
const box = $("messages");

function messageEl(m, chat) {
  const el = document.createElement("div");
  el.className = `msg ${m.role === "user" ? "user" : "bot"}`;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.dir = "auto";
  const streaming = active?.reply === m;
  if (m.role === "user") bubble.textContent = m.text;
  else {
    bubble.removeAttribute("dir");
    bubble.innerHTML = markdown(m.text) + (streaming && !m.text ? '<span class="typing"></span>' : "");
  }
  el.append(bubble);
  if (m.error) {
    const p = document.createElement("p");
    p.className = "error";
    p.style.whiteSpace = "pre-line";
    p.textContent = m.error;
    el.append(p);
  }
  if (m.role !== "user" && !streaming) {
    if (m.text) el.insertAdjacentHTML("beforeend", '<button type="button" class="copy" data-copy="message">کپی</button>');
    if (m.error && chat.messages.at(-1) === m) el.insertAdjacentHTML("beforeend", '<button type="button" class="retry">تلاش دوباره</button>');
  }
  el.message = m;
  return el;
}

function renderMessages() {
  box.textContent = "";
  if (!current) {
    box.innerHTML = `<div class="empty"><h1>چطور می‌تونم کمکت کنم؟</h1>
      <div class="chips">
        <button type="button">یک ایده برای پست امروز بده</button>
        <button type="button">این متن را رسمی‌تر کن:</button>
        <button type="button">هوش مصنوعی را ساده توضیح بده</button>
      </div></div>`;
    return;
  }
  current.messages.forEach((m) => box.append(messageEl(m, current)));
  box.scrollTop = box.scrollHeight;
}

function renderHistory() {
  const nav = $("history");
  nav.textContent = "";
  for (const chat of chats) {
    const row = document.createElement("div");
    row.className = "item" + (chat === current ? " active" : "");
    const open = document.createElement("button");
    open.type = "button"; open.className = "open"; open.dir = "auto"; open.textContent = chat.title;
    open.onclick = () => { current = chat; refresh(); drawer(false); };
    const del = document.createElement("button");
    del.type = "button"; del.className = "del"; del.textContent = "✕";
    del.setAttribute("aria-label", "حذف گفتگو");
    del.onclick = () => {
      if (!confirm("این گفتگو حذف شود؟")) return;
      if (active?.chat === chat) active.controller.abort();
      chats = chats.filter((c) => c !== chat);
      if (current === chat) current = null;
      save("jarvis.chats", chats);
      refresh();
    };
    row.append(open, del);
    nav.append(row);
  }
}

function renderStatus() {
  const on = connected();
  $("connect").classList.toggle("on", on);
  $("connect-text").textContent = on ? "وصل است" : "اتصال API";
  $("model-label").textContent = on ? cfg.models[cfg.provider] : "";
}

function renderSend() {
  $("composer").classList.toggle("busy", Boolean(active));
  $("send").disabled = !active && !$("input").value.trim();
  $("send").setAttribute("aria-label", active ? "توقف" : "ارسال");
}

function refresh() { renderHistory(); renderMessages(); renderStatus(); renderSend(); }

async function answer(chat) {
  const reply = { role: "assistant", text: "" };
  const history = chat.messages.filter((m) => m.text).map(({ role, text }) => ({ role, text }));
  const controller = new AbortController();
  chat.messages.push(reply);
  active = { chat, controller, reply };
  refresh();

  let frame = 0;
  const paint = () => {
    frame = 0;
    if (current !== chat) return;
    const old = [...box.children].find((el) => el.message === reply);
    if (!old) return;
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    old.replaceWith(messageEl(reply, chat));
    if (stick) box.scrollTop = box.scrollHeight;
  };

  try {
    await streamReply(history, controller.signal, (piece) => {
      reply.text += piece;
      if (!frame) frame = requestAnimationFrame(paint);
    });
    if (!reply.text) reply.error = "پاسخی دریافت نشد.";
  } catch (err) {
    if (err.name !== "AbortError") reply.error = readable(err);
    else if (!reply.text) reply.error = "متوقف شد.";
  }
  cancelAnimationFrame(frame);
  active = null;
  save("jarvis.chats", chats);
  paint();
  renderSend();
}

function submit() {
  const input = $("input");
  const text = input.value.trim();
  if (!text || active) return;
  if (!connected()) { openSettings(); return; }
  if (!current) {
    current = { title: text.slice(0, 40), messages: [] };
    chats.unshift(current);
  }
  current.messages.push({ role: "user", text });
  input.value = "";
  grow();
  save("jarvis.chats", chats);
  answer(current);
}

async function copy(text, button) {
  try { await navigator.clipboard.writeText(text); button.textContent = "کپی شد"; }
  catch { button.textContent = "کپی نشد"; }
  setTimeout(() => { button.textContent = "کپی"; }, 1500);
}

box.addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (!button) return;
  if (button.closest(".chips")) {
    $("input").value = button.textContent + (button.textContent.endsWith(":") ? "\n" : "");
    grow(); renderSend(); $("input").focus();
  } else if (button.dataset.copy === "code") {
    copy(button.closest(".code").querySelector("pre").textContent, button);
  } else if (button.dataset.copy === "message") {
    copy(button.closest(".msg").message.text, button);
  } else if (button.classList.contains("retry") && !active) {
    if (!connected()) { openSettings(); return; }
    current.messages.pop();
    answer(current);
  }
});

function grow() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

$("input").addEventListener("input", () => { grow(); renderSend(); });
$("input").addEventListener("keydown", (e) => {
  // On phones Enter makes a new line; with a physical keyboard it sends.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
    e.preventDefault();
    submit();
  }
});
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  if (active) active.controller.abort(); else submit();
});

const drawer = (open) => document.body.classList.toggle("drawer", open);
$("menu").onclick = () => drawer(true);
$("scrim").onclick = () => drawer(false);
$("new-chat").onclick = () => { current = null; refresh(); drawer(false); };

/* ---------- Settings ---------- */
let attempt = 0;

function status(text, kind = "") {
  $("status").textContent = text;
  $("status").className = `status ${kind}`;
}

function showModels(provider) {
  const ids = secretOf(provider) ? cfg.lists[provider] || [] : [];
  $("model").replaceChildren(...ids.map((id) => new Option(id, id)));
  $("model").value = cfg.models[provider] || "";
  $("model-row").hidden = !ids.length;
}

function showProvider() {
  attempt++;
  const p = $("provider").value;
  $("base-row").hidden = p !== "custom";
  $("base").value = cfg.base;
  const remote = viaServer(p);
  $("key").value = secretOf(p);
  $("key-label").textContent = remote ? "رمز اپ" : "کلید API";
  $("key").placeholder = remote ? "همان APP_PASSWORD" : "کلید را اینجا بچسبان";
  $("key-hint").textContent = remote
    ? "کلید این سرویس در کلودفلر است. فقط رمز اپ را وارد کن."
    : "کلید فقط در همین گوشی ذخیره می‌شود و فقط برای همان سرویس فرستاده می‌شود.";
  $("forget").textContent = remote ? "حذف رمز" : "حذف کلید";
  $("key-link").hidden = remote || !PROVIDERS[p].keyUrl;
  if (PROVIDERS[p].keyUrl) $("key-link").href = PROVIDERS[p].keyUrl;
  $("test").disabled = false;
  if (server && !server.locked && server.providers?.[p]) status("کلید در کلودفلر هست، ولی APP_PASSWORD تنظیم نشده.", "bad");
  else status(secretOf(p) ? "ذخیره شده است." : "", "ok");
  showModels(p);
}

async function openSettings() {
  drawer(false);
  await serverReady;
  if ($("settings").open) return;
  $("provider").value = cfg.provider;
  showProvider();
  $("settings").showModal();
}

async function connect() {
  const p = $("provider").value;
  const key = $("key").value.trim();
  const base = p === "custom" ? $("base").value.trim().replace(/\/+$/, "") : baseOf(p);
  if (p === "custom" && !/^https:\/\/.+/.test(base)) return status("آدرس باید با https:// شروع شود.", "bad");
  if (!key) return status(viaServer(p) ? "اول رمز اپ را وارد کن." : "اول کلید API را وارد کن.", "bad");
  const mine = ++attempt;
  $("test").disabled = true;
  status("در حال اتصال…");
  try {
    const ids = await listModels(p, key, base);
    if (mine !== attempt) return;
    if (!ids.length) { status("هیچ مدلی برای این کلید پیدا نشد.", "bad"); return; }
    cfg.provider = p;
    if (viaServer(p)) cfg.appPass = key; else cfg.keys[p] = key;
    cfg.lists[p] = ids;
    if (p === "custom") cfg.base = base;
    if (!ids.includes(cfg.models[p])) cfg.models[p] = preferred(p, ids);
    save("jarvis.cfg", cfg);
    showModels(p);
    renderStatus();
    status("وصل شد ✓ می‌توانی مدل را عوض کنی و ببندی.", "ok");
  } catch (err) {
    if (mine === attempt) status(readable(err), "bad");
  } finally {
    if (mine === attempt) $("test").disabled = false;
  }
}

$("connect").onclick = openSettings;
$("open-settings-side").onclick = openSettings;
$("provider").onchange = showProvider;
// A saved key belongs to one address; never carry it to a new one.
$("base").oninput = () => { $("key").value = ""; };
$("test").onclick = connect;
$("settings-form").onsubmit = (e) => { e.preventDefault(); connect(); };
$("close").onclick = () => $("settings").close();
$("model").onchange = () => {
  const p = $("provider").value;
  cfg.provider = p;
  cfg.models[p] = $("model").value;
  save("jarvis.cfg", cfg);
  renderStatus();
};
$("forget").onclick = () => {
  const p = $("provider").value;
  if (viaServer(p)) delete cfg.appPass; else delete cfg.keys[p];
  delete cfg.models[p]; delete cfg.lists[p];
  save("jarvis.cfg", cfg);
  showProvider();
  renderStatus();
  status("حذف شد.", "ok");
};

/* ---------- Theme, keyboard height, offline shell ---------- */
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#212121" : "#ffffff";
}
setTheme(load("jarvis.theme", matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
$("theme-btn").onclick = () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(next);
  save("jarvis.theme", next);
};

// Keep the message box above the iPhone keyboard.
window.visualViewport?.addEventListener("resize", () => {
  document.documentElement.style.setProperty("--app-h", `${window.visualViewport.height}px`);
  window.scrollTo(0, 0);
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

refresh();
serverReady.then(() => { renderStatus(); renderSend(); });
