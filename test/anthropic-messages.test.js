'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeAnthropic } = require('../src/compatApi');

test('anthropic: system-role entries in messages are folded into the system prompt', () => {
  const result = normalizeAnthropic({
    system: 'base',
    messages: [{ role: 'system', content: 'extra' }, { role: 'developer', content: [{ type: 'text', text: 'more' }] }, { role: 'user', content: 'hi' }],
  });
  assert.equal(result.system, 'base\n\nextra\n\nmore');
  assert.deepEqual(result.messages, [{ role: 'user', text: 'hi' }]);
});

test('anthropic: a bad message is reported by index and role, never by content', () => {
  assert.throws(
    () => normalizeAnthropic({ messages: [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'secret' }] }),
    (error) => error.status === 400 && /message 1 has role "tool"/.test(error.message) && !/secret/.test(error.message),
  );
  assert.throws(() => normalizeAnthropic({ messages: [null] }), /message 0 has null/);
});

test('anthropic: plain system string and no system role leave the system prompt unchanged', () => {
  assert.equal(normalizeAnthropic({ system: 'only', messages: [{ role: 'user', content: 'hi' }] }).system, 'only');
  assert.equal(normalizeAnthropic({ messages: [{ role: 'user', content: 'hi' }] }).system, '');
});

test('api default: every model name resolves to think mode unless it explicitly asks for quick', () => {
  const { resolveModeId } = require('../src/compatApi');
  for (const name of ['copilot', 'gpt-5.6', 'copilot-deep', 'claude-sonnet-4-5', 'whatever']) {
    assert.equal(resolveModeId(name), 'deep', name);
  }
  for (const name of ['copilot-quick', 'gpt-5.6-quick', 'gpt-5.6-chat']) {
    assert.equal(resolveModeId(name), 'quick', name);
  }
});
