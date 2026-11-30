#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { createPostgresSink } from './postgres.js';
import { createOtlpHandler, createRejectionLog, serveOtlpReceiver } from './index.js';
import { describeInit, initDeployment, InitError } from './init.js';

export const RECEIVER_USAGE = `Usage: mcp-analytics-receiver [serve]
       mcp-analytics-receiver init <directory> [--project P] [--public-url URL] [--image IMAGE] [--force]

Commands:
  serve (default)
      Run the OTLP receiver. It reads MCP_ANALYTICS_PROJECT_ID,
      MCP_ANALYTICS_WRITE_KEY, MCP_ANALYTICS_HOST, MCP_ANALYTICS_PORT, and
      MCP_ANALYTICS_DATABASE_URL or the standard PG* variables.
  init <directory>
      Write a deployment: compose.yaml (PostgreSQL, migration, receiver,
      Grafana), the Grafana provisioning, and a private .env with fresh
      secrets. Prints the two settings your MCP server needs. Rerunning keeps
      .env; --force rewrites compose.yaml and the Grafana files.
      --project P       the accepted project (default: the directory name)
      --public-url URL  where applications reach the receiver (default http://localhost:4319)
      --image IMAGE     the receiver image (default: the published image of this version)
`;

/** Runs `init` and resolves to the process exit code. */
export async function runInit(argv: readonly string[], io: { stdout?: (text: string) => void; stderr?: (text: string) => void } = {}): Promise<number> {
  const { stdout = text => console.log(text), stderr = text => console.error(text) } = io;
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: {
      project: { type: 'string' }, 'public-url': { type: 'string' }, image: { type: 'string' }, force: { type: 'boolean' },
    } });
  } catch (error) {
    stderr(error instanceof Error ? error.message : 'Invalid arguments');
    return 2;
  }
  if (parsed.positionals.length !== 1) { stderr('init needs exactly one directory. Run mcp-analytics-receiver --help.'); return 2; }
  const { values } = parsed;
  try {
    const result = await initDeployment({ directory: parsed.positionals[0]!,
      ...(values.project === undefined ? {} : { project: values.project }),
      ...(values['public-url'] === undefined ? {} : { publicUrl: values['public-url'] }),
      ...(values.image === undefined ? {} : { image: values.image }),
      ...(values.force ? { force: true } : {}) });
    stdout(describeInit(result));
    return 0;
  } catch (error) {
    stderr(error instanceof InitError ? error.message : 'init failed. Check that the directory is writable.');
    return 1;
  }
}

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
  const projectId = env.MCP_ANALYTICS_PROJECT_ID;
  if (projectId === undefined || projectId === '') problems.push('MCP_ANALYTICS_PROJECT_ID is required');
  else if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(projectId)) {
    problems.push('MCP_ANALYTICS_PROJECT_ID must be 1-64 letters, digits, underscores, dots, or hyphens');
  }
  const writeKey = env.MCP_ANALYTICS_WRITE_KEY;
  if (writeKey === undefined || writeKey === '') problems.push('MCP_ANALYTICS_WRITE_KEY is required');
  else if (!/^[\x21-\x7e]{16,4096}$/.test(writeKey)) {
    problems.push('MCP_ANALYTICS_WRITE_KEY must be 16-4096 printable ASCII characters without spaces');
  }
  const port = Number(env.MCP_ANALYTICS_PORT ?? 4318);
  if (!/^\d{1,5}$/.test(env.MCP_ANALYTICS_PORT ?? '4318') || port > 65_535) {
    problems.push('MCP_ANALYTICS_PORT must be an integer from 0 to 65535');
  }
  const host = env.MCP_ANALYTICS_HOST ?? '127.0.0.1';
  if (host === '') problems.push('MCP_ANALYTICS_HOST must not be empty');
  const database = env.MCP_ANALYTICS_DATABASE_URL === undefined ? 'DATABASE_URL' : 'MCP_ANALYTICS_DATABASE_URL';
  const connectionString = env.MCP_ANALYTICS_DATABASE_URL ?? env.DATABASE_URL; // Otherwise standard PG* variables.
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
const [command, ...args] = process.argv.slice(2);
if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url) && command === 'init') {
  void runInit(args).then(code => { process.exitCode = code; });
} else if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url) && command !== undefined && command !== 'serve') {
  const help = ['--help', '-h', 'help'].includes(command);
  (help ? console.log : console.error)(help ? RECEIVER_USAGE.trimEnd() : `Unknown command: ${command}\n\n${RECEIVER_USAGE.trimEnd()}`);
  process.exitCode = help ? 0 : 2;
} else if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url)) {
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
