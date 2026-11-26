'use strict';

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const config = require('./config');
const auth = require('./authManager');
const { sign, verify } = require('./sessionSecret');
const { parseClaims, identityFromClaims, inspectToken } = require('./identity');
const realClient = require('./copilotClient');
const mockClient = require('./mockClient');
const conversations = require('./conversationStore');
const adminStore = require('./adminStore');
const userStore = require('./userStore');
const { buildPreamble, composeMessage, hashText } = require('./prompts');
const apiKeys = require('./apiKeys');
const { createCompatRouter } = require('./compatApi');
const { uploadFile } = require('./upload');
const { deleteConversation } = require('./historyClient');

const { streamChat, CopilotError } = config.MOCK ? mockClient : realClient;

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL_ERROR = 500;
const { UUID_PATTERN } = conversations;

const app = express();
app.disable('x-powered-by');

// The tool API (OpenAI- and Anthropic-compatible) reads its own, much larger request bodies,
// so it is mounted before the small-limit JSON parser below.
app.use('/v1', createCompatRouter({
  streamChat,
  getSession: auth.getSession,
  getAdmin: adminStore.getAdmin,
  authenticate: apiKeys.authenticate,
  uploadFile,
  mock: config.MOCK,
}));

app.use(express.json({ limit: Infinity }));

// ---------- session cookie ----------

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key && !(key in out)) {
      try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
    }
  }
  return out;
}

