import { readFile } from "node:fs/promises";

/** A query on one owner session (not a pool): migrations run in a transaction. */
export type OwnerQuery = (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/** The schema version that this package's 001-schema.sql converges to. */
export const SCHEMA_VERSION = 2;

const LABEL = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

/** Null for a database without the analytics schema; 1 for the unversioned first alpha. */
export async function readSchemaVersion(query: OwnerQuery): Promise<number | null> {
  const [found] = (await query(`SELECT to_regclass('mcp_analytics.schema_info') IS NOT NULL AS versioned,
    to_regclass('mcp_analytics.events') IS NOT NULL AS installed`)).rows;
  if (!found?.versioned) return found?.installed ? 1 : null;
  const [row] = (await query("SELECT version FROM mcp_analytics.schema_info")).rows;
  return row ? Number(row.version) : 1;
}

/** Login passwords for the writer (receiver) and reader (Grafana) roles. */
export interface RolePasswords {
  writer?: string;
  reader?: string;
}

/**
 * Applies the packaged schema and roles files in one transaction, so a failure
 * leaves the previous schema and grants in place. Safe to rerun. Given
 * passwords enable LOGIN for those roles and set (or rotate) their passwords.
 */
export async function migrateSchema(query: OwnerQuery, passwords: RolePasswords = {}): Promise<{ from: number | null; to: number }> {
  for (const value of [passwords.writer, passwords.reader]) {
    if (value !== undefined && (typeof value !== "string" || value.length === 0 || value.includes("\0"))) {
      throw new TypeError("Invalid role password");
    }
  }
  const [schema, roles] = await Promise.all(["001-schema.sql", "002-roles.sql"]
    .map((file) => readFile(new URL(`./sql/${file}`, import.meta.url), "utf8")));
  const from = await readSchemaVersion(query);
  await query("BEGIN");
  try {
    await query(schema!);
    await query(roles!);
    // ALTER ROLE takes no bind parameters, so the server quotes the password.
    for (const [role, password] of [["mcp_writer", passwords.writer], ["mcp_reader", passwords.reader]] as const) {
      if (password === undefined) continue;
      const [statement] = (await query("SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [role, password])).rows;
      await query(String(statement?.sql));
    }
    await query("COMMIT");
  } catch (error) {
    await query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  return { from, to: (await readSchemaVersion(query)) ?? SCHEMA_VERSION };
}

export interface DatasetDefinition {
  projectId: string;
  serverId: string;
  environment: string;
  /** The successful tool call that counts as the value action; omit for application mode. */
  valueTool?: string;
  mode: "tool" | "application";
  /** Days after the start of retained history that still count as existing users (default 14). */
  existingUserDays?: number;
}

/** Thrown when a dataset already has a different value definition. */
export class DefinitionChangeError extends Error {
  constructor() {
    super("This dataset already has a different value definition. Definitions cannot change; "
      + "use a new project, server, or environment for a new definition.");
    this.name = "DefinitionChangeError";
  }
}

/**
 * Creates a dataset's value definition, or updates only its existing-user
 * window. The definition itself is immutable per dataset.
 */
export async function configureDataset(query: OwnerQuery, definition: DatasetDefinition): Promise<{
  status: "created" | "unchanged" | "updated"; existingUserDays: number;
}> {
  const { projectId, serverId, environment, mode, existingUserDays } = definition;
  const valueTool = mode === "tool" ? definition.valueTool : undefined;
  if (![projectId, serverId, environment].every((value) => typeof value === "string" && LABEL.test(value))
      || (mode !== "tool" && mode !== "application")
      || (mode === "tool" ? typeof valueTool !== "string" || !LABEL.test(valueTool) : definition.valueTool !== undefined)
      || (existingUserDays !== undefined && (!Number.isInteger(existingUserDays) || existingUserDays < 0 || existingUserDays > 365))) {
    throw new TypeError("Invalid dataset definition");
  }
  const keys = [projectId, serverId, environment];
  const inserted = await query(`INSERT INTO mcp_analytics.project_settings
    (project_id, server_id, environment, value_tool, value_mode, existing_user_days)
    VALUES ($1, $2, $3, $4, $5, COALESCE($6::integer, 14))
    ON CONFLICT (project_id, server_id, environment) DO NOTHING
    RETURNING existing_user_days`, [...keys, valueTool ?? null, mode, existingUserDays ?? null]);
  if (inserted.rows[0]) return { status: "created", existingUserDays: Number(inserted.rows[0].existing_user_days) };
  const [current] = (await query(`SELECT value_mode, value_tool, existing_user_days FROM mcp_analytics.project_settings
    WHERE project_id = $1 AND server_id = $2 AND environment = $3`, keys)).rows;
  if (!current || current.value_mode !== mode || (current.value_tool ?? undefined) !== valueTool) {
    throw new DefinitionChangeError();
  }
  if (existingUserDays === undefined || Number(current.existing_user_days) === existingUserDays) {
    return { status: "unchanged", existingUserDays: Number(current.existing_user_days) };
  }
  await query(`UPDATE mcp_analytics.project_settings SET existing_user_days = $4
    WHERE project_id = $1 AND server_id = $2 AND environment = $3`, [...keys, existingUserDays]);
  return { status: "updated", existingUserDays };
}
