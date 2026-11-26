'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { parseClaims, identityFromClaims } = require('./identity');
const { writeJsonAtomicSync, readJsonSync } = require('./fsUtil');

const AUTH_DIR = path.join(config.DATA_DIR, 'auth');
const SESSIONS_DIR = path.join(AUTH_DIR, 'sessions');
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

class NeedsLoginError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NeedsLoginError';
    this.status = 401;
    this.needsLogin = true;
  }
}

class LoginError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LoginError';
    this.status = 400;
  }
}

const emailKey = (email) => crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 32);
const sessionFile = (email) => path.join(SESSIONS_DIR, `${emailKey(email)}.json`);

// lowercased email -> { oid, tid, exp, email, name, token, savedAt }
const sessions = new Map();
// loginId -> in-flight login flow
const flows = new Map();
// loginId -> flow that has ended (done or error). Kept briefly so a client polling for the outcome can
// still read it after the flow has been closed.
const finished = new Map();
const FINISHED_TTL_MS = 5 * 60_000;
const MOCK_STEP_DELAY_MS = 1500;

// ---------- session store ----------

function loadSessions() {
  for (const name of fs.readdirSync(SESSIONS_DIR)) {
    if (!name.endsWith('.json')) continue;
    const rec = readJsonSync(path.join(SESSIONS_DIR, name), null);
    if (rec && rec.email && rec.token) sessions.set(String(rec.email).toLowerCase(), rec);
  }
}

function saveSession(rec) {
  rec.email = String(rec.email).toLowerCase();
  writeJsonAtomicSync(sessionFile(rec.email), rec);
  sessions.set(rec.email, rec);
}

function sessionIsValid(rec) {
  return Boolean(rec && rec.token && (rec.exp - config.TOKEN_EXPIRY_SKEW_SECONDS) > Math.floor(Date.now() / 1000));
}

// Returns the Copilot session used to build the Chathub WebSocket. Throws when the user must sign in.
function getSession(email) {
  const rec = sessions.get(String(email).toLowerCase());
  if (!rec) throw new NeedsLoginError('Not signed in');
  if (!sessionIsValid(rec)) throw new NeedsLoginError('Session expired — sign in again');
  return {
    token: rec.token,
    oid: rec.oid,
    tid: rec.tid,
    email: rec.email,
    // Which site this session was captured from (copilot.cloud.microsoft or copilot.com); picks
    // the matching WebSocket Origin and clientInfo in copilotClient.js. Defaults to the original
    // site for sessions saved before this field existed.
    source: rec.source ?? 'copilot.cloud.microsoft',
    // Optional upload tokens (only present when captured at sign-in).
    refreshToken: rec.refreshToken ?? null,
    graphToken: rec.graphToken ?? null,
    graphTokenExp: rec.graphTokenExp ?? null,
    spoHost: rec.spoHost ?? null,
    // Optional chat-history (delete) context, captured at sign-in.
    serverFnCookies: rec.serverFnCookies ?? null,
    chatSyncState: rec.chatSyncState ?? null,
    clientEligibility: rec.clientEligibility ?? null,
    serverFnSessionId: rec.serverFnSessionId ?? null,
  };
}

function getStatus(email) {
  const rec = sessions.get(String(email).toLowerCase());
  if (!rec) return { set: false, expired: false, expiresAt: null, email: null, name: null, source: null };
  return {
    set: true,
    expired: !sessionIsValid(rec),
    expiresAt: rec.exp ? new Date(rec.exp * 1000).toISOString() : null,
    email: rec.email,
    name: rec.name,
    source: rec.source ?? 'copilot.cloud.microsoft',
  };
}

function dropSession(email) {
  sessions.delete(String(email).toLowerCase());
  try { fs.unlinkSync(sessionFile(email)); } catch { /* already gone */ }
}

// Ingests a session captured by the browser extension (no server-side Chromium). It writes to the
// same store a pasted token uses, so every downstream flow (chat/upload/delete) is unchanged.
function ingestClientSession(rec) {
  if (!rec || !rec.email || !rec.token) throw new LoginError('Captured session is missing an email or token');
  saveSession(rec);
}

// A valid session already in the store (from the extension or an earlier sign-in), or null.
function getCapturedSession(email) {
  const rec = sessions.get(String(email).toLowerCase());
  return rec && sessionIsValid(rec) ? { email: rec.email, name: rec.name } : null;
}

// ---------- mock login (COPILOT_MOCK=1) ----------

function mockToken(email) {
  const now = Math.floor(Date.now() / 1000);
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const claims = {
    oid: emailKey(email),
    tid: '00000000-0000-0000-0000-000000000000',
    exp: now + 3600,
    upn: email,
    email,
    name: String(email).split('@')[0],
  };
  return `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(claims)}.mock`;
}