function safeEqual(provided, expected) {
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function setSessionCookie(res, email) {
  res.setHeader('Set-Cookie',
    `${config.SESSION_COOKIE_NAME}=${encodeURIComponent(email)}.${sign(email)}; HttpOnly; Path=/; Max-Age=${Math.floor(config.SESSION_TTL_MS / 1000)}; SameSite=Lax`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${config.SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}

function currentUser(req) {
  const raw = parseCookies(req.headers.cookie)[config.SESSION_COOKIE_NAME];
  if (!raw) return null;
  const idx = raw.lastIndexOf('.');
  if (idx < 0) return null;
  let email;
  try { email = decodeURIComponent(raw.slice(0, idx)); } catch { return null; }
  const sig = raw.slice(idx + 1);
  return verify(email, sig) ? email.toLowerCase() : null;
}

function requireSession(req, res, next) {
  const email = currentUser(req);
  if (!email) {
    res.status(HTTP_UNAUTHORIZED).json({ error: 'Not signed in', needsLogin: true });
    return;
  }
  req.userEmail = email;
  next();
}

// Admin routes need a valid session, plus ADMIN_API_KEY when one is configured.
function requireAdmin(req, res, next) {
  requireSession(req, res, () => {
    if (config.ADMIN_API_KEY && !safeEqual(req.get('x-admin-key') ?? '', config.ADMIN_API_KEY)) {
      res.status(HTTP_FORBIDDEN).json({ error: 'Admin key required' });
      return;
    }
    next();
  });
}

const handler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// ---------- SSE helpers ----------

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ---------- auth (public) ----------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.get('/api/auth/status', (req, res) => {
  const email = currentUser(req);
  if (!email) return res.json({ signedIn: false, mock: config.MOCK });
  const st = auth.getStatus(email);
  return res.json({ signedIn: st.set && !st.expired, email, name: st.name, expiresAt: st.expiresAt, source: st.source, mock: config.MOCK });
});

const KNOWN_SESSION_SOURCES = new Set(['copilot.cloud.microsoft', 'copilot.com']);

// Builds the session identity for a captured token. copilot.cloud.microsoft tokens are
// conventional JWTs whose payload carries oid/tid/exp/email, so they are decoded as before.
// copilot.com tokens are encrypted JWEs — the Chathub WebSocket URL has no readable payload, so
// the extension instead parses oid/tid out of the WebSocket handshake URL itself and the caller
// must supply email (and may supply exp); see src/identity.js and the extension's background.js.
function resolveCapturedIdentity(body, token) {
  const inspected = inspectToken(token);

  if (inspected.format === 'jwt') {
    let claims;
    try {
      claims = parseClaims(token);
    } catch (error) {
      throw httpError(HTTP_BAD_REQUEST, error.message);
    }
    const email = String(body.email || claims.upn || claims.email || claims.preferred_username || '').toLowerCase();
    if (!email) throw httpError(HTTP_BAD_REQUEST, 'Could not determine the account email from the token');
    return identityFromClaims(claims, email);
  }

  if (inspected.format === 'jwe') {
    const oid = typeof body.oid === 'string' ? body.oid.trim() : '';
    const tid = typeof body.tid === 'string' ? body.tid.trim() : '';
    const email = String(body.email || '').trim().toLowerCase();
    if (!oid || !tid) {
      throw httpError(
        HTTP_BAD_REQUEST,
        'This is a copilot.com session token (encrypted JWE) — "oid" and "tid" from the WebSocket '
        + 'handshake URL are required alongside it. The browser extension supplies these '
        + 'automatically; a manual paste must include them too.',
      );
    }
    if (!email || !EMAIL_RE.test(email)) {
      throw httpError(HTTP_BAD_REQUEST, 'A valid "email" is required for a copilot.com session (its token does not carry one)');
    }
    const providedExp = Number(body.exp);
    const exp = Number.isFinite(providedExp) && providedExp > 0
      ? Math.floor(providedExp)
      : Math.floor(Date.now() / 1000) + config.JWE_SESSION_TTL_SECONDS;
    return { oid, tid, exp, email, name: String(body.name || '').trim() || email.split('@')[0] };
  }

  throw httpError(HTTP_BAD_REQUEST, 'Token is not a recognizable Copilot session token (expected a JWT or JWE access_token)');
}

// Ingest a captured Copilot session, either from the browser extension or pasted manually.
// `token` is the Chathub access_token (the credential that actually runs chat); `cookie` /
// `serverFnCookies` is the copilot.cloud.microsoft cookie header (delete flow); MSAL fields enable
// uploads. No server-side Chromium is involved.
async function ingestCaptured(req, res) {
  if (config.CLIENT_CAPTURE_KEY && !safeEqual(req.get('x-client-key') ?? '', config.CLIENT_CAPTURE_KEY)) {
    throw httpError(HTTP_FORBIDDEN, 'Client key required');
  }
  const body = req.body ?? {};
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!token) {
    const hasCookie = typeof (body.cookie ?? body.serverFnCookies) === 'string' && (body.cookie ?? body.serverFnCookies).trim();
    throw httpError(
      HTTP_BAD_REQUEST,
      hasCookie
        ? 'A session cookie alone cannot run Copilot chat — the Chathub access_token is required. Grab it from DevTools → Network → the substrate.office.com WebSocket → access_token=…, and send it as "token".'
        : 'token is required',
    );
  }
  const identity = resolveCapturedIdentity(body, token);
  const source = KNOWN_SESSION_SOURCES.has(body.source) ? body.source : 'copilot.cloud.microsoft';
  const rec = { ...identity, email: identity.email, token, source, savedAt: new Date().toISOString() };
  const cookie = body.cookie ?? body.serverFnCookies;
  if (typeof cookie === 'string' && cookie) rec.serverFnCookies = cookie;
  if (typeof body.refreshToken === 'string' && body.refreshToken) rec.refreshToken = body.refreshToken;
  if (typeof body.graphToken === 'string' && body.graphToken) { rec.graphToken = body.graphToken; rec.graphTokenExp = body.graphTokenExp ?? null; }
  if (typeof body.spoHost === 'string' && body.spoHost) rec.spoHost = body.spoHost;
  if (typeof body.clientEligibility === 'string' && body.clientEligibility) rec.clientEligibility = body.clientEligibility;
  if (typeof body.serverFnSessionId === 'string' && body.serverFnSessionId) rec.serverFnSessionId = body.serverFnSessionId;
  if (typeof body.chatSyncState === 'string' && body.chatSyncState) rec.chatSyncState = body.chatSyncState;
  auth.ingestClientSession(rec);
  res.json({ ok: true, email: rec.email, name: rec.name });
}

// The browser extension posts here.
app.post('/api/auth/client', handler(ingestCaptured));

// Manual fallback: a user can paste their credentials with curl and bypass the sign-in flow.
//   curl -X POST http://localhost:3000/api/auth/manual -H 'content-type: application/json' \
//     -d '{"email":"you@company.com","token":"<Chathub access_token>","cookie":"<copilot cookies>"}'
// Then open the web UI and sign in with the same email — login short-circuits to this session.
app.post('/api/auth/manual', handler(ingestCaptured));

app.post('/api/auth/login', handler(async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw httpError(HTTP_BAD_REQUEST, 'Enter a valid email address');
  // If a session was already captured (browser extension or an earlier sign-in), use it — no Chromium.
  const captured = auth.getCapturedSession(email);
  if (captured) {
    setSessionCookie(res, email);
    res.json({ loginId: crypto.randomUUID(), state: 'done', email, name: captured.name });
    return;
  }
  // There is no server-side browser (outside COPILOT_MOCK=1 for tests/local dev): startLogin and
  // startLoginBackground below throw a clear message pointing at the extension or the paste screen.
  // { async: true } returns at once with state "working"; poll GET /api/auth/flow/:id for the outcome.
  const flow = req.body?.async ? await auth.startLoginBackground(email) : await auth.startLogin(email);
  if (flow.state === 'done') setSessionCookie(res, flow.email);
  res.json({ loginId: flow.id, state: flow.state, email: flow.email, name: flow.name, error: flow.error });
}));

app.post('/api/auth/password', handler(async (req, res) => {
  const { loginId, password } = req.body ?? {};
  if (!loginId || typeof password !== 'string' || !password) throw httpError(HTTP_BAD_REQUEST, 'Password required');
  const flow = req.body?.async ? auth.submitPasswordBackground(loginId, password) : await auth.submitPassword(loginId, password);
  if (flow.state === 'done') setSessionCookie(res, flow.email);
  res.json({ state: flow.state, email: flow.email, name: flow.name, error: flow.error });
}));

app.post('/api/auth/mfa', handler(async (req, res) => {
  const { loginId, code } = req.body ?? {};
  if (!loginId || typeof code !== 'string' || !code.trim()) throw httpError(HTTP_BAD_REQUEST, 'Code required');
  const flow = req.body?.async ? auth.submitMfaBackground(loginId, code.trim()) : await auth.submitMfa(loginId, code.trim());
  if (flow.state === 'done') setSessionCookie(res, flow.email);
  res.json({ state: flow.state, email: flow.email, name: flow.name, error: flow.error });
}));

// Progress of a sign-in started with { async: true }. The loginId is an unguessable UUID, the same
// secret the password and MFA endpoints already rely on, and the session cookie is issued here once done.
app.get('/api/auth/flow/:loginId', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!UUID_PATTERN.test(req.params.loginId)) throw httpError(HTTP_BAD_REQUEST, 'loginId must be a UUID');
  const flow = auth.getFlowState(req.params.loginId);
  if (!flow) throw httpError(HTTP_NOT_FOUND, 'Login session not found — start again');
  if (flow.state === 'done') setSessionCookie(res, flow.email);
  res.json({ state: flow.state, email: flow.email, name: flow.name, error: flow.error });
});

