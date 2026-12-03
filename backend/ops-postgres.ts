import {
  Command,
  Send,
  type BaseCheckpointSaver,
  type BaseStore,
  type StateSnapshot,
} from "@langchain/langgraph";
import { v7 as uuid7, v5 as uuid5 } from "@langchain/core/utils/uuid";
import { handleAuthEvent, isAuthMatching, type AuthContext } from "@langchain/langgraph-api/auth";
import { getGraph } from "@langchain/langgraph-api/graph";
import {
  HTTPException,
  type Assistant,
  type AssistantVersion,
  type AssistantsRepo,
  type CheckpointPayload,
  type IfNotExists,
  type Metadata,
  type MultitaskStrategy,
  type OnConflictBehavior,
  type Ops,
  type Run,
  type RunCommand,
  type RunKwargs,
  type RunStatus,
  type RunnableConfig,
  type RunsRepo,
  type RunsStreamRepo,
  type Thread,
  type ThreadStatus,
  type ThreadsRepo,
  type ThreadsStateRepo,
} from "@langchain/langgraph-api/storage";
import type postgres from "postgres";

const NAMESPACE_GRAPH = new Uint8Array([
  0x6b, 0xa7, 0xb8, 0x21, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8,
]);

type StreamEventMessage = {
  topic: string;
  data: unknown;
  normalized?: boolean;
};

class TimeoutError extends Error {}
class AbortError extends Error {}

class StreamQueue {
  private readonly log: StreamEventMessage[] = [];
  private listeners: Array<(idx: number) => void> = [];
  private nextId = 0;
  private readonly resumable: boolean;

  constructor(options: { resumable: boolean }) {
    this.resumable = options.resumable;
  }

  push(item: StreamEventMessage): void {
    this.log.push(item);
    for (const listener of this.listeners) listener(this.nextId);
    this.nextId += 1;
  }

  async get(options: {
    timeout: number;
    lastEventId?: string;
    signal?: AbortSignal;
  }): Promise<[id: string, message: StreamEventMessage]> {
    if (this.resumable) {
      const lastEventId = options.lastEventId;
      let targetId: number | null = lastEventId != null ? +lastEventId + 1 : null;
      if (
        targetId == null ||
        Number.isNaN(targetId) ||
        targetId < 0 ||
        targetId >= this.log.length
      ) {
        targetId = null;
      }
      if (targetId != null) return [String(targetId), this.log[targetId]!];
    } else if (this.log.length > 0) {
      const nextId = this.nextId - this.log.length;
      return [String(nextId), this.log.shift()!];
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    let resolver: ((idx: number) => void) | undefined;
    const clean = new AbortController();

    return await new Promise<number>((resolve, reject) => {
      timeout = setTimeout(() => reject(new TimeoutError()), options.timeout);
      resolver = resolve;
      options.signal?.addEventListener("abort", () => reject(new AbortError()), {
        signal: clean.signal,
      });
      this.listeners.push(resolver);
    })
      .then((idx): [string, StreamEventMessage] => {
        if (this.resumable) return [String(idx), this.log[idx]!];
        const nextId = this.nextId - this.log.length;
        return [String(nextId), this.log.shift()!];
      })
      .finally(() => {
        this.listeners = this.listeners.filter((l) => l !== resolver);
        clearTimeout(timeout);
        clean.abort();
      });
  }
}

class RunStreamManager {
  private readonly readers: Record<string, StreamQueue> = {};
  private readonly control: Record<string, AbortController> = {};

  getQueue(runId: string, options: { resumable: boolean }): StreamQueue {
    this.readers[runId] ??= new StreamQueue(options);
    return this.readers[runId]!;
  }

  getControl(runId: string): AbortController | undefined {
    return this.control[runId];
  }

  isLocked(runId: string): boolean {
    return this.control[runId] != null;
  }

  lock(runId: string): AbortSignal {
    this.control[runId] = new AbortController();
    return this.control[runId]!.signal;
  }

  unlock(runId: string): void {
    delete this.control[runId];
  }
}

function cleanJson(value: unknown, fallback: unknown = {}): postgres.JSONValue {
  return JSON.parse(
    JSON.stringify(value ?? fallback) ?? JSON.stringify(fallback),
  ) as postgres.JSONValue;
}

function toDate(value: Date | string | null | undefined): Date {
  if (value instanceof Date) return value;
  return value ? new Date(value) : new Date();
}

function toLangGraphCommand(command: RunCommand): Command {
  const goto = command.goto != null && !Array.isArray(command.goto) ? [command.goto] : command.goto;
  return new Command({
    goto: goto?.map((item) => (typeof item === "string" ? item : new Send(item.node, item.input))),
    update: command.update,
    resume: command.resume,
  });
}

function serializeErrorObject(error: unknown): { error: string; message: string } {
  if (error instanceof Error) return { error: error.name, message: error.message };
  return { error: "Error", message: JSON.stringify(error) };
}

type AssistantRow = {
  assistant_id: string;
  graph_id: string;
  created_at: Date | string;
  updated_at: Date | string;
  config: RunnableConfig;
  metadata: Metadata;
  version: number;
  name: string | null;
  description: string | null;
  context: unknown;
};

type AssistantVersionRow = {
  assistant_id: string;
  version: number;
  graph_id: string;
  config: RunnableConfig;
  metadata: Metadata;
  created_at: Date | string;
  name: string | null;
  description: string | null;
  context: unknown;
};

type ThreadRow = {
  thread_id: string;
  created_at: Date | string;
  updated_at: Date | string;
  metadata: Metadata;
  status: ThreadStatus;
  config: RunnableConfig;
  values: Record<string, unknown> | null;
  interrupts: Record<string, unknown> | null;
};

type RunRow = {
  run_id: string;
  thread_id: string;
  assistant_id: string;
  created_at: Date | string;
  updated_at: Date | string;
  metadata: Metadata;
  status: RunStatus;
  kwargs: RunKwargs;
  multitask_strategy: MultitaskStrategy;
  attempts: number;
};

function mapAssistant(row: AssistantRow): Assistant {
  return {
    assistant_id: row.assistant_id,
    graph_id: row.graph_id,
    created_at: toDate(row.created_at),
    updated_at: toDate(row.updated_at),
    config: row.config ?? {},
    metadata: row.metadata ?? {},
    version: row.version ?? 1,
    name: row.name ?? row.graph_id,
    description: row.description ?? null,
    context: row.context ?? {},
  };
}

function mapAssistantVersion(row: AssistantVersionRow): AssistantVersion {
  return {
    assistant_id: row.assistant_id,
    version: row.version,
    graph_id: row.graph_id,
    config: row.config ?? {},
    context: row.context ?? {},
    metadata: row.metadata ?? {},
    created_at: toDate(row.created_at),
    name: row.name ?? row.graph_id,
    description: row.description ?? null,
  };
}

function mapThread(row: ThreadRow): Thread {
  return {
    thread_id: row.thread_id,
    created_at: toDate(row.created_at),
    updated_at: toDate(row.updated_at),
    metadata: row.metadata ?? {},
    config: row.config ?? {},
    status: row.status,
    values: row.values ?? undefined,
    interrupts: row.interrupts ?? undefined,
  };
}

function mapRun(row: RunRow): Run {
  return {
    run_id: row.run_id,
    thread_id: row.thread_id,
    assistant_id: row.assistant_id,
    created_at: toDate(row.created_at),
    updated_at: toDate(row.updated_at),
    status: row.status,
    metadata: row.metadata ?? {},
    kwargs: row.kwargs ?? {},
    multitask_strategy: row.multitask_strategy ?? "reject",
  };
}

class PostgresAssistants implements AssistantsRepo {
  constructor(
    private readonly sql: postgres.Sql,
    private readonly checkpointer?: BaseCheckpointSaver,
  ) {}

