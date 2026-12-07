"use strict";

const PROVIDERS = { gemini: "Google Gemini", openai: "OpenAI", openrouter: "OpenRouter" };

const $ = (id) => document.getElementById(id);

function load(name, fallback) {
  try { return JSON.parse(localStorage.getItem(name)) ?? fallback; } catch { return fallback; }
}
function save(name, value) {
  try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* storage full or blocked */ }
}

const cfg = Object.assign({ provider: "gemini", models: {}, lists: {} }, load("jarvis.cfg", {}));
// Remove API keys saved by the previous browser-only version during migration.
if (cfg.keys || cfg.base) {
  delete cfg.keys;
  delete cfg.base;
  save("jarvis.cfg", cfg);
}
let providerAvailability = {};
let chats = load("jarvis.chats", []);
let current = null; // chat on screen, null = new chat
let active = null;  // { chat, controller } while a reply is streaming
let pendingImage = null;

function saveChats() {
  // Images are sent for the current request but are not persisted in browser history.
  const safeChats = chats.map((chat) => ({
    ...chat,
    messages: chat.messages.map(({ image, ...message }) => message),
  }));
  save("jarvis.chats", safeChats);
}

const connected = () => Boolean(providerAvailability[cfg.provider] && cfg.models[cfg.provider]);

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
async function failure(res) {
  let detail = "";
  try {
    const body = await res.json();
    detail = (Array.isArray(body) ? body[0] : body)?.error?.message || "";
  } catch { /* not JSON */ }
  const known = {
    400: "درخواست پذیرفته نشد. کلید و مدل را بررسی کن.",
    401: "کلید API درست نیست.",
    402: "اعتبار حساب کافی نیست.",
    403: "دسترسی رد شد. کلید یا کشور / VPN را بررسی کن.",
    404: "این مدل یا آدرس پیدا نشد. مدل دیگری انتخاب کن.",
    429: "سقف استفاده پر شده. کمی بعد دوباره امتحان کن.",
  };
  const err = new Error((known[res.status] || `خطای سرور (${res.status}).`) + (detail ? `\n${detail}` : ""));
  err.shown = true;
  return err;
}

const readable = (err) => (err.shown ? err.message : "ارتباط برقرار نشد. اینترنت، VPN و آدرس API را بررسی کن.");

function preferred(provider, ids) {
  const wanted = { gemini: ["gemini-flash-latest"], openrouter: ["openrouter/auto"] }[provider] || [];
  return wanted.find((id) => ids.includes(id))
    || (provider === "gemini" && ids.find((id) => /flash/.test(id)))
    || (provider === "openai" && ids.filter((id) => /^gpt-.*mini$/.test(id)).pop())
    || ids[0];
}

async function streamReply(history, signal, onText) {
  const provider = cfg.provider;
  const model = cfg.models[provider];
  const res = await fetch("/api/chat", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider,
      model,
      messages: history.map((m) => ({ role: m.role, content: m.text, ...(m.image ? { image: m.image } : {}) })),
    }),
  });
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
    const piece = provider === "gemini"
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
  if (m.role === "user") {
    bubble.textContent = m.text;
    if (m.image) {
      const image = document.createElement("img");
      image.className = "message-image";
      image.src = m.image;
      image.alt = "تصویر پیوست‌شده";
      image.loading = "lazy";
      bubble.append(image);
    } else if (m.hasImage) {
      const label = document.createElement("small");
      label.className = "image-label";
      label.textContent = "📎 تصویر پیوست‌شده (برای حفظ حریم خصوصی در تاریخچه ذخیره نشده است)";
      bubble.append(label);
    }
  }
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
    if (m.text) el.insertAdjacentHTML("beforeend", '<button type="button" class="copy" data-copy="message">کپی</button><button type="button" class="copy speak" data-speak="message">پخش صوتی</button>');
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
      saveChats();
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
  $("send").disabled = !active && !$("input").value.trim() && !pendingImage;
  $("send").setAttribute("aria-label", active ? "توقف" : "ارسال");
}

function refresh() { renderHistory(); renderMessages(); renderStatus(); renderSend(); }

