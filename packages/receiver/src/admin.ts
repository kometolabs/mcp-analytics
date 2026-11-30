#!/usr/bin/env node
import { readFile as readTextFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { configureDataset, DefinitionChangeError, deleteSubjectEvents, migrateSchema, purgeEventsBefore,
  SCHEMA_VERSION, type OwnerQuery } from './postgres.js';
import { hashSubject, type SubjectType } from '@kometolabs/mcp-analytics';

export const ADMIN_USAGE = `Usage: mcp-analytics-admin <command> [options]

Connects as the analytics database owner using MCP_ANALYTICS_ADMIN_DATABASE_URL or the
standard PG* variables. Credentials and event data are never printed.

Commands:
  migrate
      Apply the schema and roles in one transaction (safe to rerun). With
      MCP_ANALYTICS_WRITER_PASSWORD or MCP_ANALYTICS_READER_PASSWORD set, also
      enable login for mcp_writer (receiver) or mcp_reader (Grafana) with that
      password; rerunning with a new value rotates it.
  configure --project P --server S --environment E (--value-tool T | --application)
            [--existing-user-days N] [--retention-days N]
      Create a dataset's value definition. A definition cannot change later;
      only the existing-user window (default 14 days) can.
  retention [--days N]
      Delete events older than N days (default 30).
  forget-subject --project P (--subject-hash H | --issuer I [--tenant T] --id ID [--type T])
            [--key-version V]
      Delete one user's events. The --issuer form hashes the identity with
      MCP_ANALYTICS_IDENTITY_SECRET. Prints a JSON deletion record on stdout: keep
      it to reapply the deletion after restoring a backup.
  reapply-deletions FILE
      Reapply saved deletion records (one JSON object per line).
`;

/** Shown to the operator as is; never contains configuration values. */
export class AdminUsageError extends Error {
  constructor(message: string) { super(message); this.name = 'AdminUsageError'; }
}

export interface AdminIo {
  query: OwnerQuery;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  readFile?: (path: string) => Promise<string>;
  now?: () => Date;
}

const RECORD_TYPE = 'mcp-analytics.subject-deletion';
const LABEL = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const SUBJECT_TYPES = new Set(['user', 'account', 'service']);

interface DeletionRecord {
  type: typeof RECORD_TYPE;
  version: 1;
  projectId: string;
  subjectHash: string;
  identityKeyVersion?: string;
  deletedAt: string;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
// Drivers that do not report affected rows get a count-free message.
const deletedEvents = (count: number | undefined) => (count === undefined ? 'the events' : plural(count, 'event'));

function integer(value: string | undefined, name: string, min: number, max: number, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < min || parsed > max) throw new AdminUsageError(`--${name} must be an integer from ${min} to ${max}`);
  return parsed;
}
function label(value: string | undefined, name: string): string {
  if (value === undefined) throw new AdminUsageError(`--${name} is required`);
  if (!LABEL.test(value)) throw new AdminUsageError(`--${name} must be 1-64 letters, digits, underscores, dots, or hyphens`);
  return value;
}

function parseRecord(line: string, number: number): DeletionRecord {
  let record: Partial<DeletionRecord>;
  try { record = JSON.parse(line) as Partial<DeletionRecord>; } catch { record = {}; }
  if (record.type !== RECORD_TYPE || record.version !== 1 || typeof record.projectId !== 'string' || !LABEL.test(record.projectId)
      || typeof record.subjectHash !== 'string' || !HASH.test(record.subjectHash)
      || (record.identityKeyVersion !== undefined && (typeof record.identityKeyVersion !== 'string' || !LABEL.test(record.identityKeyVersion)))) {
    throw new AdminUsageError(`Line ${number} is not a deletion record`);
  }
  return record as DeletionRecord;
}

/** Runs one admin command and resolves to the process exit code. */
export async function runAdmin(argv: readonly string[], io: AdminIo): Promise<number> {
  const { query, env = process.env, stdout = line => console.log(line), stderr = line => console.error(line),
    readFile = path => readTextFile(path, 'utf8'), now = () => new Date() } = io;
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    stdout(ADMIN_USAGE.trimEnd());
    return command === undefined ? 2 : 0;
  }
  try {
    const parsed = (() => {
      try {
        return parseArgs({ args: [...rest], allowPositionals: true, strict: true, options: {
          project: { type: 'string' }, server: { type: 'string' }, environment: { type: 'string' },
          'value-tool': { type: 'string' }, application: { type: 'boolean' },
          'existing-user-days': { type: 'string' }, 'retention-days': { type: 'string' }, days: { type: 'string' },
          'subject-hash': { type: 'string' }, issuer: { type: 'string' }, tenant: { type: 'string' },
          id: { type: 'string' }, type: { type: 'string' }, 'key-version': { type: 'string' },
        } });
      } catch (error) {
        throw new AdminUsageError(error instanceof Error ? error.message : 'Invalid arguments');
      }
    })();
    const { values, positionals } = parsed;
    if (command !== 'reapply-deletions' && positionals.length > 0) throw new AdminUsageError(`Unexpected argument: ${positionals[0]}`);

    if (command === 'migrate') {
      const passwords: { writer?: string; reader?: string } = {};
      if (env.MCP_ANALYTICS_WRITER_PASSWORD) passwords.writer = env.MCP_ANALYTICS_WRITER_PASSWORD;
      if (env.MCP_ANALYTICS_READER_PASSWORD) passwords.reader = env.MCP_ANALYTICS_READER_PASSWORD;
      if ([passwords.writer, passwords.reader].some(value => value?.includes('\0'))) {
        throw new AdminUsageError('Role passwords must not contain NUL characters');
      }
      const { from, to } = await migrateSchema(query, passwords);
      const logins = [passwords.writer && 'mcp_writer', passwords.reader && 'mcp_reader'].filter(Boolean);
      stdout((from === null ? `Installed the analytics schema (version ${to}) and roles.`
        : `Analytics schema is at version ${to} (was ${from}); roles and grants reapplied.`)
        + (logins.length === 0 ? '' : ` Login enabled for ${logins.join(' and ')}.`));
      return 0;
    }

    if (command === 'configure') {
      const definition = {
        projectId: label(values.project, 'project'), serverId: label(values.server, 'server'),
        environment: label(values.environment, 'environment'),
      };
      if ((values['value-tool'] === undefined) === (values.application !== true)) {
        throw new AdminUsageError('Choose exactly one of --value-tool T or --application');
      }
      const days = integer(values['existing-user-days'], 'existing-user-days', 0, 365);
      const retention = integer(values['retention-days'], 'retention-days', 1, 36_500, 30)!;
      const result = await configureDataset(query, { ...definition,
        ...(values.application ? { mode: 'application' as const } : { mode: 'tool' as const, valueTool: label(values['value-tool'], 'value-tool') }),
        ...(days === undefined ? {} : { existingUserDays: days }) });
      stdout({ created: 'Created the dataset definition.', unchanged: 'The dataset definition is unchanged.',
        updated: 'Updated the existing-user window.' }[result.status] + ` Existing-user window: ${plural(result.existingUserDays, 'day')}.`);
      if (result.existingUserDays + 7 >= retention) {
        stderr(`Warning: an existing-user window of ${plural(result.existingUserDays, 'day')} plus the 7-day activation window `
          + `reaches the ${retention}-day retention, so no first-observed cohort can complete activation before `
          + 'its earliest events are purged. Use a shorter window or longer retention.');
      }
      return 0;
    }

    if (command === 'retention') {
      const days = integer(values.days, 'days', 1, 36_500, 30)!;
      const deleted = await purgeEventsBefore(query, new Date(now().getTime() - days * 86_400_000));
      stdout(`Deleted ${deletedEvents(deleted)} older than ${plural(days, 'day')}.`);
      return 0;
    }

    if (command === 'forget-subject') {
      const projectId = label(values.project, 'project');
      const keyVersion = values['key-version'] === undefined ? undefined : label(values['key-version'], 'key-version');
      const byTuple = values.issuer !== undefined || values.id !== undefined || values.tenant !== undefined || values.type !== undefined;
      if ((values['subject-hash'] !== undefined) === byTuple) {
        throw new AdminUsageError('Choose exactly one of --subject-hash H or --issuer I --id ID');
      }
      let subjectHash: string;
      if (byTuple) {
        if (values.issuer === undefined || values.id === undefined) throw new AdminUsageError('--issuer and --id are required together');
        if (values.type !== undefined && !SUBJECT_TYPES.has(values.type)) throw new AdminUsageError('--type must be user, account, or service');
        const secret = env.MCP_ANALYTICS_IDENTITY_SECRET;
        if (!secret) throw new AdminUsageError('MCP_ANALYTICS_IDENTITY_SECRET is required to hash --issuer/--id');
        try {
          subjectHash = hashSubject(secret, projectId, { issuer: values.issuer, id: values.id,
            ...(values.tenant === undefined ? {} : { tenant: values.tenant }),
            ...(values.type === undefined ? {} : { type: values.type as SubjectType }) });
        } catch {
          throw new AdminUsageError('MCP_ANALYTICS_IDENTITY_SECRET or the identity values are invalid');
        }
      } else {
        subjectHash = values['subject-hash']!;
        if (!HASH.test(subjectHash)) throw new AdminUsageError('--subject-hash must be 64 lowercase hexadecimal characters');
      }
      const deleted = await deleteSubjectEvents(query, { projectId, subjectHash, ...(keyVersion === undefined ? {} : { identityKeyVersion: keyVersion }) });
      // Only the hash is recorded; the identity tuple never leaves this process.
      const record: DeletionRecord = { type: RECORD_TYPE, version: 1, projectId, subjectHash,
        ...(keyVersion === undefined ? {} : { identityKeyVersion: keyVersion }), deletedAt: now().toISOString() };
      stdout(JSON.stringify(record));
      stderr(`Deleted ${deletedEvents(deleted)} for the subject. Store the record above to reapply it after a restore.`);
      return 0;
    }

    if (command === 'reapply-deletions') {
      if (positionals.length !== 1) throw new AdminUsageError('reapply-deletions needs exactly one FILE');
      let text: string;
      try { text = await readFile(positionals[0]!); } catch { throw new AdminUsageError('The deletion record file cannot be read'); }
      const records = text.split('\n').map((line, index) => [line.trim(), index + 1] as const)
        .filter(([line]) => line !== '').map(([line, number]) => parseRecord(line, number));
      let deleted = 0;
      for (const record of records) {
        deleted += await deleteSubjectEvents(query, { projectId: record.projectId, subjectHash: record.subjectHash,
          ...(record.identityKeyVersion === undefined ? {} : { identityKeyVersion: record.identityKeyVersion }) }) ?? 0;
      }
      stdout(`Reapplied ${plural(records.length, 'deletion record')}; deleted ${deletedEvents(deleted)}.`);
      return 0;
    }

    throw new AdminUsageError(`Unknown command: ${command}. Run mcp-analytics-admin --help.`);
  } catch (error) {
    if (error instanceof AdminUsageError) { stderr(error.message); return 2; }
    if (error instanceof DefinitionChangeError) { stderr(error.message); return 1; }
    // Driver errors can contain connection details or SQL values.
    const newer = error instanceof Error && /newer than this file/.test(error.message);
    stderr(newer ? `The database schema is newer than this release (version ${SCHEMA_VERSION}); use the matching release.`
      : 'Admin command failed. Check the database connection and owner permissions; no credentials or event data are logged.');
    return 1;
  }
}