  async *search(
    options: Parameters<AssistantsRepo["search"]>[0],
    auth: AuthContext | undefined,
  ): AsyncGenerator<{ assistant: Assistant; total: number }> {
    const [filters] = await handleAuthEvent(auth, "assistants:search", {
      graph_id: options.graph_id,
      metadata: options.metadata,
      limit: options.limit,
      offset: options.offset,
    });

    const sortCol =
      options.sort_by === "assistant_id" ||
      options.sort_by === "created_at" ||
      options.sort_by === "updated_at" ||
      options.sort_by === "name" ||
      options.sort_by === "graph_id"
        ? options.sort_by
        : "created_at";
    const sortDir = options.sort_order === "asc" ? "ASC" : "DESC";

    const conditions: string[] = [];
    const params: postgres.ParameterOrJSON<never>[] = [];
    const addParam = (val: unknown) => {
      params.push(val as postgres.ParameterOrJSON<never>);
      return `$${params.length}`;
    };

    if (options.graph_id != null) {
      conditions.push(`graph_id = ${addParam(options.graph_id)}`);
    }
    if (options.name != null) {
      conditions.push(`COALESCE(name, graph_id) ILIKE ${addParam(`%${options.name}%`)}`);
    }
    if (options.metadata != null) {
      conditions.push(`metadata @> ${addParam(this.sql.json(cleanJson(options.metadata)))}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await this.sql.unsafe<AssistantRow[]>(
      `SELECT * FROM assistant ${where} ORDER BY ${sortCol} ${sortDir}`,
      params,
    );
    const filtered = rows.map(mapAssistant).filter((a) => isAuthMatching(a.metadata, filters));
    const total = filtered.length;
    for (const assistant of filtered.slice(options.offset, options.offset + options.limit)) {
      yield { assistant, total };
    }
  }

  async get(assistant_id: string, auth: AuthContext | undefined): Promise<Assistant> {
    const [filters] = await handleAuthEvent(auth, "assistants:read", { assistant_id });
    const [row] = await this.sql<AssistantRow[]>`
      SELECT * FROM assistant WHERE assistant_id = ${assistant_id}::uuid
    `;
    if (!row) throw new HTTPException(404, { message: "Assistant not found" });
    const assistant = mapAssistant(row);
    if (!isAuthMatching(assistant.metadata, filters)) {
      throw new HTTPException(404, { message: "Assistant not found" });
    }
    return assistant;
  }

  async put(
    assistant_id: string,
    options: Parameters<AssistantsRepo["put"]>[1],
    auth: AuthContext | undefined,
  ): Promise<Assistant> {
    const [filters, mutable] = await handleAuthEvent(auth, "assistants:create", {
      assistant_id,
      config: options.config,
      context: options.context,
      graph_id: options.graph_id,
      metadata: options.metadata,
      if_exists: options.if_exists,
      name: options.name,
      description: options.description,
    });

    return await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [existing] = await q<AssistantRow[]>`
        SELECT * FROM assistant WHERE assistant_id = ${assistant_id}::uuid
      `;
      if (existing) {
        const mapped = mapAssistant(existing);
        if (!isAuthMatching(mapped.metadata, filters) || options.if_exists === "raise") {
          throw new HTTPException(409, { message: "Assistant already exists" });
        }
        return mapped;
      }

      const name = options.name || options.graph_id;
      const metadataJson = this.sql.json(cleanJson(mutable.metadata, {}));
      const configJson = this.sql.json(cleanJson(options.config, {}));
      const contextJson = this.sql.json(cleanJson(options.context, {}));
      const desc = options.description ?? null;

      const [inserted] = await q<AssistantRow[]>`
        INSERT INTO assistant (assistant_id, graph_id, config, metadata, version, name, description, context)
        VALUES (
          ${assistant_id}::uuid,
          ${options.graph_id},
          ${configJson},
          ${metadataJson},
          1,
          ${name},
          ${desc},
          ${contextJson}
        )
        RETURNING *
      `;
      await q`
        INSERT INTO assistant_versions (assistant_id, version, graph_id, config, metadata, name, description, context)
        VALUES (
          ${assistant_id}::uuid,
          1,
          ${options.graph_id},
          ${configJson},
          ${metadataJson},
          ${name},
          ${desc},
          ${contextJson}
        )
      `;
      return mapAssistant(inserted!);
    });
  }

  async patch(
    assistantId: string,
    options: Parameters<AssistantsRepo["patch"]>[1],
    auth: AuthContext | undefined,
  ): Promise<Assistant> {
    const [filters, mutable] = await handleAuthEvent(auth, "assistants:update", {
      assistant_id: assistantId,
      graph_id: options?.graph_id,
      config: options?.config,
      metadata: options?.metadata,
      name: options?.name,
      description: options?.description,
    });

    return await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [existing] = await q<AssistantRow[]>`
        SELECT * FROM assistant WHERE assistant_id = ${assistantId}::uuid FOR UPDATE
      `;
      if (!existing) throw new HTTPException(404, { message: "Assistant not found" });
      if (!isAuthMatching(existing.metadata, filters)) {
        throw new HTTPException(404, { message: "Assistant not found" });
      }

      const nextGraphId = options?.graph_id ?? existing.graph_id;
      const nextConfig = options?.config ?? existing.config ?? {};
      const nextContext = options?.context ?? existing.context ?? {};
      const nextName = options?.name ?? existing.name ?? existing.graph_id;
      const nextDesc =
        options?.description !== undefined ? options.description : existing.description;
      const nextMetadata =
        mutable.metadata != null
          ? { ...existing.metadata, ...mutable.metadata }
          : existing.metadata;

      const [maxRow] = await q<{ max_v: number | null }[]>`
        SELECT MAX(version)::int AS max_v FROM assistant_versions WHERE assistant_id = ${assistantId}::uuid
      `;
      const nextVersion = (maxRow?.max_v ?? existing.version ?? 0) + 1;

      const configJson = this.sql.json(cleanJson(nextConfig, {}));
      const metadataJson = this.sql.json(cleanJson(nextMetadata, {}));
      const contextJson = this.sql.json(cleanJson(nextContext, {}));

      const [updated] = await q<AssistantRow[]>`
        UPDATE assistant
        SET graph_id = ${nextGraphId},
            config = ${configJson},
            context = ${contextJson},
            metadata = ${metadataJson},
            name = ${nextName},
            description = ${nextDesc},
            version = ${nextVersion},
            updated_at = NOW()
        WHERE assistant_id = ${assistantId}::uuid
        RETURNING *
      `;
      await q`
        INSERT INTO assistant_versions (assistant_id, version, graph_id, config, metadata, name, description, context)
        VALUES (
          ${assistantId}::uuid,
          ${nextVersion},
          ${nextGraphId},
          ${configJson},
          ${metadataJson},
          ${nextName},
          ${nextDesc},
          ${contextJson}
        )
      `;
      return mapAssistant(updated!);
    });
  }

  async delete(
    assistant_id: string,
    delete_threads: boolean,
    auth: AuthContext | undefined,
  ): Promise<string[]> {
    const [filters] = await handleAuthEvent(auth, "assistants:delete", { assistant_id });
    const deletedThreadIds: string[] = [];

    await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [existing] = await q<AssistantRow[]>`
        SELECT * FROM assistant WHERE assistant_id = ${assistant_id}::uuid
      `;
      if (!existing || !isAuthMatching(existing.metadata, filters)) {
        throw new HTTPException(404, { message: "Assistant not found" });
      }
      await q`DELETE FROM run WHERE assistant_id = ${assistant_id}::uuid`;
      if (delete_threads) {
        const rows = await q<{ thread_id: string }[]>`
          DELETE FROM thread WHERE metadata->>'assistant_id' = ${assistant_id} RETURNING thread_id
        `;
        for (const r of rows) deletedThreadIds.push(r.thread_id);
      }
      await q`DELETE FROM assistant WHERE assistant_id = ${assistant_id}::uuid`;
    });

    if (this.checkpointer && deletedThreadIds.length > 0) {
      await Promise.all(deletedThreadIds.map((tid) => this.checkpointer!.deleteThread(tid)));
    }
    return [assistant_id];
  }

  async setLatest(
    assistant_id: string,
    version: number,
    auth: AuthContext | undefined,
  ): Promise<Assistant> {
    const [filters] = await handleAuthEvent(auth, "assistants:update", {
      assistant_id,
      version,
    });
    return await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [existing] = await q<AssistantRow[]>`
        SELECT * FROM assistant WHERE assistant_id = ${assistant_id}::uuid
      `;
      if (!existing || !isAuthMatching(existing.metadata, filters)) {
        throw new HTTPException(404, { message: "Assistant not found" });
      }
      const [ver] = await q<AssistantVersionRow[]>`
        SELECT * FROM assistant_versions
        WHERE assistant_id = ${assistant_id}::uuid AND version = ${version}
      `;
      if (!ver) throw new HTTPException(404, { message: "Assistant version not found" });
      const [updated] = await q<AssistantRow[]>`
        UPDATE assistant
        SET config = ${this.sql.json(cleanJson(ver.config, {}))},
            metadata = ${this.sql.json(cleanJson(ver.metadata, {}))},
            version = ${ver.version},
            name = ${ver.name ?? existing.graph_id},
            updated_at = NOW()
        WHERE assistant_id = ${assistant_id}::uuid
        RETURNING *
      `;
      return mapAssistant(updated!);
    });
  }

  async getVersions(
    assistant_id: string,
    options: Parameters<AssistantsRepo["getVersions"]>[1],
    auth: AuthContext | undefined,
  ): Promise<AssistantVersion[]> {
    const [filters] = await handleAuthEvent(auth, "assistants:read", { assistant_id });
    const rows =
      options.metadata != null
        ? await this.sql<AssistantVersionRow[]>`
          SELECT * FROM assistant_versions
          WHERE assistant_id = ${assistant_id}::uuid
            AND metadata @> ${this.sql.json(cleanJson(options.metadata))}
          ORDER BY version DESC
        `
        : await this.sql<AssistantVersionRow[]>`
          SELECT * FROM assistant_versions
          WHERE assistant_id = ${assistant_id}::uuid
          ORDER BY version DESC
        `;
    return rows
      .map(mapAssistantVersion)
      .filter((v) => isAuthMatching(v.metadata, filters))
      .slice(options.offset, options.offset + options.limit);
  }

  async count(
    options: Parameters<AssistantsRepo["count"]>[0],
    auth: AuthContext | undefined,
  ): Promise<number> {
    let total = 0;
    for await (const item of this.search({ ...options, limit: 1, offset: 0 }, auth)) {
      total = item.total;
      break;
    }
    return total;
  }
}

class PostgresThreadsState implements ThreadsStateRepo {
  constructor(
    private readonly sql: postgres.Sql,
    private readonly threads: PostgresThreads,
    private readonly checkpointer?: BaseCheckpointSaver,
    private readonly store?: BaseStore,
  ) {}

  async get(
    config: RunnableConfig,
    options: { subgraphs?: boolean },
    auth: AuthContext | undefined,
  ): Promise<StateSnapshot> {
    const subgraphs = options.subgraphs ?? false;
    const threadId = config.configurable?.thread_id;
    const thread = threadId ? await this.threads.get(threadId, auth) : undefined;
    const graphId = thread?.metadata?.graph_id;
    if (!thread || typeof graphId !== "string") {
      return {
        values: {},
        next: [],
        config: {},
        metadata: undefined,
        createdAt: undefined,
        parentConfig: undefined,
        tasks: [],
      };
    }

    const graph = await getGraph(graphId, thread.config, {
      checkpointer: this.checkpointer,
      store: this.store,
    });
    const result = await graph.getState(config, { subgraphs });
    if (
      result.metadata != null &&
      "checkpoint_ns" in result.metadata &&
      result.metadata.checkpoint_ns === ""
    ) {
      delete result.metadata.checkpoint_ns;
    }
    return result;
  }

  async post(
    config: RunnableConfig,
    values: Record<string, unknown>[] | Record<string, unknown> | null | undefined,
    asNode: string | undefined,
    auth: AuthContext | undefined,
  ): Promise<{ checkpoint: Record<string, unknown> | undefined }> {
    const threadId = config.configurable?.thread_id;
    const [filters] = await handleAuthEvent(auth, "threads:update", { thread_id: threadId });
    const thread = threadId ? await this.threads.get(threadId, auth) : undefined;
    if (!thread) throw new HTTPException(404, { message: `Thread ${threadId} not found` });
    if (!isAuthMatching(thread.metadata, filters)) throw new HTTPException(403);

    const [busy] = await this.sql<{ one: number }[]>`
      SELECT 1 AS one FROM run
      WHERE thread_id = ${threadId!}::uuid AND status IN ('pending', 'running')
      LIMIT 1
    `;
    if (busy) throw new HTTPException(409, { message: "Thread is busy" });

    const graphId = thread.metadata?.graph_id;
    if (typeof graphId !== "string") {
      throw new HTTPException(400, { message: `Thread ${threadId} has no graph ID` });
    }

    const mutableConfig: RunnableConfig = {
      ...config,
      configurable: { ...config.configurable, graph_id: config.configurable?.graph_id ?? graphId },
    };
    const graph = await getGraph(graphId, thread.config, {
      checkpointer: this.checkpointer,
      store: this.store,
    });
    const updateConfig = structuredClone(mutableConfig);
    updateConfig.configurable ??= {};
    updateConfig.configurable.checkpoint_ns ??= "";
    const nextConfig = await graph.updateState(updateConfig, values, asNode);
    const state = await this.get(mutableConfig, { subgraphs: false }, auth);
    await this.sql`
      UPDATE thread
      SET values = ${this.sql.json(cleanJson(state.values, {}))}, updated_at = NOW()
      WHERE thread_id = ${threadId!}::uuid
    `;
    return { checkpoint: nextConfig.configurable };
  }

  async bulk(
    config: RunnableConfig,
    supersteps: Parameters<ThreadsStateRepo["bulk"]>[1],
    auth: AuthContext | undefined,
  ): Promise<{ checkpoint: Record<string, unknown> | undefined } | unknown[]> {
    const threadId = config.configurable?.thread_id;
    if (!threadId) return [];
    const [filters] = await handleAuthEvent(auth, "threads:update", { thread_id: threadId });
    const thread = await this.threads.get(threadId, auth);
    if (!isAuthMatching(thread.metadata, filters)) throw new HTTPException(403);

    const graphId = thread.metadata?.graph_id;
    if (typeof graphId !== "string") {
      throw new HTTPException(400, { message: `Thread ${threadId} has no graph ID` });
    }

    const mutableConfig: RunnableConfig = {
      ...config,
      configurable: { ...config.configurable, graph_id: config.configurable?.graph_id ?? graphId },
    };
    const graph = await getGraph(graphId, thread.config, {
      checkpointer: this.checkpointer,
      store: this.store,
    });
    const updateConfig = structuredClone(mutableConfig);
    updateConfig.configurable ??= {};
    updateConfig.configurable.checkpoint_ns ??= "";
    const nextConfig = await graph.bulkUpdateState(
      updateConfig,
      supersteps.map((step) => ({
        updates: step.updates.map((u) => ({
          values: u.command != null ? toLangGraphCommand(u.command) : u.values,
          asNode: u.as_node,
        })),
      })),
    );
    const state = await this.get(mutableConfig, { subgraphs: false }, auth);
    await this.sql`
      UPDATE thread
      SET values = ${this.sql.json(cleanJson(state.values, {}))}, updated_at = NOW()
      WHERE thread_id = ${threadId}::uuid
    `;
    return { checkpoint: nextConfig.configurable };
  }

  async list(
    config: RunnableConfig,
    options: Parameters<ThreadsStateRepo["list"]>[1],
    auth: AuthContext | undefined,
  ): Promise<StateSnapshot[]> {
    const threadId = config.configurable?.thread_id;
    if (!threadId) return [];
    const [filters] = await handleAuthEvent(auth, "threads:read", { thread_id: threadId });
    const thread = await this.threads.get(threadId, auth);
    if (!isAuthMatching(thread.metadata, filters)) return [];

    const graphId = thread.metadata?.graph_id;
    if (typeof graphId !== "string") return [];

    const graph = await getGraph(graphId, thread.config, {
      checkpointer: this.checkpointer,
      store: this.store,
    });
    const before =
      typeof options?.before === "string"
        ? { configurable: { checkpoint_id: options.before } }
        : options?.before;
    const states: StateSnapshot[] = [];
    for await (const state of graph.getStateHistory(config, {
      limit: options?.limit ?? 10,
      before,
      filter: options?.metadata,
    })) {
      states.push(state);
    }
    return states;
  }
}

class PostgresThreads implements ThreadsRepo {
  readonly state: ThreadsStateRepo;

  constructor(
    private readonly sql: postgres.Sql,
    private readonly checkpointer?: BaseCheckpointSaver,
    store?: BaseStore,
  ) {
    this.state = new PostgresThreadsState(sql, this, checkpointer, store);
  }

  async *search(
    options: Parameters<ThreadsRepo["search"]>[0],
    auth: AuthContext | undefined,
  ): AsyncGenerator<{ thread: Thread; total: number }> {
    const [filters] = await handleAuthEvent(auth, "threads:search", {
      metadata: options.metadata,
      ids: options.ids,
      status: options.status,
      values: options.values,
      limit: options.limit,
      offset: options.offset,
    });

    const sortCol =
      options.sort_by === "thread_id" ||
      options.sort_by === "status" ||
      options.sort_by === "created_at" ||
      options.sort_by === "updated_at"
        ? options.sort_by
        : "created_at";
    const sortDir = options.sort_order === "asc" ? "ASC" : "DESC";

    const conditions: string[] = [];
    const params: postgres.ParameterOrJSON<never>[] = [];
    const addParam = (val: unknown) => {
      params.push(val as postgres.ParameterOrJSON<never>);
      return `$${params.length}`;
    };

    if (options.ids != null && options.ids.length > 0) {
      conditions.push(`thread_id = ANY(${addParam(options.ids)}::uuid[])`);
    }
    if (options.metadata != null) {
      conditions.push(`metadata @> ${addParam(this.sql.json(cleanJson(options.metadata)))}`);
    }
    if (options.values != null) {
      conditions.push(
        `(values IS NULL OR values @> ${addParam(this.sql.json(cleanJson(options.values)))})`,
      );
    }
    if (options.status != null) {
      conditions.push(`status = ${addParam(options.status)}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await this.sql.unsafe<ThreadRow[]>(
      `SELECT thread_id, created_at, updated_at, metadata, status, config, values, interrupts FROM thread ${where} ORDER BY ${sortCol} ${sortDir}`,
      params,
    );
    const filtered = rows.map(mapThread).filter((t) => isAuthMatching(t.metadata, filters));
    const total = filtered.length;
    for (const thread of filtered.slice(options.offset, options.offset + options.limit)) {
      yield { thread, total };
    }
  }

  async get(thread_id: string, auth: AuthContext | undefined): Promise<Thread> {
    const [filters] = await handleAuthEvent(auth, "threads:read", { thread_id });
    const [row] = await this.sql<ThreadRow[]>`
      SELECT thread_id, created_at, updated_at, metadata, status, config, values, interrupts
      FROM thread WHERE thread_id = ${thread_id}::uuid
    `;
    if (!row) {
      throw new HTTPException(404, { message: `Thread with ID ${thread_id} not found` });
    }
    const thread = mapThread(row);
    if (!isAuthMatching(thread.metadata, filters)) {
      throw new HTTPException(404, { message: `Thread with ID ${thread_id} not found` });
    }
    return thread;
  }

  async put(
    thread_id: string,
    options: Parameters<ThreadsRepo["put"]>[1],
    auth: AuthContext | undefined,
  ): Promise<Thread> {
    const [filters, mutable] = await handleAuthEvent(auth, "threads:create", {
      thread_id,
      metadata: options.metadata,
      if_exists: options.if_exists,
    });

    const [existing] = await this.sql<ThreadRow[]>`
      SELECT thread_id, created_at, updated_at, metadata, status, config, values, interrupts
      FROM thread WHERE thread_id = ${thread_id}::uuid
    `;
    if (existing) {
      const mapped = mapThread(existing);
      if (!isAuthMatching(mapped.metadata, filters) || options?.if_exists === "raise") {
        throw new HTTPException(409, { message: "Thread already exists" });
      }
      return mapped;
    }

    const [inserted] = await this.sql<ThreadRow[]>`
      INSERT INTO thread (thread_id, metadata, status, config, interrupts)
      VALUES (
        ${thread_id}::uuid,
        ${this.sql.json(cleanJson(mutable?.metadata, {}))},
        'idle',
        '{}'::jsonb,
        '{}'::jsonb
      )
      ON CONFLICT (thread_id) DO NOTHING
      RETURNING thread_id, created_at, updated_at, metadata, status, config, values, interrupts
    `;
    if (inserted) return mapThread(inserted);
    return await this.get(thread_id, auth);
  }

  async patch(
    threadId: string,
    options: Parameters<ThreadsRepo["patch"]>[1],
    auth: AuthContext | undefined,
  ): Promise<Thread> {
    const [filters, mutable] = await handleAuthEvent(auth, "threads:update", {
      thread_id: threadId,
      metadata: options.metadata,
    });

    return await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [existing] = await q<ThreadRow[]>`
        SELECT thread_id, created_at, updated_at, metadata, status, config, values, interrupts
        FROM thread WHERE thread_id = ${threadId}::uuid FOR UPDATE
      `;
      if (!existing || !isAuthMatching(existing.metadata, filters)) {
        throw new HTTPException(404, { message: "Thread not found" });
      }
      const nextMeta =
        mutable.metadata != null
          ? { ...existing.metadata, ...mutable.metadata }
          : existing.metadata;
      const [updated] = await q<ThreadRow[]>`
        UPDATE thread
        SET metadata = ${this.sql.json(cleanJson(nextMeta, {}))}, updated_at = NOW()
        WHERE thread_id = ${threadId}::uuid
        RETURNING thread_id, created_at, updated_at, metadata, status, config, values, interrupts
      `;
      return mapThread(updated!);
    });
  }

