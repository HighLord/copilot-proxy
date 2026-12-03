'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const config = require('../src/config');
const { buildUrl, buildChatArguments } = require('../src/copilotClient');
const mockClient = require('../src/mockClient');

const SESSION = { oid: 'oid-123', tid: 'tid-456', token: 'tok-abc' };

test('agent coder: config has CODER_AGENT and BillingInfo allowed message type', () => {
  assert.ok(config.CODER_AGENT.includes('@MOS3'));
  assert.ok(config.ALLOWED_MESSAGE_TYPES.includes('BillingInfo'));
});

test('agent coder: buildUrl switches between normal chat and Agent Coder', () => {
  const normal = buildUrl({
    session: SESSION,
    conversationId: 'conv-1',
    requestId: 'req-1',
    sessionId: 'sess-1',
  });
  const normalUrl = new URL(normal.url);
  assert.equal(normalUrl.searchParams.get('agent'), 'web');
  assert.equal(normalUrl.searchParams.get('gptId'), null);

  const coder = buildUrl({
    session: SESSION,
    conversationId: 'conv-1',
    requestId: 'req-1',
    sessionId: 'sess-1',
    agent: config.CODER_AGENT,
  });
  const coderUrl = new URL(coder.url);
  assert.equal(coderUrl.searchParams.get('agent'), 'Agent');
  assert.equal(coderUrl.searchParams.get('gptId'), config.CODER_AGENT);
});

test('agent coder: buildChatArguments sets threadLevelGptId and gpts, omits plugins', () => {
  const normalArgs = buildChatArguments({
    prompt: 'hello',
    requestId: 'req-1',
    sessionId: 'sess-1',
    mode: { id: 'quick' },
  });
  assert.deepEqual(normalArgs.threadLevelGptId, {});
  assert.equal(normalArgs.gpts, undefined);
  assert.deepEqual(normalArgs.plugins, [{ Id: 'BingWebSearch', Source: 'BuiltIn' }]);

  const expectedId = config.CODER_AGENT.replace(/@[^@]+$/, '');
  const coderArgs = buildChatArguments({
    prompt: 'write code',
    requestId: 'req-2',
    sessionId: 'sess-2',
    mode: { id: 'quick' },
    agent: config.CODER_AGENT,
  });
  assert.deepEqual(coderArgs.threadLevelGptId, { id: expectedId, source: 'MOS3' });
  assert.equal(coderArgs.plugins, undefined);
  assert.deepEqual(coderArgs.gpts, [{
    id: expectedId,
    compliantAgentName: '3PDeclarativeAgent',
    source: 'MOS3',
    version: '1.0.0',
    clientOverrides: { capabilities: [] },
    metaOSGlobalIdentifier: {
      metaOSSharedServicesTitleId: 'T_b79f21c7-24cb-fa4d-48b8-f7052bea670c',
      teamsAppId: config.CODER_AGENT_TEAMS_APP_ID,
      packageRelativeAgentId: 'd2fa365c-c4f6-41e1-89e7-d545851e9850',
    },
  }]);
});

test('agent coder: mockClient supports agent parameter', async () => {
  let out = '';
  await mockClient.streamChat({
    prompt: 'test',
    mode: { id: 'quick' },
    agent: config.CODER_AGENT,
    onDelta: (d) => { out += d; },
  });
  assert.match(out, /Agent Coder reply/);
});

test('agent coder: UI has toggleNormal and toggleCoder buttons', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="toggleNormal"/);
  assert.match(html, /id="toggleCoder"/);
});
