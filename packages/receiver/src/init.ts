import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Shown to the operator as is; never contains generated secrets. */
export class InitError extends Error {
  constructor(message: string) { super(message); this.name = 'InitError'; }
}

export interface InitOptions {
  /** The deployment directory; created when missing. */
  directory: string;
  /** The project the receiver accepts; defaults to the directory name as a slug. */
  project?: string;
  /** Where applications reach the receiver; used in the printed connection string. */
  publicUrl?: string;
  /** Rewrite compose.yaml and the Grafana files. `.env` is never overwritten. */
  force?: boolean;
  /** The receiver image; defaults to the published image of this version. */
  image?: string;
  /** Secret source, for tests. */
  random?: (bytes: number) => string;
  now?: () => Date;
}

export interface InitResult {
  directory: string;
  created: string[];
  kept: string[];
  /** The application's settings: MCP_ANALYTICS_URL and MCP_ANALYTICS_IDENTITY_SECRET. */
  application: { url: string; identitySecret: string };
  grafana: { url: string; user: string; password: string };
}

const SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const DEPLOY = fileURLToPath(new URL('./deploy/', import.meta.url));
const TEMPLATE_FILES = [
  'compose.yaml',
  'grafana/bootstrap-viewer.mjs',
  'grafana/dashboards/overview.json',
  'grafana/provisioning/dashboards/overview.yaml',
  'grafana/provisioning/datasources/postgres.yaml',
];

async function version(): Promise<string> {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return manifest.version;
}

function slugFrom(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9_]+/, '').slice(0, 64).replace(/[-.]+$/, '');
  return slug.length > 0 ? slug : 'default';
}

function publicUrlFrom(value: string): URL {
  let url: URL | undefined;
  try { url = new URL(value); } catch { /* reported below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new InitError('--public-url must be an http or https URL without credentials, query, or fragment');
  }
  return url;
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

/** Reads KEY=value lines; values are taken literally, as Compose does for unquoted values. */
function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values.set(match[1]!, match[2]!);
  }
  return values;
}

/**
 * Writes a deployment directory: compose.yaml, Grafana provisioning, and a
 * private .env with fresh secrets. Rerunning keeps .env, so the database
 * passwords stay valid, and leaves compose.yaml alone unless `force` is set.
 */