  async setStatus(
    threadId: string,
    options: { checkpoint?: CheckpointPayload; exception?: Error },
  ): Promise<void> {
    const hasNext = options.checkpoint != null ? options.checkpoint.next.length > 0 : false;
    const [pendingRow] = await this.sql<{ one: number }[]>`
      SELECT 1 AS one FROM run WHERE thread_id = ${threadId}::uuid AND status = 'pending' LIMIT 1
    `;
    let status: ThreadStatus = "idle";
    if (options.exception != null) status = "error";
    else if (hasNext) status = "interrupted";
    else if (pendingRow) status = "busy";

    const valuesJson =
      options.checkpoint != null ? this.sql.json(cleanJson(options.checkpoint.values, {})) : null;
    const interruptsObj =
      options.checkpoint != null
        ? options.checkpoint.tasks.reduce<Record<string, unknown>>((acc, task) => {
            if (task.interrupts) acc[task.id] = task.interrupts;
            return acc;
          }, {})
        : {};
    const errorBuf =
      options.exception != null
        ? Buffer.from(JSON.stringify(serializeErrorObject(options.exception)), "utf-8")
        : null;

    const updated = await this.sql<{ thread_id: string }[]>`
      UPDATE thread
      SET status = ${status},
          values = ${valuesJson},
          interrupts = ${this.sql.json(cleanJson(interruptsObj, {}))},
          error = ${errorBuf},
          has_next = ${hasNext},
          failed = ${options.exception != null},
          state_updated_at = NOW(),
          updated_at = NOW()
      WHERE thread_id = ${threadId}::uuid
      RETURNING thread_id
    `;
    if (updated.length === 0) throw new HTTPException(404, { message: "Thread not found" });
  }

