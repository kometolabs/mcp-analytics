import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { verifyStandalone } from '../examples/demo/dist/verify.js';
import { serveDemo, exerciseFetch } from '../examples/demo/dist/server.js';
import { dashboard } from '../grafana/build-dashboard.mjs';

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