async function answer(chat) {
  const reply = { role: "assistant", text: "" };
  const history = chat.messages.filter((m) => m.text || m.image).map(({ role, text, image }) => ({ role, text, image }));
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
  saveChats();
  paint();
  renderSend();
}

function submit() {
  const input = $("input");
  const text = input.value.trim();
  if ((!text && !pendingImage) || active) return;
  if (!connected()) { openSettings(); return; }
  if (!current) {
    current = { title: text.slice(0, 40), messages: [] };
    chats.unshift(current);
  }
  current.messages.push({ role: "user", text: text || "لطفاً این تصویر را بررسی کن.", ...(pendingImage ? { image: pendingImage, hasImage: true } : {}) });
  pendingImage = null;
  updateImagePreview();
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
  } else if (button.dataset.speak === "message") {
    if (!("speechSynthesis" in window)) { button.textContent = "پشتیبانی نمی‌شود"; return; }
    const utterance = new SpeechSynthesisUtterance(button.closest(".msg").message.text);
    utterance.lang = "fa-IR";
    button.textContent = "در حال پخش…";
    utterance.onend = () => { button.textContent = "پخش صوتی"; };
    utterance.onerror = () => { button.textContent = "خطا در پخش"; };
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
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

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const mic = $("mic");
let recognition = null;
let recorder = null;
let recordingStream = null;
let audioChunks = [];
let recordingTimer = null;

function setMicState(recording) {
  mic.classList.toggle("listening", recording);
  mic.setAttribute("aria-label", recording ? "توقف ضبط" : "ورودی صوتی");
  mic.title = recording ? "برای پایان ضبط لمس کن" : "تبدیل گفتار به متن";
}

function stopRecording() {
  if (recorder && recorder.state !== "inactive") recorder.stop();
}

async function transcribeRecording(blob) {
  const form = new FormData();
  const extension = blob.type.includes("mp4") ? "mp4" : blob.type.includes("webm") ? "webm" : "audio";
  form.append("audio", blob, "jarvis-recording." + extension);
  const res = await fetch("/api/transcribe", { method: "POST", body: form });
  if (!res.ok) throw await failure(res);
  const data = await res.json();
  const input = $("input");
  input.value = [input.value.trim(), data.text.trim()].filter(Boolean).join(" ");
  grow();
  renderSend();
  input.focus();
}

async function startRecorder() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    alert("ضبط صدا در این مرورگر پشتیبانی نمی‌شود. در صورت امکان از مرورگر دیگری استفاده کن.");
    return;
  }
  try {
    recordingStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const candidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
    const mimeType = candidates.find((type) => MediaRecorder.isTypeSupported?.(type));
    recorder = new MediaRecorder(recordingStream, mimeType ? { mimeType } : undefined);
    audioChunks = [];
    recorder.ondataavailable = (event) => { if (event.data?.size) audioChunks.push(event.data); };
    recorder.onerror = () => { alert("ضبط صدا با خطا روبه‌رو شد."); };
    recorder.onstop = async () => {
      clearTimeout(recordingTimer);
      recordingTimer = null;
      setMicState(false);
      recordingStream?.getTracks().forEach((track) => track.stop());
      recordingStream = null;
      const blob = new Blob(audioChunks, { type: recorder.mimeType || "audio/webm" });
      audioChunks = [];
      if (!blob.size) return;
      mic.disabled = true;
      mic.title = "در حال تبدیل صدا به متن…";
      try { await transcribeRecording(blob); }
      catch (err) { alert(readable(err)); }
      finally { mic.disabled = false; mic.title = "تبدیل گفتار به متن"; }
    };
    recorder.start();
    setMicState(true);
    recordingTimer = setTimeout(stopRecording, 45000);
  } catch (err) {
    recordingStream?.getTracks().forEach((track) => track.stop());
    recordingStream = null;
    setMicState(false);
    alert(err.name === "NotAllowedError" ? "دسترسی میکروفون داده نشد. مجوز میکروفون مرورگر را بررسی کن." : "شروع ضبط صدا ممکن نشد.");
  }
}

