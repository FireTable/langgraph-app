import { readFileSync } from "node:fs";
import { join } from "node:path";

import { startServer, StartServerSchema } from "@langchain/langgraph-api/server";
import nextEnv from "@next/env";
import postgres from "postgres";

import { checkpointer } from "@/backend/checkpointer";
import { createPostgresOps } from "@/backend/ops-postgres";
import { store } from "@/backend/store";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

type LangGraphJson = {
  graphs: Record<string, string | { path: string; description?: string }>;
};

async function main() {
  const cwd = process.cwd();
  const config = JSON.parse(readFileSync(join(cwd, "langgraph.json"), "utf-8")) as LangGraphJson;

  const port = Number.parseInt(process.env.PORT ?? "2024", 10);
  const host = process.env.LANGGRAPH_SERVER_HOST ?? "0.0.0.0";
  const nWorkers = Number.parseInt(process.env.LANGGRAPH_N_WORKERS ?? "10", 10);

  const options = StartServerSchema.parse({
    port,
    host,
    nWorkers,
    cwd,
    graphs: config.graphs,
  });

  const databaseUrl = process.env.DATABASE_URL;
  const ops = databaseUrl
    ? createPostgresOps(postgres(databaseUrl, { max: 20, onnotice: () => {} }), {
        checkpointer,
        store,
      })
    : undefined;

  if (ops) {
    await ops.recoverStaleRuns();
  }

  const server = await startServer(options, ops ? { ops, checkpointer, store } : undefined);
  console.log(`LangGraph open-source server listening at ${server.host}`);

  const shutdown = async () => {
    await server.cleanup();
    await ops?.close();
    await checkpointer?.end();
    await store?.stop();
    process.exit(0);
  };

  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error("Failed to start LangGraph server:", err);
  process.exit(1);
});
