import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { createPostgresSink } from '@mcp-analytics/postgres';
import { createOtlpHandler, serveOtlpReceiver } from './index.js';

function connectionString(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.ANALYTICS_DATABASE_URL ?? env.DATABASE_URL;
  if (configured === undefined) return undefined; // Standard PG* environment variables.
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') throw new Error();
  } catch { throw new TypeError('Invalid analytics receiver database configuration'); }
  return configured;
}

export async function startReceiverFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const configured = connectionString(env);
  const db = new pg.Pool({
    ...(configured === undefined ? {} : { connectionString: configured }),
    max: 4, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30_000,
    query_timeout: 5000, statement_timeout: 5000,
    ...(env.PGHOST === undefined ? {} : { host: env.PGHOST }),
    ...(env.PGPORT === undefined ? {} : { port: Number(env.PGPORT) }),
    ...(env.PGDATABASE === undefined ? {} : { database: env.PGDATABASE }),
    ...(env.PGUSER === undefined ? {} : { user: env.PGUSER }),
    ...(env.PGPASSWORD === undefined ? {} : { password: env.PGPASSWORD }),
  });
  db.on('error', () => { console.error('Analytics database connection failed.'); });
  const port = Number(env.ANALYTICS_PORT ?? 4318);
  let serving;
  try {
    const handler = createOtlpHandler({
      projectId: env.ANALYTICS_PROJECT_ID ?? 'demo',
      writeKey: env.ANALYTICS_WRITE_KEY ?? '',
      sink: createPostgresSink((sql, values) => db.query(sql, values)),
      healthcheck: () => db.query('SELECT 1'),
    });
    serving = await serveOtlpReceiver({ handler, host: env.ANALYTICS_HOST ?? '127.0.0.1', port });
  } catch (error) { await db.end(); throw error; }
  let closing: Promise<void> | undefined;
  return { ...serving, close() {
    closing ??= (async () => {
      await serving.close();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          db.end(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Analytics database shutdown timed out')), 6000);
          }),
        ]);
      } finally { clearTimeout(timer); }
    })();
    return closing;
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startReceiverFromEnv().then(receiver => {
    console.log('Analytics OTLP receiver is listening.');
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      receiver.close().catch(() => {
        console.error('Analytics receiver shutdown failed.');
        process.exit(1);
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }).catch(() => {
    console.error('Analytics receiver failed to start. Check configuration and service access.');
    process.exitCode = 1;
  });
}
