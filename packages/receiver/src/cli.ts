#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPostgresSink } from '@kometolabs/mcp-analytics-postgres';
import { createOtlpHandler, createRejectionLog, serveOtlpReceiver } from './index.js';

/** Names the variables to fix; it never contains their values. */
export class ReceiverConfigurationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid analytics receiver configuration: ${problems.join('; ')}`);
    this.name = 'ReceiverConfigurationError';
  }
}

interface ReceiverEnvironment {
  projectId: string;
  writeKey: string;
  host: string;
  port: number;
  connectionString: string | undefined;
}

function configurationFromEnv(env: NodeJS.ProcessEnv): ReceiverEnvironment {
  const problems: string[] = [];
  const projectId = env.ANALYTICS_PROJECT_ID;
  if (projectId === undefined || projectId === '') problems.push('ANALYTICS_PROJECT_ID is required');
  else if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(projectId)) {
    problems.push('ANALYTICS_PROJECT_ID must be 1-64 letters, digits, underscores, dots, or hyphens');
  }
  const writeKey = env.ANALYTICS_WRITE_KEY;
  if (writeKey === undefined || writeKey === '') problems.push('ANALYTICS_WRITE_KEY is required');
  else if (!/^[\x21-\x7e]{16,4096}$/.test(writeKey)) {
    problems.push('ANALYTICS_WRITE_KEY must be 16-4096 printable ASCII characters without spaces');
  }
  const port = Number(env.ANALYTICS_PORT ?? 4318);
  if (!/^\d{1,5}$/.test(env.ANALYTICS_PORT ?? '4318') || port > 65_535) {
    problems.push('ANALYTICS_PORT must be an integer from 0 to 65535');
  }
  const host = env.ANALYTICS_HOST ?? '127.0.0.1';
  if (host === '') problems.push('ANALYTICS_HOST must not be empty');
  const database = env.ANALYTICS_DATABASE_URL === undefined ? 'DATABASE_URL' : 'ANALYTICS_DATABASE_URL';
  const connectionString = env.ANALYTICS_DATABASE_URL ?? env.DATABASE_URL; // Otherwise standard PG* variables.
  if (connectionString !== undefined) {
    let valid = false;
    try {
      const protocol = new URL(connectionString).protocol;
      valid = protocol === 'postgres:' || protocol === 'postgresql:';
    } catch { /* reported below without the value */ }
    if (!valid) problems.push(`${database} must be a postgres:// or postgresql:// URL`);
  }
  if (env.PGPORT !== undefined && !/^\d{1,5}$/.test(env.PGPORT)) problems.push('PGPORT must be an integer');
  if (problems.length > 0) throw new ReceiverConfigurationError(problems);
  return { projectId: projectId!, writeKey: writeKey!, host, port, connectionString };
}

export async function startReceiverFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const config = configurationFromEnv(env);
  const configured = config.connectionString;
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
  // Rejected senders are visible to operators without logging bodies or keys.
  const rejections = createRejectionLog({ log: message => console.warn(message) });
  let serving;
  try {
    const handler = createOtlpHandler({
      projectId: config.projectId,
      writeKey: config.writeKey,
      sink: createPostgresSink((sql, values) => db.query(sql, values)),
      healthcheck: () => db.query('SELECT 1'),
      onResult: rejections.record,
    });
    serving = await serveOtlpReceiver({ handler, host: config.host, port: config.port });
  } catch (error) { rejections.close(); await db.end(); throw error; }
  let closing: Promise<void> | undefined;
  return { ...serving, close() {
    closing ??= (async () => {
      await serving.close();
      rejections.close();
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

// Installed bins are symlinks, so compare real paths rather than argv[1] as given.
const invokedPath = process.argv[1] === undefined ? undefined : (() => {
  try { return realpathSync(process.argv[1]!); } catch { return undefined; }
})();
if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url)) {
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
  }).catch((error: unknown) => {
    // Configuration errors name variables only; other errors may carry values.
    console.error(error instanceof ReceiverConfigurationError ? error.message
      : 'Analytics receiver failed to start. Check configuration and service access.');
    process.exitCode = 1;
  });
}