  async delete(thread_id: string, auth: AuthContext | undefined): Promise<string[]> {
    const [filters] = await handleAuthEvent(auth, "threads:delete", { thread_id });
    await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [existing] = await q<ThreadRow[]>`
        SELECT thread_id, metadata FROM thread WHERE thread_id = ${thread_id}::uuid
      `;
      if (!existing || !isAuthMatching(existing.metadata, filters)) {
        throw new HTTPException(404, { message: `Thread with ID ${thread_id} not found` });
      }
      await q`DELETE FROM run WHERE thread_id = ${thread_id}::uuid`;
      await q`DELETE FROM thread WHERE thread_id = ${thread_id}::uuid`;
    });
    if (this.checkpointer) {
      await this.checkpointer.deleteThread(thread_id);
    }
    return [thread_id];
  }

  async copy(thread_id: string, auth: AuthContext | undefined): Promise<Thread> {
    const [filters] = await handleAuthEvent(auth, "threads:read", { thread_id });
    const [existing] = await this.sql<ThreadRow[]>`
      SELECT thread_id, created_at, updated_at, metadata, status, config, values, interrupts
      FROM thread WHERE thread_id = ${thread_id}::uuid
    `;
    if (!existing || !isAuthMatching(existing.metadata, filters)) {
      throw new HTTPException(409, { message: "Thread not found" });
    }
    const newThreadId = uuid7();
    const newMetadata = { ...existing.metadata, thread_id: newThreadId };
    await handleAuthEvent(auth, "threads:create", {
      thread_id: newThreadId,
      metadata: newMetadata,
    });

    const [copied] = await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const rows = await q<ThreadRow[]>`
        INSERT INTO thread (thread_id, metadata, config, status, values, interrupts)
        VALUES (
          ${newThreadId}::uuid,
          ${this.sql.json(cleanJson(newMetadata, {}))},
          ${this.sql.json(cleanJson(existing.config, {}))},
          'idle',
          ${existing.values != null ? this.sql.json(cleanJson(existing.values, {})) : null},
          '{}'::jsonb
        )
        RETURNING thread_id, created_at, updated_at, metadata, status, config, values, interrupts
      `;
      await q`
        INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
        SELECT ${newThreadId}, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata
        FROM checkpoints WHERE thread_id = ${thread_id}
      `;
      await q`
        INSERT INTO checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob)
        SELECT ${newThreadId}, checkpoint_ns, channel, version, type, blob
        FROM checkpoint_blobs WHERE thread_id = ${thread_id}
      `;
      await q`
        INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, blob)
        SELECT ${newThreadId}, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, blob
        FROM checkpoint_writes WHERE thread_id = ${thread_id}
      `;
      return rows;
    });
    return mapThread(copied!);
  }

  async count(
    options: Parameters<ThreadsRepo["count"]>[0],
    auth: AuthContext | undefined,
  ): Promise<number> {
    let total = 0;
    for await (const item of this.search({ ...options, limit: 1, offset: 0 }, auth)) {
      total = item.total;
      break;
    }
    return total;
  }
}

