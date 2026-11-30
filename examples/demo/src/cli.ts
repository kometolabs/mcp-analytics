import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { purgeEventsBefore } from '@mcp-analytics/postgres';
import { createOtlpSink } from '@mcp-analytics/sdk';
import { createFixtures, DEMO_SECRET, SETTINGS_SQL } from './fixtures.js';
import { exerciseFetch, serveDemo } from './server.js';

function operatorPool() {
  const url = new URL(process.env.ADMIN_DATABASE_URL
    ?? 'postgresql://postgres:local-demo-postgres@127.0.0.1:5439/mcp_analytics');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/mcp_analytics') {
    throw new Error('Demo commands require a localhost mcp_analytics database');
  }
  return new pg.Pool({ connectionString: url.toString(), max: 4, connectionTimeoutMillis: 5000 });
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
  const db = operatorPool();
  const query = (sql: string, values?: unknown[]) => db.query(sql, values);
  try {
    if (command === 'migrate') {
      for (const file of ['001-schema.sql', '002-demo-roles.sql']) {
        await db.query(await readFile(new URL(`../../../sql/${file}`, import.meta.url), 'utf8'));
      }
      await db.query(SETTINGS_SQL); console.log('Analytics schema and demo definition are ready.');
    } else {
      await purgeEventsBefore(query, new Date(Date.now() - 30 * 86_400_000)); console.log('Applied the 30-day retention cutoff.');
    }
  } finally { await db.end(); }
}

main().catch(() => { console.error('Demo command failed. Check local configuration and service health; no credentials or event payloads are logged.'); process.exitCode = 1; });
