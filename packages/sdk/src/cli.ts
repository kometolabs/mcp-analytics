#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { formatDoctor, runDoctor } from './doctor.js';

export const CLI_USAGE = `Usage: mcp-analytics doctor [--url URL] [--env-file FILE] [--json]

Checks the analytics configuration of an MCP server: the connection string
(MCP_ANALYTICS_URL or the separate variables), the identity secret, the
receiver's health, the write key, and the project. The key and project are
checked with an empty batch, so no data is written. Nothing secret is printed.

  --url URL        check this connection string instead of MCP_ANALYTICS_URL
  --env-file FILE  load variables from a .env-style file first
  --json           print a machine-readable report

Exit codes: 0 no problems (warnings allowed), 1 a check failed, 2 usage error.
`;

/** Runs the CLI and resolves to the process exit code. */
export async function runCli(argv: readonly string[], io: {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
} = {}): Promise<number> {
  const { stdout = (text) => console.log(text), stderr = (text) => console.error(text) } = io;
  const [command, ...rest] = argv;
  if (command === undefined || ['--help', '-h', 'help'].includes(command)) {
    (command === undefined ? stderr : stdout)(CLI_USAGE.trimEnd());
    return command === undefined ? 2 : 0;
  }
  if (command !== 'doctor') {
    stderr(`Unknown command: ${command}. Run mcp-analytics --help.`);
    return 2;
  }
  let values;
  try {
    ({ values } = parseArgs({ args: [...rest], strict: true, allowPositionals: false, options: {
      url: { type: 'string' }, 'env-file': { type: 'string' }, json: { type: 'boolean' },
    } }));
  } catch (error) {
    stderr(error instanceof Error ? error.message : 'Invalid arguments');
    return 2;
  }
  const env: Record<string, string | undefined> = { ...(io.env ?? process.env) };
  if (values['env-file'] !== undefined) {
    const loaded: Record<string, string> = {};
    try {
      // parseEnv keeps the file's values out of process.env.
      Object.assign(loaded, parseEnv(readFileSync(values['env-file'], 'utf8')));
    } catch {
      stderr('The --env-file cannot be read.');
      return 2;
    }
    Object.assign(env, loaded);
  }
  if (values.url !== undefined) env.MCP_ANALYTICS_URL = values.url;
  const report = await runDoctor({ env, ...(io.fetch === undefined ? {} : { fetch: io.fetch }) });
  stdout(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
  return report.ok ? 0 : 1;
}

// Installed bins are symlinks, so compare real paths rather than argv[1] as given.
const invokedPath = process.argv[1] === undefined ? undefined : (() => {
  try { return realpathSync(process.argv[1]!); } catch { return undefined; }
})();
if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