class PostgresRunsStream implements RunsStreamRepo {
  constructor(
    private readonly runs: PostgresRuns,
    private readonly streamManager: RunStreamManager,
  ) {}

  async *join(
    runId: string,
    threadId: string | undefined,
    options: Parameters<RunsStreamRepo["join"]>[2],
    auth: AuthContext | undefined,
  ): AsyncGenerator<{ id?: string; event: string; data: unknown }> {
    const signal = options?.signal;
    const queue = this.streamManager.getQueue(runId, {
      resumable: options.lastEventId != null,
    });
    const [filters] = await handleAuthEvent(auth, "threads:read", { thread_id: threadId });
    if (filters != null && threadId != null) {
      try {
        const thread = await this.runs.threads.get(threadId, auth);
        if (!isAuthMatching(thread.metadata, filters)) {
          yield { event: "error", data: { error: "Error", message: "404: Thread not found" } };
          return;
        }
      } catch {
        yield { event: "error", data: { error: "Error", message: "404: Thread not found" } };
        return;
      }
    }

    let lastEventId = options?.lastEventId;
    while (!signal?.aborted) {
      try {
        const [id, message] = await queue.get({
          timeout: 500,
          signal,
          lastEventId,
        });
        lastEventId = id;
        if (message.topic === `run:${runId}:control`) {
          if (message.data === "done") break;
        } else {
          const streamTopic = message.topic.substring(`run:${runId}:stream:`.length);
          yield {
            id,
            event: streamTopic,
            data: message.data,
            ...(message.normalized != null ? { normalized: message.normalized } : {}),
          };
        }
      } catch (error) {
        if (error instanceof AbortError) break;
        const run = await this.runs.get(runId, threadId, auth);
        if (run == null) {
          if (!options?.ignore404) yield { event: "error", data: "Run not found" };
          break;
        }
        if (run.status !== "pending" && run.status !== "running") break;
      }
    }

    if (signal?.aborted && options?.cancelOnDisconnect && threadId != null) {
      await this.runs.cancel(threadId, [runId], { action: "interrupt" }, auth);
    }
  }

