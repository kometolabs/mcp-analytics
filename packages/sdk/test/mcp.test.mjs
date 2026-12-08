import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { CLIENT_INFO_META_KEY, closeAnalytics, createAnalytics, hashSubject, observe } from '../dist/index.js';

const secret = 'adapter-test-identity-secret-at-least-32-bytes';
const canary = 'PRIVATE_ARGUMENT_OR_TOKEN';

// Mirrors McpServer.registerTool's calling convention: (args, ctx) with an
// input schema, otherwise (ctx), and a handle whose update() can rename a tool
// or replace its callback.
class FakeServer {
  constructor(clientName) {
    this._registeredTools = {};
    this.closed = 0;
    if (clientName) this.server = { getClientVersion: () => ({ name: clientName, version: '1' }) };
  }
  registerTool(name, config, callback) {
    const entry = { inputSchema: config.inputSchema, callback };
    this._registeredTools[name] = entry;
    const handle = { name, update: (updates) => {
      if (updates.callback) entry.callback = updates.callback;
      if (updates.name) { delete this._registeredTools[name]; this._registeredTools[updates.name] = entry; }
    } };
    return handle;
  }
  call(name, args, ctx) {
    const entry = this._registeredTools[name];
    return entry.inputSchema ? entry.callback(args, ctx) : entry.callback(ctx);
  }
  async close() { this.closed += 1; }
}

// SDK v1 adds tool(name, [description], [schema], [annotations], callback).
class FakeV1Server extends FakeServer {
  tool(name, ...rest) {
    const callback = rest.pop();
    const schema = rest.find(value => value && typeof value === 'object');
    return this.registerToolDirect(name, schema, callback);
  }
  registerToolDirect(name, schema, callback) {
    this._registeredTools[name] = { inputSchema: schema, callback };
    return { name };
  }
}

const envelope = name => ({ mcpReq: { envelope: { [CLIENT_INFO_META_KEY]: { name, version: '1.0' } } } });

function analyticsFor(options = {}) {
  const events = [];
  const diagnostics = [];
  const analytics = createAnalytics({ projectId: 'demo', serverId: 'mcp', environment: 'test', identitySecret: secret,
    sources: ['direct'], flushIntervalMs: 0, env: {},
    onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    sink: async batch => { events.push(...batch); }, ...options });
  return { analytics, events, diagnostics };
}

/** Captures stderr lines written while `run` executes. */
async function stderrOf(run) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    const text = String(chunk);
    if (text.startsWith('MCP analytics') || text.startsWith('mcp-analytics')) { lines.push(text.trimEnd()); return true; }
    return write.call(process.stderr, chunk, ...rest);
  };
  try { await run(); } finally { process.stderr.write = write; }
  return lines;
}

test('observe keeps registerTool call sites, arguments, context, and results; a string user is hashed in the project namespace', async () => {
  const { analytics, events, diagnostics } = analyticsFor();
  const server = new FakeServer();
  const seen = [];
  assert.equal(observe(server, { analytics, user: async ctx => ctx.http.authInfo.extra.userId }), server);
  const result = { content: [{ type: 'text', text: canary }] };
  assert.equal(server.registerTool('create_report', { inputSchema: { type: 'object' } }, (args, ctx) => { seen.push([args, ctx]); return result; }).name, 'create_report');
  server.registerTool('ping', {}, ctx => { seen.push([ctx]); return { content: [], isError: true }; });
  const ctx = { ...envelope('Claude'), http: { authInfo: { extra: { userId: 'user-1' } } } };
  const args = { title: canary };
  assert.equal(await server.call('create_report', args, ctx), result);
  assert.deepEqual(await server.call('ping', undefined, ctx), { content: [], isError: true });
  assert.deepEqual(seen, [[args, ctx], [ctx]]);
  await delay(1);
  await analytics.close();
  assert.deepEqual(events.map(event => [event.toolName, event.outcome, event.clientApplication]),
    [['create_report', 'ok', 'claude'], ['ping', 'tool_error', 'claude']]);
  assert.equal(events[0].subjectHash, hashSubject(secret, 'demo', { issuer: 'demo', id: 'user-1' }));
  assert.equal(JSON.stringify(events).includes(canary), false);
  assert.deepEqual(diagnostics, [], 'registered tools are allowlisted');
});

