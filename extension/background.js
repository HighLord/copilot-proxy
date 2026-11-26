'use strict';

// Copilot Proxy Bridge — service worker.
//
// Captures three things from the user's own browser and pushes them to the proxy's /api/auth/client:
//   1. The Chathub access_token (from the WebSocket handshake URL) — needed for chat.
//   2. The copilot.cloud.microsoft / copilot.com cookies — needed for the chat-history delete flow.
//   3. The MSAL refresh token + Files-scoped Graph token (from the content script) — needed for uploads.
//
// Supports two Copilot sites:
//   - copilot.cloud.microsoft — its access_token is a conventional JWT; oid/tid/email/exp all come
//     from the token itself, decoded here only to confirm it looks real before sending it on.
//   - copilot.com — its access_token is an encrypted JWE, so oid/tid are instead read out of the
//     WebSocket handshake URL's path (…/Chathub/<oid>@<tid>?…), and email/name come from the MSAL
//     account entry the content script finds in the page's own storage, or the "Email" field in
//     the popup when that scan comes up empty.
//
// Nothing here touches the server's Chromium; the point is that the server no longer needs one.

const DEFAULTS = { targetUrl: 'https://ai.webapps.com.ng', key: '' };

async function getConfig() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { targetUrl: String(stored.targetUrl || DEFAULTS.targetUrl).replace(/\/+$/, ''), key: String(stored.key || '') };
}

async function getCapture() {
  const stored = await chrome.storage.local.get('capture');
  return stored.capture || {};
}

async function setCapture(partial) {
  const capture = { ...(await getCapture()), ...partial };
  await chrome.storage.local.set({ capture });
  return capture;
}

// base64url -> JSON, or null if it isn't decodable.
function decodeBase64UrlJson(segment) {
  try {
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')));
  } catch {
    return null;
  }
}

// Identifies the shape of a captured Chathub access_token:
//   - 'jwt': conventional signed token (header.payload.signature). copilot.cloud.microsoft's claims
//     (oid/tid/exp/email) are readable directly from it.
//   - 'jwe': encrypted token (header..encrypted-key.iv.ciphertext.tag, 5 segments). This is what
//     copilot.com sends; its payload cannot be decoded, only its header (alg/enc).
//   - null: neither shape — not a token this extension recognizes.
function decodeChatToken(token) {
  const parts = String(token).split('.');

  if (parts.length === 3) {
    const claims = decodeBase64UrlJson(parts[1]);
    if (!claims || !claims.oid || !claims.tid || !claims.exp) return null;
    return { format: 'jwt', claims };
  }

  if (parts.length === 5) {
    const header = decodeBase64UrlJson(parts[0]);
    if (!header || !header.alg || !header.enc) return null;
    return { format: 'jwe', claims: null };
  }

  return null;
}

// A Chathub WebSocket URL's path is always …/Chathub/<oid>@<tid>, whatever site opened it. This is
// the only readable source of oid/tid for a copilot.com (JWE) token, since its payload is encrypted.
const GUID_LIKE_RE = /^[0-9a-f-]{30,36}$/i;
function parseOidTidFromUrl(url) {
  try {
    const segments = url.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    const at = last.indexOf('@');
    if (at < 0) return null;
    const oid = last.slice(0, at);
    const tid = last.slice(at + 1);
    if (!GUID_LIKE_RE.test(oid) || !GUID_LIKE_RE.test(tid)) return null;
    return { oid, tid };
  } catch {
    return null;
  }
}

// Which site actually opened this WebSocket. `initiator` is the origin of the page that made the
// request and survives redirects; default to the original (and still most common) site when it's
// missing or doesn't match either supported site.
function sourceFromInitiator(details) {
  const initiator = String(details.initiator || details.documentUrl || '');
  if (/^https?:\/\/([^/]+\.)?copilot\.com(\/|$)/i.test(initiator)) return 'copilot.com';
  return 'copilot.cloud.microsoft';
}