  async publish(payload: {
    runId: string;
    resumable: boolean;
    event: string;
    data: unknown | Error;
    normalized?: boolean;
  }): Promise<void> {
    const queue = this.streamManager.getQueue(payload.runId, { resumable: payload.resumable });
    queue.push({
      topic: `run:${payload.runId}:stream:${payload.event}`,
      data: payload.data,
      ...(payload.normalized != null ? { normalized: payload.normalized } : {}),
    });
  }
}

class PostgresRuns implements RunsRepo {
  readonly stream: RunsStreamRepo;

  constructor(
    private readonly sql: postgres.Sql,
    readonly threads: PostgresThreads,
    private readonly streamManager: RunStreamManager,
    private readonly checkpointer?: BaseCheckpointSaver,
  ) {
    this.stream = new PostgresRunsStream(this, streamManager);
  }

  async *next(): AsyncGenerator<{ run: Run; attempt: number; signal: AbortSignal }> {
    while (true) {
      const claimed = await this.sql.begin(async (tx) => {
        const q = tx as unknown as postgres.Sql;
        const [candidate] = await q<RunRow[]>`
          SELECT r.*
          FROM run r
          INNER JOIN thread t ON t.thread_id = r.thread_id
          WHERE r.status = 'pending'
            AND r.created_at <= NOW()
            AND NOT EXISTS (
              SELECT 1 FROM run r2
              WHERE r2.thread_id = r.thread_id AND r2.status = 'running'
            )
          ORDER BY r.priority DESC, r.created_at ASC
          FOR UPDATE OF r SKIP LOCKED
          LIMIT 1
        `;
        if (!candidate) return null;
        const [updated] = await q<RunRow[]>`
          UPDATE run
          SET status = 'running', attempts = attempts + 1, updated_at = NOW()
          WHERE run_id = ${candidate.run_id}::uuid
          RETURNING *
        `;
        return updated ?? null;
      });

      if (!claimed) return;
      if (this.streamManager.isLocked(claimed.run_id)) continue;

      const signal = this.streamManager.lock(claimed.run_id);
      try {
        yield {
          run: mapRun(claimed),
          attempt: claimed.attempts,
          signal,
        };
      } finally {
        this.streamManager.unlock(claimed.run_id);
      }
    }
  }

