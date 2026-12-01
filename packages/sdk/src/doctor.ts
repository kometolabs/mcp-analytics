import { createAnalytics, instanceInfo } from './analytics.js';

/**
 * `npx @kometolabs/mcp-analytics doctor`: checks the configuration, the
 * receiver's health, the write key, and the project. The key and project are
 * checked with an empty batch, so no data is written. Output names fields,
 * hosts, and HTTP statuses, never keys, secrets, or response bodies.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  readonly name: 'configuration' | 'identity' | 'receiver' | 'write key' | 'project';
  readonly status: CheckStatus;
  /** A stable code for the troubleshooting table. */
  readonly code: string;
  readonly message: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorOptions {
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

function problemOf(error: unknown): string {
  const message = error instanceof Error ? error.message : 'unexpected error';
  return message.replace(/^Invalid (analytics|OTLP) configuration: /, '');
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck) => { checks.push(Object.freeze(check)); };
  const finish = (): DoctorReport => Object.freeze({ ok: checks.every((check) => check.status !== 'fail'), checks: Object.freeze(checks) });

  // Configuration: the same validation createAnalytics applies.
  let info;
  try {
    const analytics = createAnalytics({ env, flushIntervalMs: 0, onDiagnostic: () => {} });
    info = instanceInfo(analytics);
    await analytics.close({ timeoutMs: 0 });
  } catch (error) {
    const problem = problemOf(error);
    add({ name: 'configuration', status: 'fail', code: /is not set/.test(problem) ? 'url_missing' : 'configuration_invalid', message: problem });
    return finish();
  }
  if (!info?.delivery) {
    add({ name: 'configuration', status: 'fail', code: 'configuration_invalid', message: 'no OTLP delivery is configured' });
    return finish();
  }
  const { endpoint, writeKey } = info.delivery;
  const logs = new URL(endpoint);
  add({ name: 'configuration', status: 'ok', code: 'configuration_ok',
    message: `project ${info.projectId}, server ${info.serverId}, environment ${info.environment}, receiver ${logs.origin}` });
  add(info.identity
    ? { name: 'identity', status: 'ok', code: 'identity_ok', message: 'MCP_ANALYTICS_IDENTITY_SECRET is set: user metrics are enabled' }
    : { name: 'identity', status: 'warn', code: 'identity_missing', message: 'MCP_ANALYTICS_IDENTITY_SECRET is not set: calls are counted, but user metrics stay empty' });

  const request = async (url: string, init: RequestInit): Promise<Response | 'unreachable'> => {
    try {
      const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      // Bodies are never read: they may contain server or proxy data.
      try { void response.body?.cancel().catch(() => {}); } catch { /* nothing to release */ }
      return response;
    } catch { return 'unreachable'; }
  };

  // Receiver health, next to the logs path (a base path is kept).
  const health = new URL(logs);
  health.pathname = health.pathname.replace(/\/v1\/logs$/, '/health');
  const healthy = await request(health.href, { method: 'GET' });
  if (healthy === 'unreachable') {
    add({ name: 'receiver', status: 'fail', code: 'receiver_unreachable', message: `cannot reach ${logs.origin} within ${timeoutMs} ms` });
    add({ name: 'write key', status: 'skip', code: 'skipped', message: 'skipped: the receiver is unreachable' });
    add({ name: 'project', status: 'skip', code: 'skipped', message: 'skipped: the receiver is unreachable' });
    return finish();
  }
  if (healthy.ok) add({ name: 'receiver', status: 'ok', code: 'receiver_ok', message: `${logs.origin} is healthy` });
  else if (healthy.status === 404) add({ name: 'receiver', status: 'warn', code: 'health_not_found', message: `${health.pathname} answered HTTP 404; a proxy may expose only /v1/logs` });
  else add({ name: 'receiver', status: 'fail', code: 'receiver_unhealthy', message: `health check answered HTTP ${healthy.status}; check the receiver logs and its database` });

  // Write key and project in one empty, data-free batch.
  const answer = await request(logs.href, { method: 'POST', body: '{"resourceLogs":[]}', headers: {
    'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${writeKey}`,
    'MCP-Analytics-Project': info.projectId,
  } });
  if (answer === 'unreachable') {
    add({ name: 'write key', status: 'fail', code: 'receiver_unreachable', message: `cannot send to ${logs.origin}${logs.pathname}` });
    add({ name: 'project', status: 'skip', code: 'skipped', message: 'skipped: the batch could not be sent' });
  } else if (answer.status >= 300 && answer.status < 400) {
    add({ name: 'write key', status: 'fail', code: 'redirected', message: `HTTP ${answer.status} redirect; use the final receiver URL (keys are never sent on redirects)` });
    add({ name: 'project', status: 'skip', code: 'skipped', message: 'skipped: the request was redirected' });
  } else if (answer.status === 401) {
    add({ name: 'write key', status: 'fail', code: 'write_key_rejected', message: 'HTTP 401: the receiver rejected the write key; compare it with the receiver MCP_ANALYTICS_WRITE_KEY' });
    add({ name: 'project', status: 'skip', code: 'skipped', message: 'skipped: the write key was rejected' });
  } else if (answer.status === 403) {
    add({ name: 'write key', status: 'ok', code: 'write_key_ok', message: 'accepted' });
    add({ name: 'project', status: 'fail', code: 'project_rejected', message: `HTTP 403: the receiver does not accept project ${info.projectId}; compare it with the receiver MCP_ANALYTICS_PROJECT_ID` });
  } else if (answer.ok) {
    add({ name: 'write key', status: 'ok', code: 'write_key_ok', message: 'accepted' });
    add({ name: 'project', status: 'ok', code: 'project_ok', message: `${info.projectId} accepted` });
  } else {
    add({ name: 'write key', status: 'fail', code: 'unexpected_status', message: `the test batch answered HTTP ${answer.status}` });
    add({ name: 'project', status: 'skip', code: 'skipped', message: 'skipped: the test batch failed' });
  }
  return finish();
}

// A full URL, because installed copies of the package have no docs/ folder.
const TROUBLESHOOTING_URL = 'https://github.com/kometolabs/mcp-analytics/blob/main/docs/troubleshooting.md#doctor-codes';

/** A human-readable report: one line per check, then the failing codes and where they are explained. */
export function formatDoctor(report: DoctorReport): string {
  const lines = ['MCP analytics doctor'];
  for (const check of report.checks) lines.push(`  ${check.status.padEnd(4)}  ${check.name.padEnd(13)}  ${check.message}`);
  lines.push('');
  const failed = report.checks.filter((check) => check.status === 'fail').map((check) => check.code);
  lines.push(report.ok
    ? 'No problems found. Set MCP_ANALYTICS_DEBUG=1 on your MCP server to see each recorded call.'
    : `Problems found (${failed.join(', ')}). See ${TROUBLESHOOTING_URL}`);
  return lines.join('\n');
}