test('reported client names map through the built-in families; the handshake is the fallback; context overrides', async () => {
  const { analytics, events } = analyticsFor();
  const legacy = observe(new FakeServer('claude-ai'), { analytics });
  legacy.registerTool('search', {}, () => 'ok');
  await legacy.call('search', undefined, { mcpReq: {} });
  const modern = observe(new FakeServer('ChatGPT'), { analytics, context: () => ({ sourceTag: 'direct' }) });
  modern.registerTool('search', {}, () => 'ok');
  // `openai-mcp (Codex)` is what ChatGPT desktop and Codex CLI (through ChatGPT's connector) report.
  for (const name of ['cursor-vscode', 'Visual Studio Code', 'codex-mcp-client', 'gemini-cli', 'Zed', 'openai-mcp (Codex)', 'some-new-client']) {
    await modern.call('search', undefined, envelope(name));
  }
  const overridden = observe(new FakeServer(), { analytics, context: () => ({ clientApplication: 'goose' }) });
  overridden.registerTool('search', {}, () => 'ok');
  await overridden.call('search', undefined, envelope('cursor-vscode'));
  await analytics.close();
  assert.deepEqual(events.map(event => event.clientApplication),
    ['claude', 'cursor', 'vscode', 'codex', 'gemini', 'zed', 'chatgpt', 'unknown', 'goose']);
  assert.ok(events.slice(1, 8).every(event => event.sourceTag === 'direct'));
});

test('without clientInfo or a handshake, the User-Agent product names the client, as on stateless legacy requests', async () => {
  const { analytics, events, diagnostics } = analyticsFor();
  const http = ua => ({ req: new Request('https://mcp.example/mcp', { method: 'POST', headers: { 'user-agent': ua } }) });
  const stateless = observe(new FakeServer(), { analytics });
  stateless.registerTool('search', {}, () => 'ok');
  for (const ua of ['openai-mcp/1.0.0 (ChatGPT)', 'Cursor/2.4.28 (darwin arm64)', 'cursor/1.0.0', 'node']) {
    await stateless.call('search', undefined, { mcpReq: {}, http: http(ua) });
  }
  await stateless.call('search', undefined, { requestInfo: { headers: { 'user-agent': 'openai-mcp/1.0.0' } } });
  await stateless.call('search', undefined, { ...envelope('Claude Code'), http: http('openai-mcp/1.0.0') });
  const handshake = observe(new FakeServer('claude-ai'), { analytics });
  handshake.registerTool('search', {}, () => 'ok');
  await handshake.call('search', undefined, { mcpReq: {}, http: http('openai-mcp/1.0.0') });
  await analytics.close();
  assert.deepEqual(events.map(event => event.clientApplication),
    ['chatgpt', 'cursor', 'cursor', 'unknown', 'chatgpt', 'claude-code', 'claude']);
  assert.deepEqual(diagnostics, [{ code: 'unknown_client', events: 1 }]);
});

test('with an identity secret, the verified OAuth subject is used by default in either SDK version; user: false opts out', async () => {
  const { analytics, events } = analyticsFor();
  const v2 = observe(new FakeServer(), { analytics });
  v2.registerTool('search', {}, () => 'ok');
  await v2.call('search', undefined, { http: { authInfo: { token: canary, extra: { sub: 'user-1', iss: 'https://idp.example' } } } });
  await v2.call('search', undefined, { http: { authInfo: { token: canary, extra: { sub: 'user-2' } } } });
  await v2.call('search', undefined, { http: { authInfo: { token: canary, extra: { sub: 42 } } } });
  const v1 = observe(new FakeServer(), { analytics });
  v1.registerTool('search', {}, () => 'ok');
  await v1.call('search', undefined, { authInfo: { token: canary, extra: { sub: 'user-1', iss: 'https://idp.example' } } });
  const optedOut = observe(new FakeServer(), { analytics, user: false });
  optedOut.registerTool('search', {}, () => 'ok');
  await optedOut.call('search', undefined, { http: { authInfo: { extra: { sub: 'user-1' } } } });
  await analytics.close();
  const verified = hashSubject(secret, 'demo', { issuer: 'https://idp.example', id: 'user-1' });
  assert.deepEqual(events.map(event => event.subjectHash),
    [verified, hashSubject(secret, 'demo', { issuer: 'demo', id: 'user-2' }), undefined, verified, undefined]);
  assert.equal(JSON.stringify(events).includes(canary), false);

  // Without a secret, the automatic identity stays off and raises no diagnostic.
  const anonymous = analyticsFor({ identitySecret: undefined });
  const server = observe(new FakeServer(), { analytics: anonymous.analytics });
  server.registerTool('search', {}, () => 'ok');
  await server.call('search', undefined, { http: { authInfo: { extra: { sub: 'user-1' } } } });
  await anonymous.analytics.close();
  await delay(1);
  assert.equal(anonymous.events[0].subjectHash, undefined);
  assert.deepEqual(anonymous.diagnostics, []);
});

