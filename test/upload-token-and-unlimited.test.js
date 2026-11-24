'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

function jwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(claims)}.sig`;
}

function storage(entries) {
  const keys = Object.keys(entries);
  return {
    get length() { return keys.length; },
    key(index) { return keys[index] ?? null; },
    getItem(key) { return Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null; },
  };
}

test('extension extracts real upload credentials from nested MSAL cache records', async () => {
  const refreshToken = 'refresh-token-secret';
  const graphToken = jwt({
    aud: 'https://graph.microsoft.com',
    scp: 'Files.ReadWrite User.Read',
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  let captured = null;

  const sandbox = {
    window: {
      localStorage: storage({
        'msal.refreshToken': JSON.stringify({ credentialType: 'RefreshToken', secret: refreshToken }),
        'msal.accessToken': JSON.stringify({ credentialType: 'AccessToken', secret: graphToken, target: 'Files.ReadWrite User.Read' }),
        'sharepoint-record': JSON.stringify({ authority: 'https://tenant-my.sharepoint.com/path' }),
      }),
      sessionStorage: storage({}),
    },
    chrome: {
      runtime: {
        sendMessage(message) {
          captured = message;
          return Promise.resolve({ ok: true });
        },
      },
    },
    atob(value) { return Buffer.from(value, 'base64').toString('binary'); },
  };

  vm.runInNewContext(read('extension', 'content.js'), sandbox);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(captured.type, 'copilot-msal');
  assert.equal(captured.data.refreshToken, refreshToken);
  assert.equal(captured.data.graphToken, graphToken);
  assert.equal(captured.data.spoHost, 'tenant-my.sharepoint.com');
});

test('project has no configured or UI maximum-length limits', () => {
  const files = [
    ['src', 'config.js'],
    ['src', 'upload.js'],
    ['src', 'validate.js'],
    ['src', 'adminStore.js'],
    ['src', 'userStore.js'],
    ['src', 'server.js'],
    ['src', 'compatApi.js'],
    ['public', 'app.js'],
    ['public', 'api-keys.html'],
  ];
  const source = files.map((parts) => read(...parts)).join('\n');

  assert.doesNotMatch(source, /MAX_PROMPT_CHARS|API_MAX_PROMPT_CHARS|MAX_UPLOAD_BYTES|MAX_SYSTEM_PROMPT_CHARS|MAX_API_INSTRUCTIONS_CHARS|MAX_CUSTOM_INSTRUCTIONS_CHARS|MAX_MEMORY_ITEMS|MAX_MEMORY_CHARS|MEMORY_PROMPT_BUDGET_CHARS|MAX_TITLE_CHARS/);
  assert.doesNotMatch(source, /maxlength\s*=|maxlength\s*:|maxLength\s*=|maxLength\s*:/i);
  assert.doesNotMatch(source, /\.slice\(0,\s*20\)/);
  assert.doesNotMatch(source, /body\.length\s*>|buffer\.length\s*>/);
});