function finishMock(flow) {
  const token = mockToken(flow.email);
  const rec = identityFromClaims(parseClaims(token), flow.email);
  saveSession({ ...rec, token, savedAt: new Date().toISOString() });
  flow.state = 'done';
  flow.email = rec.email;
  flow.name = rec.name;
  return endFlow(flow);
}

function startMockLogin(email) {
  const flow = { id: crypto.randomUUID(), email, state: 'password', mock: true, lastActivity: Date.now() };
  flows.set(flow.id, flow);
  return flow;
}

function mockSubmitPassword(flow, password) {
  // In mock mode the password "mfa" exercises the two-step path.
  if (password === 'mfa') { flow.state = 'mfa'; return flow; }
  return finishMock(flow);
}

function mockSubmitMfa(flow, code) {
  if (String(code).trim() !== '123456') { flow.state = 'mfa'; flow.error = 'Wrong code — use 123456 in mock mode'; return flow; }
  return finishMock(flow);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- login (browser-extension capture, or pasted manually) ----------
// There is no server-side browser and never launches one. A session only ever arrives two ways:
// ingestClientSession() above (POSTed by the extension or a manual paste), or, in COPILOT_MOCK=1,
// the fake password/MFA flow below used by the test suite and local development.

function realSignInRemoved() {
  throw new LoginError(
    'There is no server-side sign-in anymore. Install the browser extension to capture your session '
    + 'automatically (see the Sign in screen), or paste your Copilot token directly — look for '
    + '"Paste a token instead" on the same screen.',
  );
}

async function startLogin(email) {
  email = String(email).trim().toLowerCase();
  if (config.MOCK) return startMockLogin(email);
  realSignInRemoved();
}

// ---------- background variants ----------
// These return straight away with state "working" so the client can poll getFlowState() instead of
// holding a request open. Only mock mode ever actually does anything asynchronous here.

function runInBackground(flow, task) {
  flow.busy = true;
  flow.state = 'working';
  flow.error = undefined;
  Promise.resolve()
    .then(task)
    .catch((error) => {
      flow.state = 'error';
      flow.error = error.message;
      endFlow(flow);
    })
    .finally(() => {
      flow.busy = false;
      if (flow.state === 'working') { flow.state = 'error'; flow.error = 'Sign-in did not finish'; endFlow(flow); }
    });
  return flow;
}

function getOpenFlow(loginId) {
  const flow = flows.get(loginId);
  if (!flow) throw new LoginError(finished.get(loginId)?.error ?? 'Login session not found — start again');
  if (flow.busy) throw new LoginError('Still working on the previous step');
  return flow;
}

async function startLoginBackground(email) {
  email = String(email).trim().toLowerCase();
  if (!config.MOCK) realSignInRemoved();
  const flow = startMockLogin(email);
  return runInBackground(flow, async () => { await sleep(MOCK_STEP_DELAY_MS); flow.state = 'password'; });
}

function submitPasswordBackground(loginId, password) {
  const flow = getOpenFlow(loginId);
  if (!flow.mock) realSignInRemoved();
  return runInBackground(flow, async () => { await sleep(MOCK_STEP_DELAY_MS); mockSubmitPassword(flow, password); });
}

function submitMfaBackground(loginId, code) {
  const flow = getOpenFlow(loginId);
  if (!flow.mock) realSignInRemoved();
  return runInBackground(flow, async () => { await sleep(MOCK_STEP_DELAY_MS); mockSubmitMfa(flow, code); });
}

// Current state of a flow, whether it is still open or has just ended. null if unknown or expired.
function getFlowState(loginId) {
  return flows.get(loginId) ?? finished.get(loginId) ?? null;
}

async function submitPassword(loginId, password) {
  const flow = flows.get(loginId);
  if (!flow) throw new LoginError('Login session not found — start again');
  if (!flow.mock) realSignInRemoved();
  return mockSubmitPassword(flow, password);
}

async function submitMfa(loginId, code) {
  const flow = flows.get(loginId);
  if (!flow) throw new LoginError('Login session not found — start again');
  if (!flow.mock) realSignInRemoved();
  return mockSubmitMfa(flow, code);
}

function cancel(loginId) {
  flows.delete(loginId);
}

// Nothing to dispose without a server-side browser; kept so server.js's shutdown hook still has
// something safe to call.
function dispose() {
  flows.clear();
}

loadSessions();

module.exports = {
  NeedsLoginError,
  LoginError,
  startLogin,
  submitPassword,
  submitMfa,
  startLoginBackground,
  submitPasswordBackground,
  submitMfaBackground,
  getFlowState,
  cancel,
  dispose,
  getSession,
  getStatus,
  dropSession,
  ingestClientSession,
  getCapturedSession,
};
