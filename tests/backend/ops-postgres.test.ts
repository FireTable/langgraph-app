import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createPostgresOps } from "@/backend/ops-postgres";

describe("backend/ops-postgres", () => {
  const url = process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL;
  let sql: postgres.Sql;
  let ops: ReturnType<typeof createPostgresOps>;
  const createdAssistants: string[] = [];
  const createdThreads: string[] = [];

  beforeAll(() => {
    if (!url) throw new Error("DATABASE_URL_TEST is required");
    sql = postgres(url, { max: 2, onnotice: () => {} });
    ops = createPostgresOps(sql);
  });

  afterEach(async () => {
    for (const tid of createdThreads.splice(0)) {
      await sql`DELETE FROM run WHERE thread_id = ${tid}::uuid`;
      await sql`DELETE FROM thread WHERE thread_id = ${tid}::uuid`;
    }
    for (const aid of createdAssistants.splice(0)) {
      await sql`DELETE FROM assistant WHERE assistant_id = ${aid}::uuid`;
    }
  });

  afterAll(async () => {
    await ops.close();
  });

  it("creates, searches, patches, versions, and deletes assistants", async () => {
    const aid = randomUUID();
    createdAssistants.push(aid);

    const created = await ops.assistants.put(
      aid,
      {
        graph_id: "agent",
        config: { configurable: { model: "gpt-4o" } },
        context: { role: "helper" },
        metadata: { tag: "unit-test" },
        if_exists: "raise",
        name: "Test Assistant",
      },
      undefined,
    );
    expect(created.assistant_id).toBe(aid);
    expect(created.version).toBe(1);

    const patched = await ops.assistants.patch(
      aid,
      { name: "Renamed", metadata: { v2: true } },
      undefined,
    );
    expect(patched.version).toBe(2);
    expect(patched.name).toBe("Renamed");
    expect(patched.metadata).toEqual({ tag: "unit-test", v2: true });

    const versions = await ops.assistants.getVersions(aid, { limit: 10, offset: 0 }, undefined);
    expect(versions.map((v) => v.version)).toEqual([2, 1]);

    const reverted = await ops.assistants.setLatest(aid, 1, undefined);
    expect(reverted.version).toBe(1);
    expect(reverted.name).toBe("Test Assistant");

    const found: string[] = [];
    for await (const item of ops.assistants.search(
      { metadata: { tag: "unit-test" }, limit: 10, offset: 0 },
      undefined,
    )) {
      found.push(item.assistant.assistant_id);
    }
    expect(found).toContain(aid);

    await ops.assistants.delete(aid, false, undefined);
    await expect(ops.assistants.get(aid, undefined)).rejects.toMatchObject({ status: 404 });
  });

  it("creates threads, atomically claims pending runs, updates status, and recovers stale runs", async () => {
    const aid = randomUUID();
    const tid = randomUUID();
    const runId = randomUUID();
    createdAssistants.push(aid);
    createdThreads.push(tid);

    await ops.assistants.put(
      aid,
      {
        graph_id: "agent",
        config: {},
        context: {},
        metadata: { created_by: "system" },
        if_exists: "do_nothing",
        name: "agent",
      },
      undefined,
    );

    const thread = await ops.threads.put(
      tid,
      { metadata: { owner: "test" }, if_exists: "raise" },
      undefined,
    );
    expect(thread.status).toBe("idle");

    const [run] = await ops.runs.put(
      runId,
      aid,
      { input: { messages: [] }, config: {} },
      { threadId: tid, multitaskStrategy: "interrupt" },
      undefined,
    );
    expect(run.run_id).toBe(runId);
    expect(run.status).toBe("pending");

    const claimed: string[] = [];
    for await (const item of ops.runs.next()) {
      claimed.push(item.run.run_id);
      expect(item.attempt).toBe(1);
      expect(item.run.status).toBe("running");

      // Second concurrent next() must NOT see the already-claimed run.
      const secondClaim: string[] = [];
      for await (const item2 of ops.runs.next()) {
        secondClaim.push(item2.run.run_id);
      }
      expect(secondClaim).toEqual([]);
    }
    expect(claimed).toEqual([runId]);

    // Simulate container crash recovery while run is 'running' and thread is 'busy'.
    await ops.recoverStaleRuns();
    const recoveredRun = await ops.runs.get(runId, tid, undefined);
    const recoveredThread = await ops.threads.get(tid, undefined);
    expect(recoveredRun?.status).toBe("error");
    expect(recoveredThread.status).toBe("error");
  });

  it("returns empty state snapshot when thread has no graph_id yet", async () => {
    const tid = randomUUID();
    createdThreads.push(tid);
    await ops.threads.put(tid, { metadata: {}, if_exists: "raise" }, undefined);

    const snap = await ops.threads.state.get({ configurable: { thread_id: tid } }, {}, undefined);
    expect(snap).toEqual({
      values: {},
      next: [],
      config: {},
      metadata: undefined,
      createdAt: undefined,
      parentConfig: undefined,
      tasks: [],
    });
  });

  it("streams published events and closes on terminal setStatus", async () => {
    const aid = randomUUID();
    const tid = randomUUID();
    const runId = randomUUID();
    createdAssistants.push(aid);
    createdThreads.push(tid);

    await ops.assistants.put(
      aid,
      { graph_id: "agent", config: {}, context: {}, metadata: {}, if_exists: "do_nothing" },
      undefined,
    );
    await ops.threads.put(tid, { metadata: {}, if_exists: "raise" }, undefined);
    await ops.runs.put(runId, aid, { input: null, config: {} }, { threadId: tid }, undefined);

    const received: Array<{ event: string; data: unknown }> = [];
    const reader = (async () => {
      for await (const evt of ops.runs.stream.join(
        runId,
        tid,
        { lastEventId: undefined },
        undefined,
      )) {
        received.push({ event: evt.event, data: evt.data });
      }
    })();

    await ops.runs.stream.publish({
      runId,
      resumable: false,
      event: "metadata",
      data: { run_id: runId, attempt: 1 },
    });
    await ops.runs.stream.publish({
      runId,
      resumable: false,
      event: "values",
      data: { ok: true },
    });
    await ops.runs.setStatus(runId, "success");
    await reader;

    expect(received).toEqual([
      { event: "metadata", data: { run_id: runId, attempt: 1 } },
      { event: "values", data: { ok: true } },
    ]);
  });
});