test('thrown errors pass through; resolver failures affect only telemetry', async () => {
  const { analytics, events, diagnostics } = analyticsFor();
  const server = observe(new FakeServer(), { analytics, user: () => { throw new Error(canary); } });
  const thrown = new Error('handler failure');
  server.registerTool('fail', {}, () => { throw thrown; });
  server.registerTool('works', {}, () => 'value');
  await assert.rejects(server.call('fail', undefined, {}), error => error === thrown);
  assert.equal(await server.call('works', undefined, {}), 'value');
  await analytics.close();
  await delay(1);
  assert.equal(events.length, 0);
  assert.deepEqual(diagnostics, [{ code: 'invalid_context', events: 1 }, { code: 'invalid_context', events: 1 }]);
});

test('v1 tool() overloads, update() renames and callback replacements, and repeated observe calls are each recorded once', async () => {
  const { analytics, events } = analyticsFor();
  const server = new FakeV1Server();
  observe(server, { analytics });
  observe(server, { analytics });
  server.tool('plain', () => 'ok');
  server.tool('described', 'A tool', { query: {} }, { readOnlyHint: true }, (args, extra) => args.query + extra.tag);
  const handle = server.registerTool('old_name', {}, () => 'first');
  handle.update({ name: 'new_name' });
  handle.update({ callback: () => 'second' });
  assert.equal(await server.call('plain', undefined, {}), 'ok');
  assert.equal(await server.call('described', { query: 'a' }, { tag: 'b' }), 'ab');
  assert.equal(await server.call('new_name', undefined, {}), 'second');
  await analytics.close();
  assert.deepEqual(events.map(event => event.toolName), ['plain', 'described', 'new_name']);
});

test('fail-open: missing or invalid configuration returns the server unpatched with one stderr line; strict throws', async t => {
  const original = FakeServer.prototype.registerTool;
  let server;
  const lines = await stderrOf(() => {
    for (let index = 0; index < 3; index++) {
      server = new FakeServer();
      assert.equal(observe(server, { env: {} }), server);
      assert.equal(server.registerTool, original, 'not patched when disabled');
    }
    observe(new FakeServer(), { env: { MCP_ANALYTICS_URL: `https://${canary}:password@example.test/demo` } });
    observe(new FakeServer(), { env: { MCP_ANALYTICS_URL: 'https://key@example.test/demo' }, user: 'invalid' });
    observe(null, { env: {} });
  });
  assert.deepEqual(lines, [
    'MCP analytics disabled: MCP_ANALYTICS_URL is not set (or pass url, or endpoint and writeKey)',
    'MCP analytics disabled: MCP_ANALYTICS_URL must look like https://<write-key>@<host>[:port][/base-path]/<project-id>, without a password, query, or fragment',
    'MCP analytics disabled: user must be a function or false',
    'MCP analytics disabled: observe requires an MCP server with registerTool',
  ], 'each distinct message once, never the value');
  assert.throws(() => observe(new FakeServer(), { env: {}, strict: true }), /Invalid analytics configuration: MCP_ANALYTICS_URL is not set/);
  assert.throws(() => observe(new FakeServer(), { env: { MCP_ANALYTICS_STRICT: '1' } }), /MCP_ANALYTICS_URL is not set/);
  t.after(() => closeAnalytics());
});

