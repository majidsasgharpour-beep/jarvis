# Jarvis

Jarvis is a Persian, RTL-first assistant project hosted on Cloudflare Workers and Static Assets.

## Current structure

- `/chat/`: browser chat interface and installable PWA.
- `worker.js`: same-origin API gateway. Provider credentials stay in Cloudflare Worker secrets rather than browser storage.
- `wrangler.jsonc`: Worker + static asset configuration.
- Root landing page: the existing Pishran informational site is retained for now.

## Cloudflare setup

1. Install dependencies locally if needed: `npm install --save-dev wrangler`.
2. Add provider keys as Worker secrets (never commit keys):
   - `npx wrangler secret put OPENAI_API_KEY`
   - `npx wrangler secret put GEMINI_API_KEY`
   - `npx wrangler secret put OPENROUTER_API_KEY`
3. Deploy with `npx wrangler deploy`.
4. Check `https://YOUR-WORKER-DOMAIN/api/health`.

The API gateway currently accepts `POST /api/chat` with JSON:
```json
{
  "provider": "openai",
  "model": "gpt-4o-mini",
  "messages": [
    { "role": "user", "content": "سلام" }
  ]
}
```
Supported providers: `openai`, `openrouter`, and `gemini`. The gateway streams provider responses and does not accept arbitrary upstream URLs. Credentials are read only from Worker secrets.

## Security notes

- Do not put API keys in source files, chat messages, or browser localStorage.
- Keep provider keys in Cloudflare Worker secrets. The audio transcription endpoint uses OPENAI_API_KEY and never exposes it to the browser.
- The gateway validates provider, model identifier, message roles, message count, input size, and image data URLs. Image payloads are sent only to the selected AI provider.
- The chat compresses selected images in the browser before sending them. Image bytes are not saved to local chat history; only a placeholder remains after reload.
- The chat client now sends chat requests through this same-origin gateway; provider keys are no longer entered in the browser settings.
- Command execution must use a narrow, explicit allowlist and require confirmation for every action with external or irreversible effects. Arbitrary shell execution is out of scope.

## Current capability status

The existing chat UI is a static browser app. Persian speech input uses the browser Web Speech API where available; if it is missing or fails, supported browsers can fall back to recording up to 45 seconds and sending the audio to the Worker for Persian transcription through OpenAI Whisper. The Worker normalizes MediaRecorder MIME types, including codec parameters commonly attached to WebM recordings. The recording is not stored in chat history. This fallback requires OPENAI_API_KEY and microphone permission. Spoken assistant replies and image attachments for vision-capable models are also available. The chat includes a small allowlisted browser action palette: confirmed web search, opening HTTPS links, and copying the latest answer. These actions run only after user confirmation; arbitrary shell, filesystem, or unrestricted system commands are intentionally excluded.

## Local development

Run a local Worker preview with `npx wrangler dev`.
