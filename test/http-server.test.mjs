import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { closeAnalytics, hashSubject } from '../packages/sdk/dist/index.js';
import { decodeOtlpJson } from '../packages/sdk/dist/otlp-protocol.js';
import { createReportsHandler } from '../examples/http-server/dist/server.js';

const SECRET = 'http-server-test-secret-at-least-32-bytes';

function toolCall(id, name, args, { token, client } = {}) {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': name,
      ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: client ?? 'claude-ai', version: '1.0' },
    } } }),
  });
}

test('per-request servers behind bearer auth share one queue and record the verified user automatically', async t => {
  const received = [];
  const receiver = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { received.push({ auth: req.headers.authorization, body }); res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());
  // observe() reads the connection string and the identity secret from the environment.
  const env = { MCP_ANALYTICS_URL: `http://http-test-key@127.0.0.1:${receiver.address().port}/reports`, MCP_ANALYTICS_IDENTITY_SECRET: SECRET };
  const handler = createReportsHandler({ env, flushIntervalMs: 0 });
  try {
    const calls = [
      [toolCall(1, 'create_report', { title: 'PRIVATE_TITLE' }, { token: 'demo-token-alice' }), 200],
      [toolCall(2, 'list_reports', {}, { token: 'demo-token-bob', client: 'openai-mcp' }), 200],
      [toolCall(3, 'create_report', { title: 'PRIVATE_TITLE' }, { token: 'demo-token-alice', client: 'Visual Studio Code' }), 200],
      [toolCall(4, 'create_report', { title: 'PRIVATE_TITLE' }), 401],
      [toolCall(5, 'create_report', { title: 'PRIVATE_TITLE' }, { token: 'PRIVATE_FORGED_TOKEN' }), 401],
    ];
    for (const [request, status] of calls) {
      const response = await handler.fetch(request);
      assert.equal(response.status, status);
      if (status === 200) assert.equal((await response.json()).result.isError, undefined);
    }
    assert.equal(received.length, 0, 'per-request server closes do not flush');
  } finally {
    await handler.close();
    await closeAnalytics();
  }
  assert.equal(received.length, 1, 'one shared instance, one batch');
  assert.equal(received[0].auth, 'Bearer http-test-key');
  assert.ok(!received[0].body.includes('PRIVATE_'), 'no titles or tokens');
  const events = decodeOtlpJson(JSON.parse(received[0].body));
  assert.deepEqual(events.map(event => [event.toolName, event.clientApplication, event.projectId]),
    [['create_report', 'claude', 'reports'], ['list_reports', 'chatgpt', 'reports'], ['create_report', 'vscode', 'reports']]);
  const hash = id => hashSubject(SECRET, 'reports', { issuer: 'https://auth.example.test', id });
  assert.deepEqual(events.map(event => event.subjectHash), [hash('alice'), hash('bob'), hash('alice')]);
});