app.post('/api/auth/cancel', (req, res) => {
  auth.cancel(req.body?.loginId);
  res.json({ ok: true });
});

app.post('/api/auth/signout', (req, res) => {
  const email = currentUser(req);
  if (email) auth.dropSession(email);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ---------- REST: bootstrap, conversations, preferences, memory ----------

const api = express.Router();
api.use(requireSession);

api.param('id', (_req, _res, next, id) => {
  next(UUID_PATTERN.test(id) ? undefined : httpError(HTTP_BAD_REQUEST, 'id must be a UUID'));
});

api.get('/bootstrap', (req, res) => {
  const admin = adminStore.getAdmin();
  const st = auth.getStatus(req.userEmail);
  res.json({
    appName: admin.appName,
    defaultMode: admin.defaultMode,
    modes: Object.entries(admin.modes).map(([id, mode]) => ({ id, label: mode.label, description: mode.description })),
    starters: admin.starters,
    preferences: userStore.publicPreferences(req.userEmail),
    identity: { email: req.userEmail, name: st.name },
    adminKeyRequired: Boolean(config.ADMIN_API_KEY),
    mock: config.MOCK,
    coderAgent: config.CODER_AGENT,
  });
});

api.get('/conversations', (req, res) => res.json({ conversations: conversations.list(req.userEmail) }));

api.get('/conversations/:id', handler(async (req, res) => {
  const conv = await conversations.get(req.userEmail, req.params.id);
  if (!conv) throw httpError(HTTP_NOT_FOUND, 'Conversation not found');
  const { injectedHash, ...visible } = conv;
  res.json(visible);
}));

api.patch('/conversations/:id', handler(async (req, res) => {
  const { title, pinned } = req.body ?? {};
  
  if (pinned !== undefined && typeof pinned !== 'boolean') {
    throw httpError(HTTP_BAD_REQUEST, 'pinned must be true or false');
  }
  const conv = await conversations.mutate(req.userEmail, req.params.id, (c) => {
    if (title !== undefined) c.title = title.trim();
    if (pinned !== undefined) c.pinned = pinned;
  });
  if (!conv) throw httpError(HTTP_NOT_FOUND, 'Conversation not found');
  res.json({ ok: true, title: conv.title, pinned: Boolean(conv.pinned) });
}));

// Deletes a conversation on Copilot's side, best-effort. The local store is the source of truth:
// a Copilot sync failure is reported but never blocks the local delete. In mock mode this is a no-op.
async function deleteOnCopilot(email, conversationId) {
  if (config.MOCK) return { attempted: false, deleted: false, error: null };
  try {
    const session = auth.getSession(email);
    await deleteConversation({ session, conversationId });
    return { attempted: true, deleted: true, error: null };
  } catch (error) {
    return { attempted: true, deleted: false, error: error.message };
  }
}

api.delete('/conversations/:id', handler(async (req, res) => {
  if (!(await conversations.remove(req.userEmail, req.params.id))) throw httpError(HTTP_NOT_FOUND, 'Conversation not found');
  const copilot = await deleteOnCopilot(req.userEmail, req.params.id);
  res.json({ ok: true, copilot });
}));

api.delete('/conversations', handler(async (req, res) => {
  const ids = conversations.list(req.userEmail).map((c) => c.id);
  const deleted = await conversations.removeAll(req.userEmail);
  const results = await Promise.allSettled(ids.map((id) => deleteOnCopilot(req.userEmail, id)));
  const copilot = { attempted: ids.length, deleted: 0, errors: [] };
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value?.deleted) copilot.deleted += 1;
    const msg = r.status === 'rejected' ? (r.reason?.message ?? 'unknown error') : (r.value?.error ?? null);
    if (msg) copilot.errors.push(msg);
  }
  res.json({ ok: true, deleted, copilot });
}));

