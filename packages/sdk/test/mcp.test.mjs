import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createAnalytics, hashSubject } from '../dist/index.js';
import { CLIENT_INFO_META_KEY, observeTools } from '../dist/mcp.js';

const secret = 'adapter-test-identity-secret-at-least-32-bytes';
const canary = 'PRIVATE_ARGUMENT_OR_TOKEN';

// Mirrors McpServer.registerTool's calling convention and its use of `this`.
class FakeServer {
  constructor(clientName) {
    this.tools = new Map();
    if (clientName) this.server = { getClientVersion: () => ({ name: clientName, version: '1' }) };
  }
  registerTool(name, config, callback) {
    this.tools.set(name, config.inputSchema ? (args, ctx) => callback(args, ctx) : (_args, ctx) => callback(ctx));
    return { name };
  }
  call(name, args, ctx) { return this.tools.get(name)(args, ctx); }
}

const envelope = name => ({ mcpReq: { envelope: { [CLIENT_INFO_META_KEY]: { name, version: '1.0' } } } });

function setup(options = {}) {
  const events = [];
  const diagnostics = [];
  const analytics = createAnalytics({ projectId: 'demo', serverId: 'mcp', environment: 'test', identitySecret: secret,
    clients: ['claude', 'chatgpt'], sources: ['direct'], flushIntervalMs: 0, env: {},
    onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    sink: async batch => { events.push(...batch); }, ...options });
  return { analytics, events, diagnostics };
}

test('wraps registerTool with and without an input schema, preserving arguments, context, and results', async () => {
  const { analytics, events, diagnostics } = setup();
  const server = new FakeServer();
  const seen = [];
  const register = observeTools(server, analytics, {
    subject: async ctx => ({ issuer: 'test-idp', id: ctx.http.authInfo.extra.userId }),
  });
  const result = { content: [{ type: 'text', text: canary }] };
  assert.deepEqual(register('create_report', { inputSchema: { type: 'object' } }, (args, ctx) => { seen.push([args, ctx]); return result; }), { name: 'create_report' });
  register('ping', {}, ctx => { seen.push([ctx]); return { content: [], isError: true }; });
  const ctx = { ...envelope('Claude'), http: { authInfo: { extra: { userId: 'user-1' } } } };
  const args = { title: canary };
  assert.equal(await server.call('create_report', args, ctx), result);
  assert.deepEqual(await server.call('ping', undefined, ctx), { content: [], isError: true });
  assert.deepEqual(seen, [[args, ctx], [ctx]]);
  await delay(1);
  await analytics.close();
  assert.deepEqual(events.map(event => [event.toolName, event.outcome, event.clientApplication]),
    [['create_report', 'ok', 'claude'], ['ping', 'tool_error', 'claude']]);
  assert.equal(events[0].subjectHash, hashSubject(secret, 'demo', { issuer: 'test-idp', id: 'user-1' }));
  assert.equal(JSON.stringify(events).includes(canary), false);
  assert.deepEqual(diagnostics, [], 'registered tools are allowlisted');
});

test('falls back to the legacy handshake client and lets context override defaults', async () => {
  const { analytics, events } = setup();
  const legacy = new FakeServer('ChatGPT');
  observeTools(legacy, analytics)('search', {}, () => 'ok');
  await legacy.call('search', undefined, { mcpReq: {} });
  const modern = new FakeServer('ChatGPT');
  observeTools(modern, analytics, { context: () => ({ clientApplication: 'claude', sourceTag: 'direct' }) })('search', {}, () => 'ok');
  await modern.call('search', undefined, envelope('chatgpt'));
  await analytics.close();
  assert.deepEqual(events.map(event => [event.clientApplication, event.sourceTag]), [['chatgpt', undefined], ['claude', 'direct']]);
});

test('thrown errors pass through; resolver failures affect only telemetry', async () => {
  const { analytics, events, diagnostics } = setup();
  const server = new FakeServer();
  const register = observeTools(server, analytics, { subject: () => { throw new Error(canary); } });
  const thrown = new Error('handler failure');
  register('fail', {}, () => { throw thrown; });
  register('works', {}, () => 'value');
  await assert.rejects(server.call('fail', undefined, {}), error => error === thrown);
  assert.equal(await server.call('works', undefined, {}), 'value');
  await analytics.close();
  await delay(1);
  assert.equal(events.length, 0);
  assert.deepEqual(diagnostics, [{ code: 'invalid_context', events: 1 }, { code: 'invalid_context', events: 1 }]);
});

test('rejects invalid servers, options, callbacks, and tool names at registration', () => {
  const { analytics } = setup();
  assert.throws(() => observeTools({}, analytics), /registerTool/);
  assert.throws(() => observeTools(new FakeServer(), {}), /analytics instance/);
  assert.throws(() => observeTools(new FakeServer(), analytics, { subject: 'invalid' }), /must be functions/);
  const register = observeTools(new FakeServer(), analytics);
  assert.throws(() => register('tool', {}, 'invalid'), /callback must be a function/);
  assert.throws(() => register(`${canary} name`, {}, () => {}), error => !error.message.includes(canary));
});