const canRecordAudio = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
let useRecorderFallback = !SpeechRecognition;

mic.addEventListener("click", () => {
  if (recorder && recorder.state !== "inactive") {
    stopRecording();
    return;
  }
  if (useRecorderFallback) {
    if (canRecordAudio) startRecorder();
    else alert("ورودی صوتی در این مرورگر پشتیبانی نمی‌شود.");
    return;
  }
  if (recognition) {
    recognition.stop();
    recognition = null;
    return;
  }
  recognition = new SpeechRecognition();
  recognition.lang = "fa-IR";
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.onstart = () => setMicState(true);
  recognition.onresult = (event) => {
    const transcript = Array.from(event.results).map((item) => item[0].transcript).join("");
    $("input").value = transcript;
    grow();
    renderSend();
  };
  recognition.onerror = (event) => {
    setMicState(false);
    recognition = null;
    if (event.error !== "aborted" && canRecordAudio) {
      useRecorderFallback = true;
      mic.title = "تشخیص گفتار در دسترس نیست؛ برای ضبط صدا دوباره لمس کن";
      alert("تشخیص گفتار این مرورگر در دسترس نیست. دوباره دکمه میکروفون را لمس کن تا صدا ضبط و به متن تبدیل شود.");
    }
  };
  recognition.onend = () => { setMicState(false); recognition = null; };
  try {
    recognition.start();
  } catch {
    recognition = null;
    setMicState(false);
    if (canRecordAudio) {
      useRecorderFallback = true;
      mic.title = "ضبط صدا و تبدیل آن به متن";
    }
  }
});

if (!SpeechRecognition && !canRecordAudio) {
  mic.disabled = true;
  mic.title = "ضبط صدا در این مرورگر پشتیبانی نمی‌شود";
} else if (useRecorderFallback) {
  mic.title = "ضبط صدا و تبدیل آن به متن";
}

const imageFile = $("image-file");
const attachButton = $("attach");
const imagePreview = $("image-preview");

function updateImagePreview() {
  imagePreview.hidden = !pendingImage;
  if (pendingImage) {
    $("preview-image").src = pendingImage;
    $("preview-name").textContent = "تصویر آماده ارسال";
  } else {
    $("preview-image").removeAttribute("src");
    $("preview-name").textContent = "";
  }
  renderSend();
}

function readAndCompressImage(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(jpeg|png|webp)$/.test(file.type)) return reject(new Error("فقط تصویر JPG، PNG یا WebP مجاز است."));
    if (file.size > 10 * 1024 * 1024) return reject(new Error("حجم تصویر باید کمتر از ۱۰ مگابایت باشد."));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("خواندن تصویر ناموفق بود."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("فایل تصویر قابل خواندن نیست."));
      img.onload = () => {
        const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("پردازش تصویر در این مرورگر پشتیبانی نمی‌شود."));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.78));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

attachButton.addEventListener("click", () => imageFile.click());
imageFile.addEventListener("change", async () => {
  const file = imageFile.files?.[0];
  if (!file) return;
  attachButton.disabled = true;
  try {
    pendingImage = await readAndCompressImage(file);
    updateImagePreview();
  } catch (err) {
    alert(err.message);
  } finally {
    attachButton.disabled = false;
    imageFile.value = "";
  }
});
$("remove-image").addEventListener("click", () => {
  pendingImage = null;
  updateImagePreview();
});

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
  const ids = providerAvailability[provider] ? cfg.lists[provider] || [] : [];
  $("model").replaceChildren(...ids.map((id) => new Option(id, id)));
  $("model").value = cfg.models[provider] || "";
  $("model-row").hidden = !ids.length;
}

function showProvider() {
  attempt++;
  const p = $("provider").value;
  $("test").disabled = false;
  status(providerAvailability[p] ? "این سرویس در سرور پیکربندی شده است." : "این سرویس هنوز در Cloudflare پیکربندی نشده است.", providerAvailability[p] ? "ok" : "bad");
  showModels(p);
}

function openSettings() {
  drawer(false);
  $("provider").value = cfg.provider;
  showProvider();
  $("settings").showModal();
}