/** One owner session from MCP_ANALYTICS_ADMIN_DATABASE_URL, or pg's standard PG* variables. */
function adminClient(env: NodeJS.ProcessEnv = process.env): pg.Client {
  const url = env.MCP_ANALYTICS_ADMIN_DATABASE_URL;
  if (url !== undefined) {
    let valid = false;
    try { valid = ['postgres:', 'postgresql:'].includes(new URL(url).protocol); } catch { /* reported without the value */ }
    if (!valid) throw new AdminUsageError('MCP_ANALYTICS_ADMIN_DATABASE_URL must be a postgres:// or postgresql:// URL');
  }
  return new pg.Client({ ...(url === undefined ? {} : { connectionString: url }), connectionTimeoutMillis: 10_000 });
}

// Installed bins are symlinks, so compare real paths rather than argv[1] as given.
const invokedPath = process.argv[1] === undefined ? undefined : (() => {
  try { return realpathSync(process.argv[1]!); } catch { return undefined; }
})();
if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url)) {
  // Connect on the first query, so help and argument errors need no database.
  let client: pg.Client | undefined;
  let connected: Promise<void> | undefined;
  const query: OwnerQuery = async (text, values) => {
    if (!client) {
      client = adminClient();
      client.on('error', () => { /* reported by the failing command */ });
    }
    connected ??= client.connect().then(() => undefined);
    await connected;
    return client.query(text, values);
  };
  runAdmin(process.argv.slice(2), { query })
    .then(async code => {
      if (connected) await client?.end().catch(() => undefined);
      process.exitCode = code;
    });
}
