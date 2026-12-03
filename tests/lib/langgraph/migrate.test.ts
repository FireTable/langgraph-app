import { randomUUID } from "node:crypto";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ensureLangGraphOpsTables, migrateLegacyCheckpointsToText } from "@/lib/langgraph/migrate";

const TEST_SCHEMA = `test_lg_migrate_${randomUUID().slice(0, 8)}`;

describe("lib/langgraph/migrate", () => {
  const url = process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL;
  let sql: postgres.Sql;

  beforeAll(async () => {
    if (!url) throw new Error("DATABASE_URL_TEST is required");
    sql = postgres(url, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await sql.unsafe(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  });

  afterAll(async () => {
    await sql?.unsafe(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await sql?.end({ timeout: 5 });
  });

  it("converts legacy uuid checkpoint tables to text without losing rows and allows PostgresSaver.setup()", async () => {
    const threadId = randomUUID();
    const checkpointId = randomUUID();
    const parentId = randomUUID();
    const taskId = randomUUID();

    // Replicate the exact legacy Python langgraph-api schema on VPS:
    // uuid keys, checkpoints missing `type`, checkpoint_writes.type NOT NULL.
    await sql.unsafe(`
      CREATE TABLE "${TEST_SCHEMA}".checkpoints (
        thread_id uuid NOT NULL,
        checkpoint_id uuid NOT NULL,
        run_id uuid,
        parent_checkpoint_id uuid,
        checkpoint jsonb NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        checkpoint_ns text NOT NULL DEFAULT '',
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      );
      CREATE TABLE "${TEST_SCHEMA}".checkpoint_blobs (
        thread_id uuid NOT NULL,
        channel text NOT NULL,
        version text NOT NULL,
        type text NOT NULL,
        blob bytea,
        checkpoint_ns text NOT NULL DEFAULT '',
        PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
      );
      CREATE TABLE "${TEST_SCHEMA}".checkpoint_writes (
        thread_id uuid NOT NULL,
        checkpoint_id uuid NOT NULL,
        task_id uuid NOT NULL,
        idx integer NOT NULL,
        channel text NOT NULL,
        type text NOT NULL,
        blob bytea NOT NULL,
        checkpoint_ns text NOT NULL DEFAULT '',
        task_path text NOT NULL DEFAULT '',
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      );
    `);

    await sql`
      INSERT INTO ${sql(TEST_SCHEMA)}.checkpoints (thread_id, checkpoint_id, parent_checkpoint_id, checkpoint, metadata, checkpoint_ns)
      VALUES (
        ${threadId}::uuid,
        ${checkpointId}::uuid,
        ${parentId}::uuid,
        ${sql.json({ v: 4, id: checkpointId, channel_versions: { messages: "1" } })},
        ${sql.json({ source: "loop" })},
        ''
      )
    `;
    await sql`
      INSERT INTO ${sql(TEST_SCHEMA)}.checkpoint_blobs (thread_id, channel, version, type, blob, checkpoint_ns)
      VALUES (${threadId}::uuid, 'messages', '1', 'json', ${Buffer.from(JSON.stringify([{ content: "hello" }]), "utf-8")}, '')
    `;
    await sql`
      INSERT INTO ${sql(TEST_SCHEMA)}.checkpoint_writes (thread_id, checkpoint_id, task_id, idx, channel, type, blob, checkpoint_ns)
      VALUES (${threadId}::uuid, ${checkpointId}::uuid, ${taskId}::uuid, 0, 'messages', 'json', ${Buffer.from("[]", "utf-8")}, '')
    `;

    const migrated = await migrateLegacyCheckpointsToText(sql, TEST_SCHEMA);
    expect(migrated).toBe(true);

    // Running PostgresSaver.setup() against the migrated schema must succeed cleanly.
    const saver = PostgresSaver.fromConnString(url!, { schema: TEST_SCHEMA });
    try {
      await saver.setup();
      const tuple = await saver.getTuple({ configurable: { thread_id: threadId } });
      expect(tuple).toBeDefined();
      expect(tuple?.config.configurable?.checkpoint_id).toBe(checkpointId);
      expect(tuple?.parentConfig?.configurable?.checkpoint_id).toBe(parentId);
      expect(tuple?.checkpoint.channel_values).toEqual({ messages: [{ content: "hello" }] });
    } finally {
      await saver.end();
    }

    // Re-running migration is idempotent and returns false once already text.
    const secondRun = await migrateLegacyCheckpointsToText(sql, TEST_SCHEMA);
    expect(secondRun).toBe(false);
  });

  it("creates assistant, assistant_versions, thread, and run tables idempotently", async () => {
    await ensureLangGraphOpsTables(sql, TEST_SCHEMA);
    await ensureLangGraphOpsTables(sql, TEST_SCHEMA);

    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${TEST_SCHEMA}
        AND table_name IN ('assistant', 'assistant_versions', 'thread', 'run')
      ORDER BY table_name
    `;
    expect(tables.map((t) => t.table_name)).toEqual([
      "assistant",
      "assistant_versions",
      "run",
      "thread",
    ]);
  });
});