test('per-request servers share one queue; a single server flushes when it closes', async () => {
  const events = [];
  const sink = async batch => { events.push(...batch); };
  const options = { env: { MCP_ANALYTICS_PROJECT_ID: 'shared' }, sink, flushIntervalMs: 0, onDiagnostic: () => {} };
  const single = observe(new FakeServer(), options);
  single.registerTool('search', {}, () => 'ok');
  await single.call('search', undefined, {});
  await single.close();
  assert.equal(events.length, 1, 'closing the only server flushed its event');

  // A second server on the same configuration shares the instance; closes no longer flush.
  const second = observe(new FakeServer(), options);
  second.registerTool('search', {}, () => 'ok');
  await second.call('search', undefined, {});
  await second.close();
  assert.equal(events.length, 1, 'per-request closes leave batching to the interval');
  await closeAnalytics();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(event => [event.projectId, event.serverId, event.environment]),
    [['shared', 'default', 'production'], ['shared', 'default', 'production']]);
});

test('warns once about tools registered before observe and about names outside the alias rule', async () => {
  const { analytics, events } = analyticsFor({ onDiagnostic: () => {} });
  const lines = await stderrOf(async () => {
    const early = new FakeServer();
    early.registerTool('early', {}, () => 'ok');
    observe(early, { analytics });
    const server = observe(new FakeServer(), { analytics });
    server.registerTool(`${canary}/name`, {}, () => 'ok');
    await server.call(`${canary}/name`, undefined, {});
  });
  await analytics.close();
  assert.deepEqual(lines, [
    'MCP analytics: observe() was called after tools were registered; those tools are not recorded. Call observe() before registering tools.',
    'MCP analytics: a tool name is not a valid analytics alias (1-64 letters, digits, underscores, dots, or hyphens); its calls are recorded as __unknown_tool__.',
  ]);
  assert.deepEqual(events.map(event => event.toolName), ['__unknown_tool__']);
});

test('debug mode prints one metadata line per event and delivery, never values', async () => {
  const events = [];
  const lines = await stderrOf(async () => {
    const server = observe(new FakeServer(), { env: { MCP_ANALYTICS_PROJECT_ID: 'debugged', MCP_ANALYTICS_DEBUG: '1',
      MCP_ANALYTICS_IDENTITY_SECRET: secret }, sink: async batch => { events.push(...batch); }, flushIntervalMs: 0, user: () => canary });
    server.registerTool('search', { inputSchema: {} }, () => ({ content: [{ type: 'text', text: canary }] }));
    await server.call('search', { query: canary }, envelope('claude-ai'));
    await delay(1);
    await server.close();
  });
  assert.equal(lines.length, 3, lines.join('\n'));
  assert.equal(lines[0], 'mcp-analytics: observing tool calls');
  assert.match(lines[1], /^mcp-analytics: tool_call search ok \d+\.\d ms client=claude user=[a-f0-9]{12}$/);
  assert.equal(lines[2], 'mcp-analytics: sent 1 event');
  assert.ok(lines[1].endsWith(events[0].subjectHash.slice(0, 12)));
  assert.ok(lines.every(line => !line.includes(canary)));
  await closeAnalytics();
});

test('debug mode prints each retry with its HTTP status or the lack of a response', async t => {
  const responses = [
    () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }),
    () => { throw new TypeError(canary); },
    () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()());
  const lines = await stderrOf(async () => {
    const analytics = createAnalytics({ endpoint: 'http://localhost:4319/v1/logs', writeKey: 'test-write-key-not-a-production-secret',
      projectId: 'demo', tools: ['search'], debug: true, flushIntervalMs: 0, retryDelayMs: 1, env: {} });
    await analytics.observeTool('search', () => true);
    await analytics.flush();
    await analytics.close();
    let failed = false;
    const custom = createAnalytics({ projectId: 'demo', tools: ['search'], debug: true, flushIntervalMs: 0, retryDelayMs: 1, env: {},
      sink: async () => { if (!failed) { failed = true; throw new Error(canary); } } });
    await custom.observeTool('search', () => true);
    await custom.flush();
    await custom.close();
  });
  assert.deepEqual(lines.filter(line => !line.includes('tool_call')), [
    'mcp-analytics: retrying 1 event (HTTP 503)',
    'mcp-analytics: retrying 1 event (no response)',
    'mcp-analytics: sent 1 event',
    'mcp-analytics: retrying 1 event (sink error)',
    'mcp-analytics: sent 1 event',
  ]);
  assert.ok(lines.every(line => !line.includes(canary)));
});
