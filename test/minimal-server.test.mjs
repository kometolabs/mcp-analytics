import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createAnalytics, hashSubject } from '../packages/sdk/dist/index.js';
import { createNotesServer } from '../examples/minimal-server/dist/server.js';

// The MCP SDK is the example's dependency, not the repository root's.
const { InMemoryTransport } = createRequire(new URL('../examples/minimal-server/package.json', import.meta.url))('@modelcontextprotocol/server');

const SECRET = 'minimal-server-test-secret-at-least-32-bytes';

test('the minimal server records each tool call through the adapter, without note text', async () => {
  const events = [];
  const analytics = createAnalytics({ projectId: 'notes', serverId: 'notes-example', environment: 'test',
    identitySecret: SECRET, clients: ['claude'], sink: async batch => { events.push(...batch); },
    flushIntervalMs: 0, env: {} });
  const server = createNotesServer(analytics, () => ({ issuer: 'notes-example', id: 'user-1' }));
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const responses = new Map();
  client.onmessage = message => { if ('id' in message) responses.set(message.id, message); };
  await server.connect(serverSide);
  await client.start();
  let id = 0;
  const request = async (method, params) => {
    const requestId = ++id;
    await client.send({ jsonrpc: '2.0', id: requestId, method, params });
    for (let wait = 0; !responses.has(requestId); wait++) {
      assert.ok(wait < 200, `${method}: no response`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return responses.get(requestId);
  };
  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'Claude', version: '1.0' } });
    assert.ok(init.result, JSON.stringify(init));
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools = await request('tools/list', {});
    assert.deepEqual(tools.result.tools.map(tool => tool.name).sort(), ['add_note', 'find_notes']);
    const call = (name, args) => request('tools/call', { name, arguments: args });
    assert.equal((await call('add_note', { title: 'PRIVATE_TITLE', text: 'PRIVATE_NOTE_TEXT' })).result.isError, undefined);
    assert.equal((await call('find_notes', { query: 'private_note' })).result.content[0].text, 'PRIVATE_TITLE');
    assert.equal((await call('find_notes', { query: 'missing' })).result.isError, true);
    await analytics.flush();
  } finally {
    await server.close();
    await analytics.close();
  }
  assert.deepEqual(events.map(event => [event.toolName, event.outcome]),
    [['add_note', 'ok'], ['find_notes', 'ok'], ['find_notes', 'tool_error']]);
  const subjectHash = hashSubject(SECRET, 'notes', { issuer: 'notes-example', id: 'user-1' });
  for (const event of events) {
    assert.equal(event.kind, 'tool_call');
    assert.equal(event.subjectHash, subjectHash);
    assert.equal(event.clientApplication, 'claude', 'the initialize clientInfo name maps through the client allowlist');
  }
  assert.ok(!JSON.stringify(events).includes('PRIVATE_'), 'no titles, note text, or queries in analytics');
});