export async function initDeployment(options: InitOptions): Promise<InitResult> {
  const random = options.random ?? ((bytes: number) => randomBytes(bytes).toString('base64url'));
  const now = options.now ?? (() => new Date());
  const directory = path.resolve(options.directory);
  if (await exists(directory) && !(await stat(directory)).isDirectory()) throw new InitError('The target exists and is not a directory');
  await mkdir(directory, { recursive: true });
  const created: string[] = [];
  const kept: string[] = [];

  for (const file of TEMPLATE_FILES) {
    const target = path.join(directory, file);
    if (!options.force && await exists(target)) { kept.push(file); continue; }
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(DEPLOY, file), target);
    created.push(file);
  }

  const envFile = path.join(directory, '.env');
  let settings: Map<string, string>;
  if (await exists(envFile)) {
    settings = parseEnv(await readFile(envFile, 'utf8'));
    kept.push('.env');
    for (const [option, given] of [['--project', options.project], ['--public-url', options.publicUrl], ['--image', options.image]] as const) {
      if (given !== undefined) throw new InitError(`.env already exists; edit it instead of passing ${option}`);
    }
  } else {
    const project = options.project ?? slugFrom(path.basename(directory));
    if (!SLUG.test(project)) throw new InitError('--project must be 1-64 letters, digits, underscores, dots, or hyphens');
    const publicUrl = publicUrlFrom(options.publicUrl ?? 'http://localhost:4319').href.replace(/\/+$/, '');
    const image = options.image ?? `ghcr.io/kometolabs/mcp-analytics-receiver:${await version()}`;
    if (!/^[\w.\-/:@]+$/.test(image)) throw new InitError('--image must be a container image reference');
    const lines = [
      `# Written by mcp-analytics-receiver init on ${now().toISOString().slice(0, 10)}. Keep this file private:`,
      '# it holds every password and key of this deployment. `docker compose` reads it.',
      '',
      '# The receiver image and the project it accepts.',
      `MCP_ANALYTICS_IMAGE=${image}`,
      `MCP_ANALYTICS_PROJECT_ID=${project}`,
      '',
      '# Applications send with MCP_ANALYTICS_URL=<scheme>://<write key>@<public host>/<project>.',
      `MCP_ANALYTICS_WRITE_KEY=${random(32)}`,
      `MCP_ANALYTICS_PUBLIC_URL=${publicUrl}`,
      '# Customer-held: applications hash user IDs with it, and mcp-analytics-admin',
      '# forget-subject needs it. Rotating it breaks user continuity.',
      `MCP_ANALYTICS_IDENTITY_SECRET=${random(32)}`,
      '',
      '# Host interface and port. Keep 127.0.0.1 behind a reverse proxy with HTTPS.',
      'MCP_ANALYTICS_BIND=127.0.0.1',
      'MCP_ANALYTICS_RECEIVER_PORT=4319',
      'GRAFANA_BIND=127.0.0.1',
      'GRAFANA_PORT=3000',
      'GRAFANA_PUBLIC_URL=http://localhost:3000',
      '',
      '# Database and Grafana credentials.',
      `POSTGRES_PASSWORD=${random(24)}`,
      `MCP_ANALYTICS_WRITER_PASSWORD=${random(24)}`,
      `MCP_ANALYTICS_READER_PASSWORD=${random(24)}`,
      `GRAFANA_ADMIN_PASSWORD=${random(24)}`,
      'GRAFANA_VIEWER_USER=viewer',
      `GRAFANA_VIEWER_PASSWORD=${random(24)}`,
      '',
    ];
    // 'wx' never replaces a .env that appeared after the check above, and
    // never follows a broken symlink to write the secrets somewhere else.
    try {
      await writeFile(envFile, lines.join('\n'), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new InitError('Something other than a readable .env file is at the .env path; remove it and rerun init');
      }
      throw error;
    }
    await chmod(envFile, 0o600);
    settings = parseEnv(lines.join('\n'));
    created.push('.env');
  }

  const setting = (key: string): string => {
    const value = settings.get(key);
    if (value === undefined || value === '') throw new InitError(`.env is missing ${key}`);
    return value;
  };
  const receiver = publicUrlFrom(setting('MCP_ANALYTICS_PUBLIC_URL'));
  receiver.username = encodeURIComponent(setting('MCP_ANALYTICS_WRITE_KEY'));
  receiver.pathname = `${receiver.pathname.replace(/\/+$/, '')}/${setting('MCP_ANALYTICS_PROJECT_ID')}`;
  return {
    directory,
    created,
    kept,
    application: { url: receiver.href, identitySecret: setting('MCP_ANALYTICS_IDENTITY_SECRET') },
    grafana: { url: setting('GRAFANA_PUBLIC_URL'), user: setting('GRAFANA_VIEWER_USER'), password: setting('GRAFANA_VIEWER_PASSWORD') },
  };
}

/** The operator-facing summary init prints. */
export function describeInit(result: InitResult, cwd = process.cwd()): string {
  const relative = path.relative(cwd, result.directory);
  const shown = relative === '' ? '.' : relative.startsWith('..') ? result.directory : relative;
  // Quoted for the shell when it contains anything beyond a plain path.
  const cd = /^[\w./-]+$/.test(shown) ? shown : `'${shown.replaceAll("'", "'\\''")}'`;
  // Grafana files are reported as one folder.
  const files = (list: string[]) => [...new Set(list.map(file => file.startsWith('grafana/') ? 'grafana/' : file))].join(', ');
  return [
    result.created.length > 0 ? `Wrote ${files(result.created)} in ${shown}.` : `Nothing new to write in ${shown}.`,
    ...(result.kept.length > 0 ? [`Kept ${files(result.kept)} (use --force to rewrite the templates; .env is never overwritten).`] : []),
    '',
    'Start or upgrade the backend:',
    `  cd ${cd} && docker compose up -d`,
    '',
    'Add to your MCP server\'s environment:',
    `  MCP_ANALYTICS_URL=${result.application.url}`,
    `  MCP_ANALYTICS_IDENTITY_SECRET=${result.application.identitySecret}`,
    'Or let a coding agent add it: npx skills add kometolabs/mcp-analytics',
    '',
    `Dashboard: ${result.grafana.url} (user ${result.grafana.user}, password ${result.grafana.password})`,
    'Set MCP_ANALYTICS_PUBLIC_URL in .env to the receiver\'s public HTTPS address before sharing the URL.',
  ].join('\n');
}

/** Lists the files a fresh init writes; used by package checks. */
export async function deploymentTemplates(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (folder: string, prefix: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), `${prefix}${entry.name}/`);
      else found.push(`${prefix}${entry.name}`);
    }
  };
  await walk(DEPLOY, '');
  return found.sort();
}