  async put(
    runId: string,
    assistantId: string,
    kwargs: RunKwargs,
    options: Parameters<RunsRepo["put"]>[3],
    auth: AuthContext | undefined,
  ): Promise<Run[]> {
    const [assistantRow] = await this.sql<AssistantRow[]>`
      SELECT * FROM assistant WHERE assistant_id = ${assistantId}::uuid
    `;
    if (!assistantRow) {
      throw new HTTPException(404, {
        message: `No assistant found for "${assistantId}". Make sure the assistant ID is for a valid assistant or a valid graph ID.`,
      });
    }
    const assistant = mapAssistant(assistantRow);

    const ifNotExists: IfNotExists = options?.ifNotExists ?? "reject";
    const multitaskStrategy: MultitaskStrategy = options?.multitaskStrategy ?? "reject";
    const afterSeconds = options?.afterSeconds ?? 0;
    const status: RunStatus = options?.status ?? "pending";
    let threadId = options?.threadId;

    const [filters, mutable] = await handleAuthEvent(auth, "threads:create_run", {
      thread_id: threadId,
      assistant_id: assistantId,
      run_id: runId,
      status,
      metadata: options?.metadata ?? {},
      prevent_insert_if_inflight: options?.preventInsertInInflight,
      multitask_strategy: multitaskStrategy,
      if_not_exists: ifNotExists,
      after_seconds: afterSeconds,
      kwargs,
    });

    const metadata = mutable.metadata ?? {};
    const config = kwargs.config ?? {};

    return await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      let existingThread: Thread | undefined;
      if (threadId != null) {
        const [row] = await q<ThreadRow[]>`
          SELECT thread_id, created_at, updated_at, metadata, status, config, values, interrupts
          FROM thread WHERE thread_id = ${threadId}::uuid FOR UPDATE
        `;
        if (row) existingThread = mapThread(row);
      }

      if (existingThread && !isAuthMatching(existingThread.metadata, filters)) {
        throw new HTTPException(404);
      }

      if (!existingThread && (threadId == null || ifNotExists === "create")) {
        threadId ??= uuid7();
        const threadMeta = {
          graph_id: assistant.graph_id,
          assistant_id: assistantId,
          ...metadata,
        };
        const threadConfig = {
          ...assistant.config,
          ...config,
          configurable: { ...assistant.config?.configurable, ...config?.configurable },
        };
        const [inserted] = await q<ThreadRow[]>`
          INSERT INTO thread (thread_id, status, metadata, config, interrupts)
          VALUES (
            ${threadId}::uuid,
            'busy',
            ${this.sql.json(cleanJson(threadMeta, {}))},
            ${this.sql.json(cleanJson(threadConfig, {}))},
            '{}'::jsonb
          )
          RETURNING thread_id, created_at, updated_at, metadata, status, config, values, interrupts
        `;
        existingThread = mapThread(inserted!);
      } else if (existingThread) {
        if (existingThread.status !== "busy") {
          const nextMeta = {
            ...existingThread.metadata,
            graph_id: assistant.graph_id,
            assistant_id: assistantId,
          };
          const nextConfig = {
            ...assistant.config,
            ...existingThread.config,
            ...config,
            configurable: {
              ...assistant.config?.configurable,
              ...existingThread.config?.configurable,
              ...config?.configurable,
            },
          };
          const [updated] = await q<ThreadRow[]>`
            UPDATE thread
            SET status = 'busy',
                metadata = ${this.sql.json(cleanJson(nextMeta, {}))},
                config = ${this.sql.json(cleanJson(nextConfig, {}))},
                updated_at = NOW()
            WHERE thread_id = ${existingThread.thread_id}::uuid
            RETURNING thread_id, created_at, updated_at, metadata, status, config, values, interrupts
          `;
          existingThread = mapThread(updated!);
        }
      } else {
        return [];
      }

      const inflightRows = await q<RunRow[]>`
        SELECT * FROM run
        WHERE thread_id = ${threadId!}::uuid AND status IN ('pending', 'running')
      `;
      const inflightRuns = inflightRows.map(mapRun);
      if (options?.preventInsertInInflight && inflightRuns.length > 0) {
        return inflightRuns;
      }

      const configurable = {
        ...assistant.config?.configurable,
        ...existingThread.config?.configurable,
        ...config?.configurable,
        run_id: runId,
        thread_id: threadId,
        graph_id: assistant.graph_id,
        assistant_id: assistantId,
        user_id:
          config.configurable?.user_id ??
          existingThread.config?.configurable?.user_id ??
          assistant.config?.configurable?.user_id ??
          options?.userId,
      };
      const mergedMetadata = { ...assistant.metadata, ...existingThread.metadata, ...metadata };
      const mergedContext =
        typeof assistant.context !== "object" && assistant.context != null
          ? (assistant.context ?? kwargs.context)
          : {
              ...(assistant.context as Record<string, unknown> | undefined),
              ...(kwargs.context as Record<string, unknown> | undefined),
            };

      const mergedKwargs: RunKwargs = {
        ...kwargs,
        config: {
          ...assistant.config,
          ...config,
          configurable,
          metadata: mergedMetadata,
        },
        context: mergedContext,
      };
      const createdAt = new Date(Date.now() + afterSeconds * 1000);

      const [insertedRun] = await q<RunRow[]>`
        INSERT INTO run (run_id, thread_id, assistant_id, metadata, status, kwargs, multitask_strategy, created_at, updated_at)
        VALUES (
          ${runId}::uuid,
          ${threadId!}::uuid,
          ${assistantId}::uuid,
          ${this.sql.json(cleanJson(mergedMetadata, {}))},
          ${status},
          ${this.sql.json(cleanJson(mergedKwargs, {}))},
          ${multitaskStrategy},
          ${createdAt},
          NOW()
        )
        RETURNING *
      `;
      return [mapRun(insertedRun!), ...inflightRuns];
    });
  }

  async get(
    runId: string,
    thread_id: string | undefined,
    auth: AuthContext | undefined,
  ): Promise<Run | null> {
    const [filters] = await handleAuthEvent(auth, "threads:read", { thread_id });
    const [row] =
      thread_id != null
        ? await this.sql<RunRow[]>`
            SELECT * FROM run WHERE run_id = ${runId}::uuid AND thread_id = ${thread_id}::uuid
          `
        : await this.sql<RunRow[]>`SELECT * FROM run WHERE run_id = ${runId}::uuid`;
    if (!row) return null;
    if (filters != null) {
      const [thread] = await this.sql<ThreadRow[]>`
        SELECT thread_id, metadata FROM thread WHERE thread_id = ${row.thread_id}::uuid
      `;
      if (!thread || !isAuthMatching(thread.metadata, filters)) return null;
    }
    return mapRun(row);
  }

  async delete(
    run_id: string,
    thread_id: string | undefined,
    auth: AuthContext | undefined,
  ): Promise<string | null> {
    const [filters] = await handleAuthEvent(auth, "threads:delete", { run_id, thread_id });
    await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [row] =
        thread_id != null
          ? await q<RunRow[]>`
              SELECT * FROM run WHERE run_id = ${run_id}::uuid AND thread_id = ${thread_id}::uuid
            `
          : await q<RunRow[]>`SELECT * FROM run WHERE run_id = ${run_id}::uuid`;
      if (!row) throw new HTTPException(404, { message: "Run not found" });
      if (filters != null) {
        const [thread] = await q<ThreadRow[]>`
          SELECT thread_id, metadata FROM thread WHERE thread_id = ${row.thread_id}::uuid
        `;
        if (!thread || !isAuthMatching(thread.metadata, filters)) {
          throw new HTTPException(404, { message: "Run not found" });
        }
      }
      await q`DELETE FROM run WHERE run_id = ${run_id}::uuid`;
      if (thread_id != null && this.checkpointer) {
        // Only remove checkpoints tagged with this run_id if any exist.
        await q`
          DELETE FROM checkpoints
          WHERE thread_id = ${thread_id} AND metadata->>'run_id' = ${run_id}
        `;
      }
    });
    return run_id;
  }

  async wait(
    runId: string,
    threadId: string | undefined,
    auth: AuthContext | undefined,
  ): Promise<unknown> {
    const runStream = this.stream.join(
      runId,
      threadId,
      { ignore404: threadId == null, lastEventId: undefined },
      auth,
    );
    let lastChunk: unknown = null;
    for await (const { event, data } of runStream) {
      if (event === "values") lastChunk = data;
      else if (event === "error") lastChunk = { __error__: serializeErrorObject(data) };
    }
    return lastChunk;
  }

  async join(runId: string, threadId: string, auth: AuthContext | undefined): Promise<unknown> {
    await this.threads.get(threadId, auth);
    const lastChunk = await this.wait(runId, threadId, auth);
    if (lastChunk != null) return lastChunk;
    const thread = await this.threads.get(threadId, auth);
    return thread.values ?? null;
  }

  async cancel(
    threadId: string | undefined,
    runIds: string[],
    options: { action?: "interrupt" | "rollback" },
    auth: AuthContext | undefined,
  ): Promise<void> {
    const action = options.action ?? "interrupt";
    const [filters] = await handleAuthEvent(auth, "threads:update", {
      thread_id: threadId,
      action,
      metadata: { run_ids: runIds, status: "pending" },
    });

    let foundRunsCount = 0;
    const toDelete: string[] = [];

    await this.sql.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      for (const runId of runIds) {
        const [run] =
          threadId != null
            ? await q<RunRow[]>`
                SELECT * FROM run WHERE run_id = ${runId}::uuid AND thread_id = ${threadId}::uuid FOR UPDATE
              `
            : await q<RunRow[]>`SELECT * FROM run WHERE run_id = ${runId}::uuid FOR UPDATE`;
        if (!run) continue;
        if (filters != null) {
          const [thread] = await q<ThreadRow[]>`
            SELECT thread_id, metadata FROM thread WHERE thread_id = ${run.thread_id}::uuid
          `;
          if (!thread || !isAuthMatching(thread.metadata, filters)) continue;
        }
        foundRunsCount += 1;
        const control = this.streamManager.getControl(runId);
        control?.abort(action);

        if (run.status === "pending") {
          if (control || action !== "rollback") {
            await q`
              UPDATE run SET status = 'interrupted', cancel_action = ${action}, updated_at = NOW()
              WHERE run_id = ${runId}::uuid
            `;
            await q`
              UPDATE thread SET status = 'idle', updated_at = NOW()
              WHERE thread_id = ${run.thread_id}::uuid
            `;
            this.streamManager
              .getQueue(runId, { resumable: Boolean(run.kwargs?.resumable) })
              .push({ topic: `run:${runId}:control`, data: "done" });
          } else {
            toDelete.push(runId);
          }
        }
      }
    });

    await Promise.all(toDelete.map((rid) => this.delete(rid, threadId, auth)));
    if (foundRunsCount !== runIds.length) {
      throw new HTTPException(404, { message: "Run not found" });
    }
  }

  async search(
    threadId: string,
    options: Parameters<RunsRepo["search"]>[1],
    auth: AuthContext | undefined,
  ): Promise<Run[]> {
    const [filters] = await handleAuthEvent(auth, "threads:search", {
      thread_id: threadId,
      metadata: options.metadata ?? undefined,
      status: options.status ?? undefined,
    });

    if (filters != null) {
      const [thread] = await this.sql<ThreadRow[]>`
        SELECT thread_id, metadata FROM thread WHERE thread_id = ${threadId}::uuid
      `;
      if (!thread || !isAuthMatching(thread.metadata, filters)) return [];
    }

    const conditions = [`thread_id = $1::uuid`];
    const params: postgres.ParameterOrJSON<never>[] = [threadId as postgres.ParameterOrJSON<never>];
    const addParam = (val: unknown) => {
      params.push(val as postgres.ParameterOrJSON<never>);
      return `$${params.length}`;
    };

    if (options?.status != null) {
      conditions.push(`status = ${addParam(options.status)}`);
    }
    if (options?.metadata != null) {
      conditions.push(`metadata @> ${addParam(this.sql.json(cleanJson(options.metadata)))}`);
    }

    const limit = options?.limit ?? 10;
    const offset = options?.offset ?? 0;
    const rows = await this.sql.unsafe<RunRow[]>(
      `SELECT * FROM run WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT ${addParam(limit)} OFFSET ${addParam(offset)}`,
      params,
    );
    return rows.map(mapRun);
  }

  async setStatus(runId: string, status: RunStatus): Promise<void> {
    const [updated] = await this.sql<RunRow[]>`
      UPDATE run SET status = ${status}, updated_at = NOW()
      WHERE run_id = ${runId}::uuid
      RETURNING *
    `;
    if (!updated) throw new Error(`Run ${runId} not found`);
    if (status !== "pending" && status !== "running") {
      this.streamManager
        .getQueue(runId, { resumable: Boolean(updated.kwargs?.resumable) })
        .push({ topic: `run:${runId}:control`, data: "done" });
    }
  }
}

