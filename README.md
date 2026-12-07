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
- Keep provider keys in Cloudflare Worker secrets.
- The gateway validates provider, model identifier, message roles, message count, and input size.
- The chat client now sends chat requests through this same-origin gateway; provider keys are no longer entered in the browser settings.
- Command execution must use a narrow, explicit allowlist and require confirmation for every action with external or irreversible effects. Arbitrary shell execution is out of scope.

## Current capability status

The existing chat UI is a static browser app. Persian speech input (where the browser supports Web Speech API) and spoken assistant replies are available in the chat UI. Image understanding and approved action tools remain follow-on work; they are not enabled merely by deploying this API gateway.

## Local development

Run a local Worker preview with `npx wrangler dev`.
