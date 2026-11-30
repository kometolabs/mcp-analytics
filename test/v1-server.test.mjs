import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createAnalytics, hashSubject } from '../packages/sdk/dist/index.js';
import { createNotesServer } from '../examples/v1-server/dist/server.js';

// The MCP SDK v1 is the example's dependency, not the repository root's.
const { InMemoryTransport } = createRequire(new URL('../examples/v1-server/package.json', import.meta.url))('@modelcontextprotocol/sdk/inMemory.js');

const SECRET = 'v1-server-test-secret-at-least-32-bytes';
const TOKEN = 'PRIVATE_BEARER_TOKEN';

async function connect(options) {
  const server = createNotesServer(options);
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const responses = new Map();
  client.onmessage = message => { if ('id' in message) responses.set(message.id, message); };
  await server.connect(serverSide);
  await client.start();
  let id = 0;
  const request = async (method, params, authInfo) => {
    const requestId = ++id;
    await client.send({ jsonrpc: '2.0', id: requestId, method, params }, authInfo ? { authInfo } : undefined);
    for (let wait = 0; !responses.has(requestId); wait++) {
      assert.ok(wait < 200, `${method}: no response`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return responses.get(requestId);
  };
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'cursor-vscode', version: '1.0' } });
  assert.ok(init.result, JSON.stringify(init));
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { server, request };
}

test('the real MCP SDK v1 server records registerTool and tool() calls with the verified OAuth user', async () => {
  const events = [];
  const analytics = createAnalytics({ projectId: 'notes', identitySecret: SECRET, flushIntervalMs: 0, env: {},
    sink: async batch => { events.push(...batch); } });
  const { server, request } = await connect({ analytics });
  const authInfo = { token: TOKEN, clientId: 'client', scopes: [], extra: { sub: 'alice', iss: 'https://idp.test' } };
  try {
    const tools = await request('tools/list', {});
    assert.deepEqual(tools.result.tools.map(tool => tool.name).sort(), ['add_note', 'count_notes', 'find_notes']);
    const call = (name, args, auth = authInfo) => request('tools/call', { name, arguments: args }, auth ?? undefined);
    assert.equal((await call('add_note', { title: 'PRIVATE_TITLE', text: 'PRIVATE_NOTE_TEXT' })).result.isError, undefined);
    assert.equal((await call('find_notes', { query: 'private_note' })).result.content[0].text, 'PRIVATE_TITLE');
    assert.equal((await call('find_notes', { query: 'missing' })).result.isError, true);
    assert.equal((await call('count_notes', {}, null)).result.content[0].text, '1');
    // Invalid arguments are rejected by the SDK before the handler; no tool_call is recorded.
    const invalid = await call('add_note', { title: '' });
    assert.ok(invalid.error || invalid.result?.isError);
  } finally {
    await server.close();
  }
  assert.deepEqual(events.map(event => [event.toolName, event.outcome, event.clientApplication]), [
    ['add_note', 'ok', 'cursor'], ['find_notes', 'ok', 'cursor'], ['find_notes', 'tool_error', 'cursor'], ['count_notes', 'ok', 'cursor'],
  ], 'closing the only server flushed every event');
  const alice = hashSubject(SECRET, 'notes', { issuer: 'https://idp.test', id: 'alice' });
  assert.deepEqual(events.map(event => event.subjectHash), [alice, alice, alice, undefined]);
  assert.ok(!JSON.stringify(events).includes('PRIVATE_'), 'no titles, note text, queries, or tokens in analytics');
  await analytics.close();
});

test('a v1 user resolver receives the v1 extra as its context', async () => {
  const events = [];
  const analytics = createAnalytics({ projectId: 'notes', identitySecret: SECRET, flushIntervalMs: 0, env: {},
    sink: async batch => { events.push(...batch); } });
  const seen = [];
  const { server, request } = await connect({ analytics, user: extra => { seen.push(typeof extra.requestId); return extra.authInfo?.extra?.sub; } });
  try {
    await request('tools/call', { name: 'count_notes', arguments: {} }, { token: TOKEN, clientId: 'c', scopes: [], extra: { sub: 'bob' } });
  } finally {
    await server.close();
  }
  assert.deepEqual(seen, ['number']);
  assert.equal(events[0].subjectHash, hashSubject(SECRET, 'notes', { issuer: 'notes', id: 'bob' }));
  await analytics.close();
});
