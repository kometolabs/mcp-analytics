import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { decodeOtlpJson } from '../packages/sdk/dist/otlp-protocol.js';

// Real processes: an MCP client closes stdin, the event loop drains, and the
// SDK's beforeExit close delivers what the one-second timer has not sent yet.
const SECRET = 'stdio-exit-test-secret-at-least-32-bytes';

async function runServer(entry, env) {
  const child = spawn(process.execPath, [new URL(entry, import.meta.url).pathname],
    { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
  const responses = async count => {
    for (let wait = 0; stdout.trim().split('\n').filter(Boolean).length < count; wait++) {
      assert.ok(wait < 400, `no response: ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'claude-ai', version: '1' } } });
  await responses(1);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add_note', arguments: { title: 'PRIVATE_TITLE', text: 'PRIVATE_TEXT' } } });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'find_notes', arguments: { query: 'nothing' } } });
  await responses(3);
  child.stdin.end();
  const code = await new Promise(resolve => child.on('exit', resolve));
  return { code, stdout, stderr: stderr.trim() };
}

for (const [label, entry] of [['SDK v2', '../examples/minimal-server/dist/main.js'], ['SDK v1', '../examples/v1-server/dist/main.js']]) {
  test(`${label} stdio server: events reach the receiver when stdin closes; without configuration it serves normally`, async t => {
    const received = [];
    const receiver = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { received.push({ url: req.url, auth: req.headers.authorization, body }); res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
    });
    await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
    t.after(() => receiver.close());
    const url = `http://stdio-test-key@127.0.0.1:${receiver.address().port}/notes`;

    const configured = await runServer(entry, { MCP_ANALYTICS_URL: url, MCP_ANALYTICS_IDENTITY_SECRET: SECRET, NOTES_USER_ID: 'user-1' });
    assert.equal(configured.code, 0);
    assert.equal(configured.stderr, '');
    assert.ok(received.length >= 1);
    assert.ok(received.every(request => request.url === '/v1/logs' && request.auth === 'Bearer stdio-test-key'));
    const events = received.flatMap(request => decodeOtlpJson(JSON.parse(request.body)));
    assert.deepEqual(events.map(event => [event.toolName, event.outcome, event.clientApplication]),
      [['add_note', 'ok', 'claude'], ['find_notes', 'tool_error', 'claude']]);
    assert.ok(events.every(event => /^[a-f0-9]{64}$/.test(event.subjectHash)));
    assert.ok(!received.some(request => request.body.includes('PRIVATE_')));

    received.length = 0;
    const unconfigured = await runServer(entry, {});
    assert.equal(unconfigured.code, 0);
    assert.equal(unconfigured.stderr, 'MCP analytics disabled: MCP_ANALYTICS_URL is not set (or pass url, or endpoint and writeKey)');
    assert.equal(unconfigured.stdout.trim().split('\n').length, 3, 'every request answered');
    assert.equal(received.length, 0);
  });
}
