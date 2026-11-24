'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const popupPath = path.join(__dirname, '..', 'extension', 'popup.html');

test('extension popup provides explicit readable light and dark themes', () => {
  const source = fs.readFileSync(popupPath, 'utf8');

  assert.match(source, /--popup-bg:/);
  assert.match(source, /--surface-bg:/);
  assert.match(source, /--field-bg:/);
  assert.match(source, /--text:/);
  assert.match(source, /--muted-text:/);
  assert.match(source, /--border:/);
  assert.match(source, /@media \(prefers-color-scheme: dark\)/);
  assert.match(source, /body\s*\{[^}]*background:\s*var\(--popup-bg\)/s);
  assert.match(source, /\.status\s*\{[^}]*background:\s*var\(--surface-bg\)/s);
  assert.match(source, /input\s*\{[^}]*background:\s*var\(--field-bg\)/s);
  assert.match(source, /button\s*\{[^}]*background:\s*var\(--button-bg\)/s);
  assert.doesNotMatch(source, /background:\s*#f6f6f6/);
  assert.doesNotMatch(source, /background:\s*#f2f2f2/);
  assert.match(source, /placeholder="https:\/\/ai\.webapps\.com\.ng"/);

  const background = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  assert.match(background, /const DEFAULTS = \{ targetUrl: 'https:\/\/ai\.webapps\.com\.ng', key: '' \}/);
  assert.doesNotMatch(background, /targetUrl: 'http:\/\/localhost:3000'/);
});