async function connect() {
  const p = $("provider").value;
  const mine = ++attempt;
  $("test").disabled = true;
  status("در حال بررسی اتصال امن سرور…");
  try {
    const res = await fetch("/api/models", { cache: "no-store" });
    if (!res.ok) throw new Error("سرور Jarvis در دسترس نیست.");
    const data = await res.json();
    if (mine !== attempt) return;
    providerAvailability = Object.fromEntries(Object.entries(data.providers || {}).map(([name, value]) => [name, Boolean(value.configured)]));
    for (const [name, value] of Object.entries(data.providers || {})) cfg.lists[name] = value.models || [];
    const ids = cfg.lists[p] || [];
    if (!providerAvailability[p]) {
      status("کلید این سرویس هنوز در Cloudflare Worker Secrets ثبت نشده است.", "bad");
      showModels(p);
      renderStatus();
      return;
    }
    if (!ids.length) { status("برای این سرویس مدلی تعریف نشده است.", "bad"); return; }
    cfg.provider = p;
    if (!ids.includes(cfg.models[p])) cfg.models[p] = preferred(p, ids);
    save("jarvis.cfg", cfg);
    showModels(p);
    renderStatus();
    status("اتصال سرور آماده است. مدل را انتخاب کن.", "ok");
  } catch (err) {
    if (mine === attempt) status(err.message || "ارتباط با سرور برقرار نشد.", "bad");
  } finally {
    if (mine === attempt) $("test").disabled = false;
  }
}

$("connect").onclick = openSettings;
$("open-settings-side").onclick = openSettings;
$("provider").onchange = showProvider;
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
  delete cfg.models[p]; delete cfg.lists[p];
  save("jarvis.cfg", cfg);
  showProvider();
  renderStatus();
  status("انتخاب مدل محلی پاک شد.", "ok");
};

/* ---------- Safe, user-confirmed browser actions ---------- */
const toolsDialog = $("tools-dialog");
$("tools-open").addEventListener("click", () => toolsDialog.showModal());
$("tools-close").addEventListener("click", () => toolsDialog.close());

$("web-search").addEventListener("click", () => {
  const query = $("web-query").value.trim();
  if (!query) { alert("ابتدا عبارت جستجو را وارد کن."); return; }
  if (!confirm("جستجوی وب در یک زبانه جدید باز شود؟")) return;
  const target = "https://www.google.com/search?q=" + encodeURIComponent(query);
  window.open(target, "_blank", "noopener,noreferrer");
});

$("open-link").addEventListener("click", () => {
  const raw = $("open-url").value.trim();
  let target;
  try { target = new URL(raw); } catch { alert("نشانی اینترنتی معتبر نیست."); return; }
  if (target.protocol !== "https:") { alert("فقط نشانی‌های امن HTTPS مجاز هستند."); return; }
  if (!confirm("این نشانی در زبانه جدید باز شود؟\\n" + target.href)) return;
  window.open(target.href, "_blank", "noopener,noreferrer");
});

$("copy-last").addEventListener("click", async () => {
  const last = [...(current?.messages || [])].reverse().find((m) => m.role === "assistant" && m.text);
  if (!last) { alert("هنوز پاسخی برای کپی وجود ندارد."); return; }
  try {
    await navigator.clipboard.writeText(last.text);
    alert("آخرین پاسخ کپی شد.");
  } catch { alert("مرورگر اجازه دسترسی به کلیپ‌بورد نداد."); }
});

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

fetch("/api/models", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).then((data) => {
  if (!data?.providers) return;
  providerAvailability = Object.fromEntries(Object.entries(data.providers).map(([name, value]) => [name, Boolean(value.configured)]));
  for (const [name, value] of Object.entries(data.providers)) cfg.lists[name] = value.models || [];
  if (!cfg.models[cfg.provider] && cfg.lists[cfg.provider]?.length) cfg.models[cfg.provider] = preferred(cfg.provider, cfg.lists[cfg.provider]);
  save("jarvis.cfg", cfg);
  renderStatus();
}).catch(() => {});
