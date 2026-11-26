'use strict';

// Copilot Proxy Bridge — MSAL content script.
//
// Runs on:
//   - copilot.cloud.microsoft
//   - copilot.com
//
// Reads the current page's localStorage and sessionStorage to capture:
//   1. MSAL refresh token
//   2. Files-scoped Graph access token
//   3. SharePoint my-site hostname
//   4. An MSAL account cache entry (username/localAccountId/realm) — the only way to learn the
//      signed-in email, name, oid and tid on copilot.com, whose Chathub access_token is an
//      encrypted JWE and so carries none of this itself.
//
// Sends the extracted data to the background service worker.

(function () {
  try {
    const found = {
      refresh: null,
      jwts: [],
      spoHost: null,
      account: null,
    };

    // Read both storage locations.
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < store.length; i += 1) {
        let key;
        let value;

        try {
          key = store.key(i);
          value = store.getItem(key);
        } catch {
          continue;
        }

        if (!key || !value) continue;

        let parsed = null;
        try {
          parsed = JSON.parse(value);
        } catch {
          // Plain storage value.
        }

        const secret = typeof parsed?.secret === 'string' ? parsed.secret : value;
        const credentialType = String(parsed?.credentialType ?? key).toLowerCase();

        if (!found.refresh && credentialType.includes('refreshtoken')) {
          found.refresh = secret;
        }

        if (secret.split('.').length === 3) {
          found.jwts.push(secret);
        }

        if (!found.spoHost) {
          const haystack = `${key} ${value}`;
          const match = haystack.match(/([a-z0-9.-]+-my\.sharepoint\.com)/i);
          if (match) found.spoHost = match[1].toLowerCase();
        }

        // MSAL's browser cache stores signed-in accounts as a separate entry type (no
        // `credentialType`/`secret`, unlike the token entries above): { username, localAccountId,
        // realm, name, ... }. `username` is the account's email and `realm` is the tenant (tid).
        if (
          !found.account
          && parsed
          && typeof parsed.username === 'string'
          && parsed.username.includes('@')
          && typeof parsed.localAccountId === 'string'
          && parsed.localAccountId
        ) {
          found.account = {
            email: parsed.username.toLowerCase(),
            name: typeof parsed.name === 'string' ? parsed.name : '',
            oid: parsed.localAccountId,
            tid: typeof parsed.realm === 'string' ? parsed.realm : '',
          };
        }
      }
    }

    // Identify the Files-scoped Graph token.
    let graphToken = null;
    let graphTokenExp = null;

    for (const jwt of found.jwts) {
      try {
        const b64 = jwt.split('.')[1]
          .replace(/-/g, '+')
          .replace(/_/g, '/');

        const claims = JSON.parse(
          atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')),
        );

        const scp = `${claims.scp ?? ''} ${claims.roles ?? ''}`
          .toLowerCase();

        const aud = String(claims.aud ?? '').toLowerCase();

        const isFiles = /files\.readwrite|myfiles\.(read|write)|sites\.readwrite/i.test(scp);
        const isGraph = /graph\.microsoft\.com|sharepoint/i.test(aud);

        if (isFiles && (isGraph || scp.includes('files'))) {
          graphToken = jwt;
          graphTokenExp = claims.exp ?? null;
          break;
        }
      } catch {
        // Not a decodable JWT.
      }
    }

    // Send extracted data to the background worker.
    if (found.refresh || graphToken || found.spoHost || found.account) {
      chrome.runtime.sendMessage({
        type: 'copilot-msal',
        data: {
          refreshToken: found.refresh,
          graphToken,
          graphTokenExp,
          spoHost: found.spoHost,
          account: found.account,
        },
      }).catch(() => {});
    }
  } catch {
    // Ignore extraction errors.
  }
})();
