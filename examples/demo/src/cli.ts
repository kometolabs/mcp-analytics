import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createPostgresSink, purgeEventsBefore } from '@mcp-analytics/postgres';
import { createFixtures, DEMO_SECRET, SETTINGS_SQL } from './fixtures.js';
import { exerciseFetch, serveDemo } from './server.js';

function pool(admin = false) {
  const url = new URL(admin
    ? process.env.ADMIN_DATABASE_URL ?? 'postgresql://postgres:local-demo-postgres@127.0.0.1:5439/mcp_analytics'
    : process.env.DATABASE_URL ?? 'postgresql://mcp_writer:local-demo-writer@127.0.0.1:5439/mcp_analytics');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/mcp_analytics') {
    throw new Error('Demo commands require a localhost mcp_analytics database');
  }
  return new pg.Pool({ connectionString: url.toString(), max: 4, connectionTimeoutMillis: 5000 });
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
  const db = pool(command === 'migrate' || command === 'retention');
  const query = (sql: string, values?: unknown[]) => db.query(sql, values);
  let serving = false;
  try {
    if (command === 'migrate') {
      for (const file of ['001-schema.sql', '002-demo-roles.sql']) {
        await db.query(await readFile(new URL(`../../../sql/${file}`, import.meta.url), 'utf8'));
      }
      await db.query(SETTINGS_SQL); console.log('Analytics schema and demo definition are ready.');
    } else if (command === 'seed') {
      const sink = createPostgresSink(query); const events = createFixtures(new Date(), secret);
      for (let i = 0; i < events.length; i += 100) await sink(events.slice(i, i + 100));
      console.log(`Seeded ${events.length} synthetic events. Repeating on the same UTC day is idempotent.`);
    } else if (command === 'retention') {
      await purgeEventsBefore(query, new Date(Date.now() - 30 * 86_400_000)); console.log('Applied the 30-day retention cutoff.');
    } else if (command === 'serve') {
      const demo = await serveDemo(createPostgresSink(query), Number(process.env.DEMO_PORT ?? 4318), secret);
      serving = true;
      console.log(`Synthetic MCP endpoint: http://127.0.0.1:${process.env.DEMO_PORT ?? 4318}/mcp`);
      console.log('Demo identity headers are fictional; this is not an authenticated production server.');
      const shutdown = async () => { try { await demo.close(); } finally { await db.end(); } };
      const onSignal = () => { void shutdown().catch(() => { console.error('Demo shutdown failed.'); process.exitCode = 1; }); };
      process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
      return;
    } else throw new Error('Choose migrate, seed, serve, exercise, verify, or retention');
  } finally { if (!serving) await db.end(); }
}

main().catch(() => { console.error('Demo command failed. Check local configuration and service health; no credentials or event payloads are logged.'); process.exitCode = 1; });