api.get('/preferences', (req, res) => res.json(userStore.publicPreferences(req.userEmail)));
api.put('/preferences', (req, res) => res.json(userStore.updatePreferences(req.userEmail, req.body)));

api.get('/memories', (req, res) => res.json({ memories: userStore.listMemories(req.userEmail) }));
api.post('/memories', (req, res) => res.status(201).json(userStore.addMemory(req.userEmail, req.body?.text)));
api.patch('/memories/:id', (req, res) => {
  const memory = userStore.updateMemory(req.userEmail, req.params.id, req.body?.text);
  if (!memory) throw httpError(HTTP_NOT_FOUND, 'Memory not found');
  res.json(memory);
});
api.delete('/memories/:id', (req, res) => {
  if (!userStore.deleteMemory(req.userEmail, req.params.id)) throw httpError(HTTP_NOT_FOUND, 'Memory not found');
  res.json({ ok: true });
});
api.delete('/memories', (req, res) => {
  userStore.clearMemories(req.userEmail);
  res.json({ ok: true });
});

api.get('/keys', (req, res) => res.json({ keys: apiKeys.listKeys(req.userEmail) }));
api.post('/keys', (req, res) => res.status(201).json(apiKeys.createKey(req.userEmail, req.body?.label)));
api.delete('/keys/:id', (req, res) => {
  if (!apiKeys.revokeKey(req.userEmail, req.params.id)) throw httpError(HTTP_NOT_FOUND, 'Key not found');
  res.json({ ok: true });
});

// Upload a file to the Copilot uploads folder and get back the annotation used to attach it to a
// chat message. The request body is the raw file bytes; the filename comes from the query string.
api.post('/upload', express.raw({ type: () => true, limit: Infinity }), handler(async (req, res) => {
  const name = String(req.query?.name ?? '').trim();
  if (!name) throw httpError(HTTP_BAD_REQUEST, 'name query parameter is required');
  if (!req.body || req.body.length === 0) throw httpError(HTTP_BAD_REQUEST, 'Request body must be the file bytes');
  if (config.MOCK) {
    // Mock mode has no OneDrive; return a synthetic annotation so the UI flow can be exercised.
    const annotation = { id: `SPO_mock_${crypto.randomUUID()}`, text: name, url: `https://example.com/${encodeURIComponent(name)}`, messageAnnotationType: 'LocalFile' };
    res.status(201).json({ ok: true, name, url: annotation.url, annotation });
    return;
  }
  let session;
  try { session = auth.getSession(req.userEmail); } catch (error) { throw httpError(error.status ?? HTTP_UNAUTHORIZED, error.message); }
  const result = await uploadFile({
    session,
    name,
    data: req.body,
    mimeType: (req.get('content-type') || 'application/octet-stream').split(';')[0],
  });
  res.status(201).json({ ok: true, name: result.name, url: result.url, annotation: result.annotation });
}));