export type PostgresOps = Ops & {
  recoverStaleRuns(): Promise<void>;
  close(): Promise<void>;
};

export function createPostgresOps(
  sql: postgres.Sql,
  deps?: { checkpointer?: BaseCheckpointSaver; store?: BaseStore },
): PostgresOps {
  const streamManager = new RunStreamManager();
  const assistants = new PostgresAssistants(sql, deps?.checkpointer);
  const threads = new PostgresThreads(sql, deps?.checkpointer, deps?.store);
  const runs = new PostgresRuns(sql, threads, streamManager, deps?.checkpointer);

  return {
    assistants,
    threads,
    runs,
    async recoverStaleRuns() {
      await sql`
        UPDATE run SET status = 'error', updated_at = NOW()
        WHERE status = 'running'
      `;
      await sql`
        UPDATE thread t SET status = 'error', updated_at = NOW()
        WHERE t.status = 'busy'
          AND NOT EXISTS (
            SELECT 1 FROM run r
            WHERE r.thread_id = t.thread_id AND r.status IN ('pending', 'running')
          )
      `;
    },
    async truncate(flags) {
      if (flags.runs) await sql`DELETE FROM run`;
      if (flags.threads) await sql`DELETE FROM thread`;
      if (flags.assistants) {
        const rows = await sql<{ assistant_id: string; graph_id: string; metadata: Metadata }[]>`
          SELECT assistant_id, graph_id, metadata FROM assistant
        `;
        const toDelete = rows
          .filter(
            (a) =>
              !(
                a.metadata?.created_by === "system" &&
                uuid5(a.graph_id, NAMESPACE_GRAPH) === a.assistant_id
              ),
          )
          .map((a) => a.assistant_id);
        if (toDelete.length > 0) {
          await sql`DELETE FROM assistant WHERE assistant_id = ANY(${toDelete}::uuid[])`;
        }
      }
      if (flags.checkpointer) {
        await sql`TRUNCATE checkpoints, checkpoint_blobs, checkpoint_writes`;
      }
      if (flags.store) {
        await sql`TRUNCATE store`;
      }
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}
