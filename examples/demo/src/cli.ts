import pg from 'pg';
import { runAdmin } from '@kometolabs/mcp-analytics-receiver/admin';
import { createOtlpSink } from '@kometolabs/mcp-analytics';
import { createFixtures, DEMO, DEMO_SECRET } from './fixtures.js';
import { exerciseFetch, serveDemo } from './server.js';

// The localhost guard belongs to the demo only; the admin CLI works anywhere.
function operatorClient() {
  const url = new URL(process.env.ADMIN_DATABASE_URL
    ?? 'postgresql://postgres:local-demo-postgres@127.0.0.1:5439/mcp_analytics');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/mcp_analytics') {
    throw new Error('Demo commands require a localhost mcp_analytics database');
  }
  return new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
}

function delivery() {
  const endpoint = new URL(process.env.ANALYTICS_OTLP_ENDPOINT ?? 'http://127.0.0.1:4319/v1/logs');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.pathname !== '/v1/logs') {
    throw new Error('Synthetic demo collection requires a localhost OTLP logs receiver');
  }
  return { endpoint: endpoint.toString(),
    writeKey: process.env.ANALYTICS_WRITE_KEY ?? 'local-demo-write-key-change-before-real-use' };
}

async function main() {
  const command = process.argv[2];
  const secret = process.env.ANALYTICS_IDENTITY_SECRET ?? DEMO_SECRET;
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
    const demo = await serveDemo(delivery(), Number(process.env.DEMO_PORT ?? 4318), secret);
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
