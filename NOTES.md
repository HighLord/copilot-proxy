# Status & remaining work

_Last updated: 2026-11-23_

## Working
- Per-user Microsoft sign-in, no API key, no server-side browser. Identity = email from the
  captured Copilot token. A session arrives one of two ways: the browser extension's capture, or a
  person pasting the token themselves (web UI's "Paste a token instead" screen, or `/api/auth/manual`
  over curl). `COPILOT_MOCK=1` still drives a fake password/MFA flow for tests and local dev.
- Per-user preferences / memory / conversations under `data/users/<hash>/`; global admin settings in `data/admin.json`.
- Mock mode (`COPILOT_MOCK=1`) for deterministic testing.
- **Model selection** — the chat `tone` field now selects the mode on the wire: `Gpt_5_6_Chat`
  (quick) and `Gpt_5_6_Reasoning` (think), editable per mode in the Admin panel. API model aliases
  (`copilot`, `gpt-5.6`, `copilot-deep`, `gpt-5.6-think`, …) map to the same modes.
- **Reasoning surface** — Copilot's progress/search status messages are shown in the chat UI as a
  "Thought process" block, streamed as `reasoning_content` (OpenAI) / `thinking` blocks (Anthropic).
- **File uploads** — `POST /api/upload` and `POST /v1/files` upload to "Microsoft Copilot Chat
  Files" via Graph and attach as a `LocalFile` annotation (`attachments` array on `/chat` and the
  API). Annotation-id format verified against a captured HAR.
- **Delete sync (chat UI only)** — deleting a conversation in the chat UI also sends Copilot's
  `DeleteConversation` serverFn (TSS-framed, `x-route-id: chat-history`), auth'd by the
  `copilot.cloud.microsoft` session cookies captured at sign-in. Local delete is the source of
  truth; a Copilot sync failure is reported but never blocks the local delete. The `/v1` API is
  deliberately untouched.
- OpenAI- and Anthropic-compatible API under `/v1` (tool calling emulated via `<tool_call>` blocks).
- **API instructions** — the `/v1` API no longer injects any hardcoded guidance prose. The proxy
  owner's own instructions for the API side live in `data/admin.json` under `apiInstructions`,
  editable in the Admin panel ("API instructions"). The minimal `<tool_call>` format + tool list are
  still sent (the parser depends on them); the harness's own `system` prompt passes through untouched.
- **Browser-extension sign-in** — a Manifest V3 Chrome extension (`extension/`) captures the Copilot
  session from the user's own browser (Chathub `access_token`, `copilot.cloud.microsoft` cookies,
  MSAL refresh/Graph token) and posts it to `/api/auth/client`. Login then short-circuits to the
  captured session. There is no server-side browser at all — it was removed entirely; a user with
  no captured session and no pasted token simply cannot sign in yet. `COPILOT_CLIENT_KEY` (optional)
  gates both the extension's and the manual-paste route's ingest endpoint.

## Remaining / needs a live smoke test
1. **Token capture (real sign-in)** — the Chathub WebSocket token capture after a real sign-in has
   not been re-verified since 2026-11-17. Sign in fresh and confirm the token is captured.
2. **Uploads end-to-end** — the Graph upload + MSAL refresh-token capture (`scanMsal` in
   `authManager.js`) is implemented but unverified against a real Microsoft account. Sign in, attach
   a file in the chat UI, and confirm Copilot actually reads it; if the annotation id does not
   resolve, the SPO id reconstruction in `src/upload.js` is the first place to look.
3. **Delete sync end-to-end** — the Copilot-side delete is wired but UNVERIFIED. The captured
   `DeleteConversation` request carries Copilot's whole chat-history state plus an IC3 sync
   watermark; this proxy sends a minimal state with the watermark captured at sign-in (or a fresh
   one). Whether Copilot accepts that is unknown. Sign in, delete a proxy chat, then check
   copilot.cloud.microsoft that it is gone. If it 409s or no-ops, the likely fix is to capture the
   full history state at sign-in (`flow.chatSyncState` only stores the watermark today) and replay
   the chat list in `src/historyClient.js`.
4. **Extension capture end-to-end** — the `extension/` sign-in path is unit-tested server-side
   (ingest → login short-circuit) but the extension itself has not been exercised against a real
   Chrome + real Copilot session. Load it, sign into Copilot, confirm the popup shows all three
   checkmarks, and that the proxy web UI logs you in without a password prompt.
   - Found and fixed one concrete, high-confidence bug in this round: `background.js` defaulted
     `targetUrl` to `http://localhost:3000` and the popup pre-filled that value as if it were already
     configured, so a person who deployed the proxy anywhere else would have every push silently fail
     against their own machine, with nothing in the UI suggesting why. There's now no default, the
     popup warns when it's unset, and a "Test connection" button hits the proxy's `/health` directly.
     The webRequest-based capture itself (reading `access_token=` off the Chathub WebSocket URL) is
     unchanged and still needs a real session to confirm — if it's still not capturing after setting
     a correct Proxy URL and getting a green "Test connection", the next thing to check is whether
     Chrome's `webRequest` is firing for the `wss://` request at all (log `details.url` in
     `onBeforeRequest` to confirm), since that's the one piece of this file no one has watched fire
     against a real sign-in yet. The "Paste a token instead" screen in the web UI (new this round) is
     the reliable fallback either way.

## How to resume
- Run `node --test test/compat.test.js` (36 tests) — all pass.
- Sign in fresh (start the server, open the app, complete sign-in incl. 2FA), then attach a file to
  verify the upload path against the real OneDrive/Graph flow, and delete a chat to verify the
  Copilot-side delete.
