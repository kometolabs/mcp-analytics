import { validateEvent, type AnalyticsEvent, type EventSink } from "@kometolabs/mcp-analytics";

/** Supply an operator-owned pool.query wrapper; the adapter has no pg dependency. */
export type Query = (text: string, values?: unknown[]) => Promise<unknown>;

const INSERT_EVENTS = `
INSERT INTO mcp_analytics.events (
  schema_version, event_id, project_id, server_id, environment, occurred_at,
  kind, tool_name, outcome, duration_ms, subject_hash, identity_key_version,
  subject_type, client_application, source_tag, operation_hash
)
SELECT
  schema_version, event_id, project_id, server_id, environment, occurred_at,
  kind, tool_name, outcome, duration_ms, subject_hash, identity_key_version,
  subject_type, client_application, source_tag, operation_hash
FROM jsonb_to_recordset($1::jsonb) AS batch (
  schema_version integer, event_id uuid, project_id text, server_id text,
  environment text, occurred_at timestamptz, kind text, tool_name text,
  outcome text, duration_ms double precision, subject_hash text,
  identity_key_version text, subject_type text, client_application text,
  source_tag text, operation_hash text
)
ON CONFLICT (project_id, event_id) DO NOTHING
`;

function row(event: AnalyticsEvent): Record<string, unknown> {
  return {
    schema_version: event.schemaVersion,
    event_id: event.eventId,
    project_id: event.projectId,
    server_id: event.serverId,
    environment: event.environment,
    occurred_at: event.occurredAt,
    kind: event.kind,
    tool_name: event.toolName ?? null,
    outcome: event.outcome ?? null,
    duration_ms: event.durationMs ?? null,
    subject_hash: event.subjectHash ?? null,
    identity_key_version: event.identityKeyVersion ?? null,
    subject_type: event.subjectType ?? null,
    client_application: event.clientApplication ?? "unknown",
    source_tag: event.sourceTag ?? null,
    operation_hash: event.operationHash ?? null,
  };
}

/** A single INSERT commits atomically before the sink resolves under autocommit. */
export function createPostgresSink(query: Query): EventSink {
  return async (events) => {
    if (events.length === 0) return;
    let values: string;
    try {
      values = JSON.stringify(events.map((event) => row(validateEvent(event))));
    } catch {
      throw new Error("Invalid analytics batch");
    }
    try {
      await query(INSERT_EVENTS, [values]);
    } catch {
      // Driver messages can contain credentials, query parameters, or private data.
      throw new Error("Analytics batch write failed");
    }
  };
}

const LABEL = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;

// The number of rows a DELETE removed, when the driver reports it (pg and PGlite do).
function deletedRows(result: unknown): number | undefined {
  if (!result || typeof result !== "object") return undefined;
  const { rowCount, affectedRows } = result as { rowCount?: unknown; affectedRows?: unknown };
  const count = typeof rowCount === "number" ? rowCount : affectedRows;
  return typeof count === "number" ? count : undefined;
}

/**
 * Requires an operator connection; the normal writer cannot delete event rows.
 * Resolves to the number of deleted events when the driver reports it.
 */
export async function deleteSubjectEvents(
  query: Query,
  subject: { projectId: string; subjectHash: string; identityKeyVersion?: string },
): Promise<number | undefined> {
  if (!LABEL.test(subject.projectId) || !HASH.test(subject.subjectHash)
      || (subject.identityKeyVersion !== undefined && !LABEL.test(subject.identityKeyVersion))) {
    throw new Error("Invalid subject deletion request");
  }
  const values: unknown[] = [subject.projectId, subject.subjectHash];
  let sql = "DELETE FROM mcp_analytics.events WHERE project_id = $1 AND subject_hash = $2";
  if (subject.identityKeyVersion !== undefined) {
    values.push(subject.identityKeyVersion);
    sql += " AND identity_key_version = $3";
  }
  try {
    return deletedRows(await query(sql, values));
  } catch {
    throw new Error("Analytics subject deletion failed");
  }
}

/**
 * Delete old raw events; ordinary views update immediately without stale rollups.
 * Resolves to the number of deleted events when the driver reports it.
 */
export async function purgeEventsBefore(query: Query, before: Date | string): Promise<number | undefined> {
  const time = before instanceof Date ? before.getTime() : new Date(before).getTime();
  if (!Number.isFinite(time)) throw new Error("Invalid retention cutoff");
  try {
    return deletedRows(await query("DELETE FROM mcp_analytics.events WHERE occurred_at < $1::timestamptz", [new Date(time).toISOString()]));
  } catch {
    throw new Error("Analytics retention cleanup failed");
  }
}

export { configureDataset, DefinitionChangeError, migrateSchema, readSchemaVersion, SCHEMA_VERSION } from "./schema.js";
export type { DatasetDefinition, OwnerQuery, RolePasswords } from "./schema.js";
