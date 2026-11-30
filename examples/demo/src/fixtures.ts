import { createHash } from 'node:crypto';
import { hashSubject, validateEvent, type AnalyticsEvent } from '@kometolabs/mcp-analytics';

export const DEMO = { projectId: 'demo', serverId: 'synthetic-mcp', environment: 'demo' } as const;
export const DEMO_SECRET = 'synthetic-demo-key-change-before-real-use-2026';
export const CLIENTS = ['claude', 'chatgpt', 'cursor', 'unknown'] as const;
const DAY = 86_400_000;

function stableId(value: string): string {
  const h = createHash('sha256').update(value).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Deterministic fictional history. It never reads application records. */
export function createFixtures(now = new Date(), secret = DEMO_SECRET): AnalyticsEvent[] {
  const anchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const events: AnalyticsEvent[] = [];
  const add = (label: string, time: number, fields: Partial<AnalyticsEvent>) => {
    if (time > now.getTime()) return;
    events.push(validateEvent({
      schemaVersion: 1, eventId: stableId(`${anchor.toISOString()}:${label}`), ...DEMO,
      occurredAt: new Date(time).toISOString(), ...fields,
    }));
  };
  for (let i = 0; i < 240; i++) {
    const start = anchor.getTime() - (27 - (i % 28)) * DAY + (i % 8) * 3_600_000;
    const client = CLIENTS[i % CLIENTS.length]!;
    const identity = {
      subjectHash: hashSubject(secret, DEMO.projectId, { issuer: 'synthetic-demo', id: `fictional-${i}` }),
      identityKeyVersion: 'v1', subjectType: 'user' as const,
      clientApplication: client, ...(i % 3 === 0 ? { sourceTag: 'directory' } : {}),
    };
    if (i % 4 !== 0) add(`${i}:auth`, start, { ...identity, kind: 'authorization' });
    if (i % 10 === 0) continue; // Authorized subjects with no observed attempt.
    add(`${i}:search`, start + 30_000, {
      ...identity, kind: 'tool_call', toolName: 'search_documents',
      outcome: i % 13 === 0 ? 'tool_error' : 'ok', durationMs: 18 + (i * 37) % 480,
    });
    if (i % 5 === 0) continue;
    const activated = start + (i % 4) * DAY + 60_000;
    add(`${i}:value`, activated, {
      ...identity, kind: 'tool_call', toolName: 'create_report', outcome: 'ok', durationMs: 100 + (i * 91) % 1700,
    });
    if (i % 3 !== 0) add(`${i}:return`, activated + (7 + i % 6) * DAY, {
      ...identity, kind: 'tool_call', toolName: 'create_report', outcome: 'ok', durationMs: 90 + (i * 73) % 1400,
      clientApplication: CLIENTS[(i + 1) % CLIENTS.length]!,
    });
    if (i % 7 === 0) add(`${i}:exception`, start + 100_000, {
      ...identity, kind: 'tool_call', toolName: 'create_report', outcome: 'exception', durationMs: 35,
    });
    if (i % 11 === 0) add(`${i}:input`, start + 120_000, {
      ...identity, kind: 'tool_call', toolName: 'create_report', outcome: 'input_required', durationMs: 12,
    });
  }
  for (let i = 0; i < 42; i++) add(`anonymous:${i}`, anchor.getTime() - (i % 27) * DAY, {
    kind: 'tool_call', toolName: 'search_documents', outcome: 'ok', durationMs: 10 + i,
    clientApplication: 'unknown',
  });
  return events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId));
}

export const SETTINGS_SQL = `INSERT INTO mcp_analytics.project_settings
  (project_id,server_id,environment,value_tool,value_mode)
  VALUES ('demo','synthetic-mcp','demo','create_report','tool') ON CONFLICT DO NOTHING`;