app.use('/api', api);

// ---------- admin ----------

const adminApi = express.Router();
adminApi.use(requireAdmin);
adminApi.get('/settings', (_req, res) => res.json(adminStore.getAdmin()));
adminApi.put('/settings', (req, res) => res.json(adminStore.updateAdmin(req.body)));
adminApi.post('/settings/reset', (_req, res) => res.json(adminStore.resetAdmin()));
app.use('/api/admin', adminApi);

// ---------- chat ----------

// Conversations with a turn in flight. A second turn on the same conversation would interleave replies.
const inFlight = new Set();

function makeTitle(prompt) {
  const oneLine = prompt.replace(/\s+/g, ' ').trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57).trimEnd()}...` : oneLine;
}

function badRequest(res, message) {
  res.status(HTTP_BAD_REQUEST).json({ error: message });
}

app.post('/chat', requireSession, async (req, res) => {
  const { prompt, conversationId: requestedId, mode: requestedMode, attachments: rawAttachments, agent: requestedAgent } = req.body ?? {};
  const admin = adminStore.getAdmin();

  if (requestedId !== undefined && !UUID_PATTERN.test(String(requestedId))) {
    badRequest(res, 'conversationId must be a UUID');
    return;
  }
  if (requestedMode !== undefined && !admin.modes[requestedMode]) {
    badRequest(res, `mode must be one of: ${Object.keys(admin.modes).join(', ')}`);
    return;
  }
  // Attachments are LocalFile annotations produced by POST /api/upload. Each needs an id, a name
  // and the file URL; messageAnnotationType is pinned to "LocalFile" so a caller cannot spoof it.
  const messageAnnotations = (Array.isArray(rawAttachments) ? rawAttachments : [])
    .map((a) => ({
      id: String(a?.id ?? '').trim(),
      text: String(a?.name ?? a?.text ?? '').trim(),
      url: String(a?.url ?? '').trim(),
      messageAnnotationType: 'LocalFile',
    }))
    .filter((a) => a.id && a.text);

  let session;
  if (!config.MOCK) {
    try {
      session = auth.getSession(req.userEmail);
    } catch (error) {
      res.status(error.status ?? HTTP_UNAUTHORIZED).json({ error: error.message, needsLogin: Boolean(error.needsLogin) });
      return;
    }
  }

  const conversationId = String(requestedId ?? crypto.randomUUID()).toLowerCase();
  if (inFlight.has(conversationId)) {
    res.status(HTTP_CONFLICT).json({ error: 'This conversation is still answering the previous message' });
    return;
  }

  const modeId = requestedMode ?? admin.defaultMode;
  const modeConfig = { ...admin.modes[modeId], id: modeId };
  // Resolve the agent: if the request says 'coder', use the configured CODER_AGENT id.
  const agentId = (requestedAgent === 'coder' && config.CODER_AGENT) ? config.CODER_AGENT : null;

  // Instructions are sent when the conversation starts and again whenever they change, because
  // Copilot keeps the earlier turns on its side and would otherwise never see the update.
  const preamble = buildPreamble({ admin, user: userStore.getUser(req.userEmail), modeId });
  const preambleHash = preamble ? hashText(preamble) : null;

  inFlight.add(conversationId);
  try {
    const existing = await conversations.get(req.userEmail, conversationId);
    const isNew = !existing;
    const needsPreamble = Boolean(preamble) && existing?.injectedHash !== preambleHash;
    const message = composeMessage({
      preamble: needsPreamble ? preamble : '',
      prompt,
      isUpdate: needsPreamble && (existing?.messages.length ?? 0) > 0,
    });

    const userMessage = { id: crypto.randomUUID(), role: 'user', text: prompt, createdAt: new Date().toISOString() };
    if (messageAnnotations.length) userMessage.attachments = messageAnnotations.map((a) => ({ name: a.text, url: a.url }));
    const assistantMessageId = crypto.randomUUID();
    await conversations.create(req.userEmail, conversationId);
    const afterUser = await conversations.mutate(req.userEmail, conversationId, (conv) => {
      if (conv.messages.length === 0) conv.title = makeTitle(prompt);
      if (agentId) conv.agent = agentId;
      conv.messages.push(userMessage);
    }, { touch: true });

    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    sendSse(res, 'meta', {
      conversationId,
      isNew,
      title: afterUser?.title ?? 'New chat',
      mode: modeId,
      agent: agentId ?? null,
      userMessageId: userMessage.id,
      assistantMessageId,
    });

    const abortController = new AbortController();
    res.on('close', () => abortController.abort());
    // Proxies close idle connections; a comment line keeps long "think deeper" runs alive.
    const heartbeat = setInterval(() => res.write(': ping\n\n'), config.SSE_HEARTBEAT_MS);

    const startedAt = Date.now();
    let text = '';
    let reasoning = '';
    let outcome = 'complete';
    let failure = null;
    try {
      await streamChat({
        session,
        prompt: message,
        conversationId,
        mode: modeConfig,
        messageAnnotations,
        agent: agentId,
        signal: abortController.signal,
        onDelta: (delta) => {
          text += delta;
          sendSse(res, 'delta', { text: delta });
        },
        onStatus: (status) => {
          // Copilot does not stream chain-of-thought; these progress/search messages are the
          // closest thing to "thinking" it exposes. Accumulated so the UI can show a thought process.
          reasoning += (reasoning ? '\n' : '') + status.text;
          sendSse(res, 'status', status);
          sendSse(res, 'reasoning', { text: status.text });
        },
      });
    } catch (error) {
      failure = error;
      outcome = abortController.signal.aborted ? 'stopped' : 'error';
    } finally {
      clearInterval(heartbeat);
    }

    // A failed turn that produced nothing leaves no trace, so the user can simply resend.
    const rollBack = outcome === 'error' && text === '';
    let nothingLeft = false;
    const saved = await conversations.mutate(req.userEmail, conversationId, (conv) => {
      if (rollBack) {
        conv.messages = conv.messages.filter((m) => m.id !== userMessage.id);
        nothingLeft = conv.messages.length === 0;
        return;
      }
      const reply = {
        id: assistantMessageId,
        role: 'assistant',
        text,
        mode: modeId,
        status: outcome,
        createdAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
      };
      if (agentId) reply.agent = agentId;
      if (reasoning) reply.reasoning = reasoning;
      if (outcome === 'error') reply.error = failure.message;
      conv.messages.push(reply);
      if (needsPreamble) conv.injectedHash = preambleHash;
    }, { touch: !rollBack });
    const conversationDeleted = nothingLeft && isNew;
    if (conversationDeleted) await conversations.remove(req.userEmail, conversationId);

    if (!res.writableEnded) {
      if (outcome === 'error') {
        const status = failure instanceof CopilotError ? failure.status : HTTP_INTERNAL_ERROR;
        sendSse(res, 'error', { status, message: failure.message, persisted: !rollBack, conversationDeleted });
      } else {
        sendSse(res, 'done', { assistantMessageId, title: saved?.title, status: outcome });
      }
    }
    res.end();
  } catch (error) {
    console.error('chat failed:', error);
    if (res.headersSent) {
      if (!res.writableEnded) sendSse(res, 'error', { status: HTTP_INTERNAL_ERROR, message: 'Internal error', persisted: false });
      res.end();
    } else {
      res.status(HTTP_INTERNAL_ERROR).json({ error: 'Internal error' });
    }
  } finally {
    inFlight.delete(conversationId);
  }
});

// ---------- static UI ----------

app.get('/health', (_req, res) => res.json({ ok: true }));

const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir, { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
// The UI used to live at /test.
app.get('/test', (_req, res) => res.redirect('/'));

// ---------- errors ----------

// eslint-disable-next-line no-unused-vars
app.use((error, _req, res, _next) => {
  const status = error.status ?? HTTP_INTERNAL_ERROR;
  if (status >= HTTP_INTERNAL_ERROR) console.error(error);
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).json({ error: status >= HTTP_INTERNAL_ERROR ? 'Internal error' : error.message });
});

if (require.main === module) {
  const server = app.listen(config.PORT, () => {
    console.log(`copilot-proxy listening on port ${config.PORT}${config.MOCK ? ' (MOCK Copilot)' : ''}`);
  });
  const shutdown = () => {
    auth.dispose();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = app;
