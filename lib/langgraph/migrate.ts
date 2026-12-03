import type postgres from "postgres";

const SAFE_SCHEMA = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertSchema(schema: string): string {
  if (!SAFE_SCHEMA.test(schema)) throw new Error(`Invalid Postgres schema: ${schema}`);
  return `"${schema}"`;
}

type ColumnInfo = {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
};

/**
 * Convert legacy Python `langgraph-api` checkpoint tables (which used `uuid`
 * keys and lacked `checkpoints.type`) to the `text`-keyed schema expected by
 * `@langchain/langgraph-checkpoint-postgres` (`PostgresSaver`), without
 * dropping or modifying any historical rows.
 *
 * Returns `true` if any schema alteration was applied, `false` if already
 * compatible or if the checkpoint tables do not exist yet.
 */
export async function migrateLegacyCheckpointsToText(
  sql: postgres.Sql,
  schema = "public",
): Promise<boolean> {
  const qSchema = assertSchema(schema);
  const cols = await sql<ColumnInfo[]>`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = ${schema}
      AND table_name IN ('checkpoints', 'checkpoint_blobs', 'checkpoint_writes')
  `;
  if (cols.length === 0) return false;

  const byTable = new Map<string, Map<string, ColumnInfo>>();
  for (const row of cols) {
    let map = byTable.get(row.table_name);
    if (!map) {
      map = new Map();
      byTable.set(row.table_name, map);
    }
    map.set(row.column_name, row);
  }

  const statements: string[] = [];

  const cp = byTable.get("checkpoints");
  if (cp) {
    if (!cp.has("type")) {
      statements.push(`ALTER TABLE ${qSchema}.checkpoints ADD COLUMN IF NOT EXISTS type text`);
    }
    for (const col of ["thread_id", "checkpoint_id", "parent_checkpoint_id"]) {
      if (cp.get(col)?.data_type === "uuid") {
        statements.push(
          `ALTER TABLE ${qSchema}.checkpoints ALTER COLUMN ${col} TYPE text USING ${col}::text`,
        );
      }
    }
  }

  const blobs = byTable.get("checkpoint_blobs");
  if (blobs && blobs.get("thread_id")?.data_type === "uuid") {
    statements.push(
      `ALTER TABLE ${qSchema}.checkpoint_blobs ALTER COLUMN thread_id TYPE text USING thread_id::text`,
    );
  }

  const writes = byTable.get("checkpoint_writes");
  if (writes) {
    for (const col of ["thread_id", "checkpoint_id", "task_id"]) {
      if (writes.get(col)?.data_type === "uuid") {
        statements.push(
          `ALTER TABLE ${qSchema}.checkpoint_writes ALTER COLUMN ${col} TYPE text USING ${col}::text`,
        );
      }
    }
    if (writes.get("type")?.is_nullable === "NO") {
      statements.push(`ALTER TABLE ${qSchema}.checkpoint_writes ALTER COLUMN type DROP NOT NULL`);
    }
  }

  if (statements.length === 0) return false;

  await sql.begin(async (tx) => {
    const q = tx as unknown as postgres.Sql;
    for (const stmt of statements) {
      await q.unsafe(stmt);
    }
  });
  return true;
}

/**
 * Ensure the open-source LangGraph server Ops tables (`assistant`,
 * `assistant_versions`, `thread`, `run`) exist. Matches the live production
 * schema so both historical VPS databases and fresh installs work identically.
 */
export async function ensureLangGraphOpsTables(
  sql: postgres.Sql,
  schema = "public",
): Promise<void> {
  const qSchema = assertSchema(schema);
  const stmts = [
    `CREATE TABLE IF NOT EXISTS ${qSchema}.assistant (
      assistant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      graph_id text NOT NULL,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      version integer NOT NULL DEFAULT 1,
      name text,
      description text,
      context jsonb
    )`,
    `CREATE INDEX IF NOT EXISTS assistant_created_at_idx ON ${qSchema}.assistant (created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS assistant_graph_id_idx ON ${qSchema}.assistant (graph_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}.assistant_versions (
      assistant_id uuid NOT NULL REFERENCES ${qSchema}.assistant(assistant_id) ON DELETE CASCADE,
      version integer NOT NULL DEFAULT 1,
      graph_id text NOT NULL,
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now(),
      name text,
      description text,
      context jsonb,
      PRIMARY KEY (assistant_id, version)
    )`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}.thread (
      thread_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      status text NOT NULL DEFAULT 'idle',
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      values jsonb,
      interrupts jsonb NOT NULL DEFAULT '{}'::jsonb,
      error bytea,
      state_updated_at timestamptz,
      has_next boolean,
      failed boolean
    )`,
    `CREATE INDEX IF NOT EXISTS thread_created_at_idx ON ${qSchema}.thread (created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS thread_status_idx ON ${qSchema}.thread (status, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${qSchema}.run (
      run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      thread_id uuid NOT NULL,
      assistant_id uuid NOT NULL,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      status text NOT NULL DEFAULT 'pending',
      kwargs jsonb NOT NULL,
      multitask_strategy text NOT NULL DEFAULT 'reject',
      cancel_action text,
      cancel_reason text,
      priority smallint NOT NULL DEFAULT 0,
      attempts integer NOT NULL DEFAULT 0,
      drains integer NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS run_thread_id_idx ON ${qSchema}.run (thread_id)`,
    `CREATE INDEX IF NOT EXISTS run_pending_by_thread_time_cover ON ${qSchema}.run (thread_id, created_at, run_id) WHERE status = 'pending'`,
    `CREATE INDEX IF NOT EXISTS idx_run_thread_running ON ${qSchema}.run (thread_id) WHERE status = 'running'`,
  ];

  for (const stmt of stmts) {
    await sql.unsafe(stmt);
  }
}
