import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { runAdmin } from '@kometolabs/mcp-analytics-receiver/admin';
import { createOtlpSink } from '@kometolabs/mcp-analytics';
import { createFixtures, DEMO, DEMO_SECRET } from './fixtures.js';
import { exerciseFetch, serveDemo } from './server.js';

// The synthetic demo only talks to local services: localhost, or the Compose
// service names of the repository's demo profile. The admin CLI works anywhere.
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

function operatorClient() {
  const url = new URL(process.env.MCP_ANALYTICS_ADMIN_DATABASE_URL
    ?? 'postgresql://postgres:local-demo-postgres@127.0.0.1:5439/mcp_analytics');
  if (![...LOCAL_HOSTS, 'postgres'].includes(url.hostname) || url.pathname !== '/mcp_analytics') {
    throw new Error('Demo commands require a local mcp_analytics database');
  }
  return new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
}

/** The demo reads the same connection string as any application. */
function delivery() {
  const url = new URL(process.env.MCP_ANALYTICS_URL ?? 'http://local-demo-write-key-change-before-real-use@127.0.0.1:4319/demo');
  if (![...LOCAL_HOSTS, 'receiver'].includes(url.hostname) || url.pathname.replace(/\/+$/, '') !== `/${DEMO.projectId}` || !url.username) {
    throw new Error('Synthetic demo collection requires a local receiver for the demo project');
  }
  return { endpoint: `${url.origin}/v1/logs`, writeKey: decodeURIComponent(url.username) };
}

/** A failure description built from fixed text, safe to print. */
class DemoStepError extends Error {}

/** A driver error code such as ECONNREFUSED or 28P01, never its message. */
function safeCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : '';
}

async function main() {
  const command = process.argv[2];
  const secret = process.env.MCP_ANALYTICS_IDENTITY_SECRET ?? DEMO_SECRET;
  if (command === 'verify') {
    const { verifyStandalone } = await import('./verify.js');
    console.log(JSON.stringify(await verifyStandalone(), null, 2)); return;
  }
  if (command === 'exercise') {
    const port = Number(process.env.DEMO_PORT ?? 4318);
    console.log('Synthetic MCP outcomes:', await exerciseFetch(request => fetch(request), `http://127.0.0.1:${port}/mcp`)); return;
  }
  if (command === 'seed') {
    // A recording fetch names the kind of a failed attempt (status, timeout,
    // network) without reading responses or exposing request contents.
    let lastAttempt = 'no request was sent';
    const recordingFetch: typeof fetch = async (input, init) => {
      try {
        const response = await fetch(input, init);
        lastAttempt = `HTTP ${response.status}`;
        return response;
      } catch (error) {
        lastAttempt = init?.signal?.aborted ? 'request timed out after 15 s' : 'network error (receiver unreachable)';
        throw error;
      }
    };
    // Generous for a receiver that is still warming up next to Grafana on a small machine.
    const sink = createOtlpSink({ ...delivery(), timeoutMs: 15_000, fetch: recordingFetch });
    const events = createFixtures(new Date(), secret);
    const batches = Math.ceil(events.length / 100);
    for (let batch = 0; batch < batches; batch++) {
      const slice = events.slice(batch * 100, batch * 100 + 100);
      try {
        await sink(slice);
      } catch {
        // Event IDs are stable, so a retry cannot duplicate stored events.
        console.error(`Seed batch ${batch + 1} of ${batches} failed (${lastAttempt}); retrying once.`);
        await delay(1000);
        try { await sink(slice); } catch { throw new DemoStepError(`seed batch ${batch + 1} of ${batches} failed twice (${lastAttempt})`); }
      }
    }
    console.log(`Sent ${events.length} synthetic events through OTLP. Repeating on the same UTC day is idempotent.`);
    return;
  }
  if (command === 'serve') {
    const demo = await serveDemo(delivery(), Number(process.env.DEMO_PORT ?? 4318), secret, process.env.DEMO_HOST ?? '127.0.0.1');
    console.log(`Synthetic MCP endpoint: http://127.0.0.1:${process.env.DEMO_PORT ?? 4318}/mcp`);
    console.log('Analytics delivery: OTLP/HTTP. Demo identity headers are fictional, not production authentication.');
    let closing = false;
    const onSignal = () => {
      if (closing) return;
      closing = true;
      void demo.close().catch(() => { console.error('Demo shutdown failed.'); process.exitCode = 1; });
    };
    process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
    return;
  }
  if (command !== 'migrate' && command !== 'retention') {
    throw new Error('Choose migrate, seed, serve, exercise, verify, or retention');
  }
  // Delegates to mcp-analytics-admin on one owner session.
  const client = operatorClient();
  try { await client.connect(); } catch (error) {
    throw new DemoStepError(`cannot connect to the demo database${safeCode(error)}`);
  }
  try {
    const steps = command === 'migrate'
      ? [['migrate'], ['configure', '--project', DEMO.projectId, '--server', DEMO.serverId,
        '--environment', DEMO.environment, '--value-tool', 'create_report']]
      : [['retention', '--days', '30']];
    for (const argv of steps) {
      const code = await runAdmin(argv, { query: (text, values) => client.query(text, values) });
      if (code !== 0) { process.exitCode = code; return; }
    }
  } finally { await client.end(); }
}

main().catch((error: unknown) => {
  // Only our own step messages are printed; other errors may carry values.
  const detail = error instanceof DemoStepError ? `: ${error.message}` : '';
  console.error(`Demo command failed${detail}. Check local configuration and service health; no credentials or event payloads are logged.`);
  process.exitCode = 1;
});