async function pushToProxy() {
  const capture = await getCapture();
  if (!capture.token) return { ok: false, error: 'No token captured yet' };
  const { targetUrl, key } = await getConfig();
  const headers = { 'content-type': 'application/json' };
  if (key) headers['x-client-key'] = key;
  const payload = {
    token: capture.token,
    source: capture.source || 'copilot.cloud.microsoft',
    // A manual override (set in the popup) always wins, since it's the one thing a person can
    // correct by hand when the automatic scans below come up empty.
    email: capture.manualEmail || capture.email || '',
    name: capture.name || '',
    // Only meaningful (and only required by the backend) for a copilot.com/JWE token; harmless to
    // send alongside a copilot.cloud.microsoft/JWT token too, where the backend already has these
    // from the token itself and simply ignores them.
    oid: capture.oid || '',
    tid: capture.tid || '',
    serverFnCookies: capture.serverFnCookies || '',
    refreshToken: capture.refreshToken || '',
    graphToken: capture.graphToken || '',
    graphTokenExp: capture.graphTokenExp ?? null,
    spoHost: capture.spoHost || '',
    clientEligibility: capture.clientEligibility || '',
    serverFnSessionId: capture.serverFnSessionId || '',
    chatSyncState: capture.chatSyncState || '',
  };
  try {
    const res = await fetch(`${targetUrl}/api/auth/client`, { method: 'POST', headers, body: JSON.stringify(payload) });
    return { ok: res.ok, status: res.status, body: await res.text() };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function maybePush() {
  const capture = await getCapture();
  if (!capture.token) return;
  const result = await pushToProxy();
  await setCapture({ lastPush: { at: Date.now(), ok: result.ok, detail: result.ok ? 'sent' : (result.error || `HTTP ${result.status}`) } });
}

// 1. The Chathub access_token arrives in the query string of the WebSocket handshake (or, on some
//    builds, a fetch/XHR to substrate.office.com). Validate it decodes to a real token before use.
//    Both copilot.cloud.microsoft and copilot.com connect to this same substrate.office.com host.
chrome.webRequest.onBeforeRequest.addListener((details) => {
  try {
    const url = new URL(details.url);
    if (url.hostname !== 'substrate.office.com') return;

    const token = url.searchParams.get('access_token');
    if (!token) return;

    const decoded = decodeChatToken(token);
    if (!decoded) return;

    const claims = decoded.claims || {};
    const fromUrl = parseOidTidFromUrl(url);
    const source = sourceFromInitiator(details);

    const email = String(claims.upn || claims.email || claims.preferred_username || '').toLowerCase();
    const name = claims.name
      || (claims.given_name && claims.family_name ? `${claims.given_name} ${claims.family_name}` : '')
      || (email ? email.split('@')[0] : '');

    setCapture({
      token,
      tokenFormat: decoded.format,
      source,
      oid: fromUrl?.oid || '',
      tid: fromUrl?.tid || '',
      // A JWT's claims give us email/name directly. A JWE carries neither, so don't overwrite
      // whatever the MSAL account scan (content.js) or the popup's manual field already found.
      ...(email ? { email, name } : {}),
    }).then(maybePush);
  } catch {
    /* ignore */
  }
}, {
  urls: [
    'wss://substrate.office.com/*',
    'https://substrate.office.com/*',
  ],
});

// 2. The x-client-eligibility and x-session-id headers from serverFn calls (used by the delete flow).
chrome.webRequest.onSendHeaders.addListener((details) => {
  try {
    if (!new URL(details.url).pathname.includes('/_serverFn/')) return;
    const patch = {};
    for (const header of details.requestHeaders ?? []) {
      const name = header.name.toLowerCase();
      if (name === 'x-client-eligibility' && !patch.clientEligibility) patch.clientEligibility = header.value;
      if (name === 'x-session-id' && !patch.serverFnSessionId) patch.serverFnSessionId = header.value;
    }
    if (Object.keys(patch).length) setCapture(patch).then(maybePush);
  } catch { /* ignore */ }
}, {
  urls: [
    '*://copilot.cloud.microsoft/*',
    '*://copilot.com/*',
  ],
}, ['requestHeaders']);

async function captureCookies() {
  try {
    const domains = [
      'https://copilot.cloud.microsoft',
      'https://copilot.com',
    ];

    const allCookies = [];
    for (const domain of domains) {
      const cookies = await chrome.cookies.getAll({ url: domain });
      allCookies.push(...cookies);
    }
    if (!allCookies.length) return;

    // Remove duplicate cookies by name and domain.
    const uniqueCookies = [...new Map(allCookies.map((c) => [`${c.domain}:${c.name}`, c])).values()];
    const header = uniqueCookies.map((c) => `${c.name}=${c.value}`).join('; ');

    await setCapture({ serverFnCookies: header });
    await maybePush();
  } catch {
    /* ignore */
  }
}

chrome.cookies.onChanged.addListener((changeInfo) => {
  const domain = String(changeInfo.cookie?.domain ?? '');
  if (
    domain.includes('copilot.cloud.microsoft')
    || domain.includes('copilot.com')
    || domain.includes('microsoft.com')
  ) {
    captureCookies();
  }
});

// Merges data pushed by the content script. `account` (from an MSAL account cache entry) only
// fills in identity fields a copilot.com/JWE capture could not get from the token itself, and
// never overwrites values a JWT or the popup's manual override already supplied.
async function mergeMsalData(data) {
  const { account, ...rest } = data || {};
  const patch = { ...rest };
  if (account) {
    const current = await getCapture();
    if (!current.email && account.email) patch.email = account.email;
    if (!current.name && account.name) patch.name = account.name;
    if (!current.oid && account.oid) patch.oid = account.oid;
    if (!current.tid && account.tid) patch.tid = account.tid;
  }
  await setCapture(patch);
  await maybePush();
}

// Messages from the content script (MSAL refresh + Graph token + account) and the popup.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'copilot-msal') {
    mergeMsalData(message.data).then(() => sendResponse({ ok: true }));
    return true; // async response
  }
  if (message?.type === 'copilot-status') {
    Promise.all([getConfig(), getCapture()]).then(([config, capture]) => sendResponse({ config, capture }));
    return true; // async response
  }
  if (message?.type === 'copilot-save-config') {
    chrome.storage.local.set({ targetUrl: message.targetUrl, key: message.key }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === 'copilot-save-email') {
    setCapture({ manualEmail: String(message.email || '').trim().toLowerCase() }).then(() => maybePush()).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === 'copilot-capture-cookies') {
    captureCookies().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === 'copilot-push') {
    pushToProxy().then((result) => sendResponse(result));
    return true;
  }
});

// On startup, grab cookies in case the user is already signed in.
captureCookies();
