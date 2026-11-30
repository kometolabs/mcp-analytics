import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { verifyStandalone } from '../examples/demo/dist/verify.js';
import { createDemo, serveDemo, exerciseFetch } from '../examples/demo/dist/server.js';
import { dashboard, demoDashboard } from '../grafana/build-dashboard.mjs';

test('synthetic MCP → public SDK → OTLP receiver → PostgreSQL → all dashboard queries', { timeout: 60_000 }, async () => {
  const result = await verifyStandalone();
  assert.ok(result.fixtureEvents > 500);
  assert.equal(result.grafanaQueriesVerified, 44);
  assert.deepEqual(result.liveMcpOutcomes, ['ok', 'tool_error', 'exception']);
  assert.equal(result.metadataOnly, true);
  assert.equal(result.otlpExportVerified, true);
  assert.equal(result.otlpReceiverVerified, true);
  assert.equal(result.otlpProtobufVerified, true);
});

test('one provisioned dashboard stays in sync with its reviewed source', async () => {
  const artifact = JSON.parse(await readFile(new URL('../grafana/dashboards/overview.json', import.meta.url), 'utf8'));
  assert.deepEqual(artifact, JSON.parse(JSON.stringify(dashboard)));
  assert.equal(new Set(dashboard.panels.map(panel => panel.id)).size, dashboard.panels.length);
  for (let i = 0; i < dashboard.panels.length; i++) {
    const a = dashboard.panels[i].gridPos;
    for (const panel of dashboard.panels.slice(i + 1)) {
      const b = panel.gridPos;
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, 'panels must not overlap');
    }
  }
});

test('generic and demo dashboards differ only by the synthetic-data label', async () => {
  const artifact = JSON.parse(await readFile(new URL('../grafana/demo/overview.json', import.meta.url), 'utf8'));
  assert.deepEqual(artifact, JSON.parse(JSON.stringify(demoDashboard)));
  assert.equal(demoDashboard.uid, dashboard.uid);
  assert.equal(dashboard.panels[0].options.content, '## MCP analytics · ${project:text} · ${server:text}');
  assert.equal(demoDashboard.panels[0].options.content, `${dashboard.panels[0].options.content} · Synthetic demo`);
  assert.ok(!JSON.stringify(dashboard).toLowerCase().includes('synthetic'), 'the generic dashboard has no demo labels');
  assert.deepEqual(demoDashboard.tags, [...dashboard.tags, 'synthetic-demo']);
  const strip = value => ({ ...value, description: undefined, tags: undefined,
    panels: value.panels.map(panel => panel.type === 'text' ? { ...panel, options: undefined } : panel) });
  assert.deepEqual(strip(demoDashboard), strip(dashboard), 'panels, queries, and variables must be identical');
});

test('localhost MCP transport works and rejects cross-origin requests', async (t) => {
  const received = [];
  let demo;
  try { demo = await serveDemo(async events => { received.push(...events); }, 0); }
  catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('This environment blocks localhost TCP listeners; run this test in the Compose development environment.');
      return;
    }
    throw error;
  }
  try {
    const address = demo.server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}`;
    assert.deepEqual(await exerciseFetch(request => fetch(request), `${url}/mcp`), ['ok', 'tool_error', 'exception']);
    await demo.analytics.flush();
    assert.equal(received.length, 3);
    assert.ok(!JSON.stringify(received).includes('SENSITIVE_CANARY_NOT_ANALYTICS'));
    const denied = await fetch(`${url}/health`, { headers: { Origin: 'https://unrelated.example' } });
    assert.equal(denied.status, 403);
  } finally { await demo.close(); }
});

test('the MCP adapter reads the client from the real 2026-07-28 request envelope', async () => {
  const received = [];
  const demo = createDemo(async events => { received.push(...events); });
  try {
    const response = await demo.handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'search_documents' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'search_documents', arguments: { query: 'SENSITIVE_CANARY_NOT_ANALYTICS' },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'ChatGPT', version: '1.0.0' } } } }),
    }));
    assert.equal(response.status, 200);
    await demo.analytics.flush();
    assert.equal(received.length, 1);
    assert.equal(received[0].toolName, 'search_documents');
    assert.equal(received[0].clientApplication, 'chatgpt', 'the self-reported name maps to the configured alias ignoring case');
    assert.ok(received[0].subjectHash);
  } finally { await demo.close(); }
});
