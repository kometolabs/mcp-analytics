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
    const sink = createOtlpSink(delivery());
    const events = createFixtures(new Date(), secret);
    for (let i = 0; i < events.length; i += 100) await sink(events.slice(i, i + 100));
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
  await client.connect();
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

main().catch(() => { console.error('Demo command failed. Check local configuration and service health; no credentials or event payloads are logged.'); process.exitCode = 1; });
