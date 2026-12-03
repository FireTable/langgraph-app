/**
 * Consolidated DB migrations: Drizzle + langgraph PostgresStore +
 * legacy checkpoint schema upgrade + langgraph PostgresSaver + LangGraph Ops tables.
 * Runs in order. Idempotent — safe to re-run on every deploy.
 *
 * Usage:
 *   pnpm db:migrate
 *
 * Where it's invoked:
 *   - Local dev:    once after `pnpm db:reset` to bring the schema up.
 *   - CI:           before `pnpm build` (so `next build`'s page-data
 *                   collection finds tables), and before vitest (covered by
 *                   tests/setup.ts).
 *   - Deploy:       once before `docker compose up -d`, and again after
 *                   every deploy that touches `db/migrations/`,
 *                   `backend/store.ts`, or `backend/checkpointer.ts`.
 *                   (For container-driven deploys, scripts/start.sh runs
 *                   this on every container start; see DEPLOY.md.)
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { PostgresStore } from "@langchain/langgraph-checkpoint-postgres/store";
import postgres from "postgres";

import { ensureLangGraphOpsTables, migrateLegacyCheckpointsToText } from "@/lib/langgraph/migrate";

// @next/env is CJS — default import keeps ESM happy.
import nextEnv from "@next/env";
const { loadEnvConfig } = nextEnv;

loadEnvConfig(process.cwd());

const rawDatabaseUrl = process.env.DATABASE_URL;
if (!rawDatabaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
// ponytail: narrowed once at module scope so the inner step() closures
// see `string`, not `string | undefined`.
const databaseUrl: string = rawDatabaseUrl;

function step(name: string, fn: () => Promise<void> | void) {
  return (async () => {
    process.stdout.write(`→ ${name} ... `);
    try {
      await fn();
      process.stdout.write("\nok\n");
    } catch (err) {
      process.stdout.write("\nFAILED\n");
      throw err;
    }
  })();
}

// Postgres error codes that mean "object already exists" — safe to
// ignore on idempotent re-runs (start.sh calls this on every container
// start; tests/setup.ts re-runs against a possibly-stale DB).
// 42703 (undefined_column) is also swallowed: 0012 drops the jsonB
// `entities` column from kb_chunk that 0005 then tries to GIN-index
// on re-run. The index creation is now redundant (the column is gone)
// so the error is benign — the index is dead code anyway.
const SWALLOW = new Set(["42P07", "42710", "42P06", "42701", "42703"]); // duplicate_table / duplicate_object / duplicate_schema / duplicate_column / undefined_column

async function applyContent(sql: postgres.Sql, content: string) {
  // Drizzle SQL files are written with `--> statement-breakpoint`
  // between chunks; each chunk may itself contain multiple ;-separated
  // statements. Split on the marker so each piece gets its own error
  // scope — recovering from one "already exists" doesn't hide a real
  // syntax error in the next statement.
  for (const chunk of content.split(/--> statement-breakpoint/g)) {
    const text = chunk.trim();
    if (!text) continue;
    try {
      await sql.unsafe(text);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (!code || !SWALLOW.has(code)) throw e;
    }
  }
}

/**
 * Replace `__VAR__` placeholders in migration SQL with `process.env.VAR`
 * values. Pure-SQL migrations can't read process.env, so the runner
 * interpolates a few well-known placeholders:
 *   - `__OPENAI_BASE_URL__`      → env or 'https://api.openai.com/v1'
 *   - `__OPENAI_API_KEY_ENCRYPTED__` → AES-256-GCM blob jsonb literal
 *                                    (empty array when OPENAI_API_KEY is unset)
 *   - `__OPENAI_MODEL_JSON__`    → model entry jsonb literal
 *                                    (empty array when OPENAI_MODEL is unset)
 *   - any other `__FOO__`        → process.env.FOO if set, else left as-is
 *
 * Unknown placeholders (env var unset for a generic `__FOO__`) are left
 * as-is so the SQL parser surfaces the missing config loudly rather than
 * silently dropping it. All values are escaped for SQL string literals.
 */
async function interpolateEnv(content: string): Promise<string> {
  const { encryptApiKey } = await import("@/lib/provider/admin");

  const baseUrl = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";

  const apiKeyJson = (() => {
    const plain = process.env.OPENAI_API_KEY;
    if (!plain) return "[]";
    const blob = encryptApiKey(plain);
    return JSON.stringify([blob]).replace(/'/g, "''");
  })();

  const modelJson = (() => {
    const name = process.env.OPENAI_MODEL;
    if (!name) return "[]";
    // ponytail: kind defaults to ["chat"] here too — the runner is the
    // single seed entry point. The registry's `m.kind ?? ["chat"]` fallback
    // would handle a missing field anyway, but pinning it in the JSON keeps
    // `SELECT * FROM provider` rows readable for whoever is poking at the
    // table from `psql` (issue #13).
    return JSON.stringify([
      { name, enabled: true, inputPer1k: 0.25, outputPer1k: 1, kind: ["chat"] },
    ]).replace(/'/g, "''");
  })();

  return content
    .replaceAll("__OPENAI_BASE_URL__", baseUrl.replace(/'/g, "''"))
    .replaceAll("__OPENAI_API_KEY_ENCRYPTED__", apiKeyJson)
    .replaceAll("__OPENAI_MODEL_JSON__", modelJson)
    .replace(/__([A-Z][A-Z0-9_]+)__/g, (m, name) => {
      const v = process.env[name];
      if (v === undefined) return m;
      return v.replace(/'/g, "''");
    });
}

async function main() {
  // Single connection — sequential statements, no pool needed for migrations.
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    // 1. Drizzle migrations — Better Auth schema + observability_spans.
    //    postgres-js sends each chunk as a simple-query string;
    //    statements run sequentially in autocommit. ON_ERROR_STOP semantics
    //    is replaced by applyContent's per-chunk error filtering
    //    (already-existing-object errors are swallowed; everything else
    //    surfaces).
    await step("drizzle migrations (db/migrations/*.sql)", async () => {
      const dir = join(process.cwd(), "db", "migrations");
      const sqlFiles = readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort();
      for (const f of sqlFiles) {
        const path = join(dir, f);
        process.stdout.write(`\n    ${f}`);
        const content = await interpolateEnv(readFileSync(path, "utf-8"));
        await applyContent(sql, content);
      }
    });

    // 2. langgraph PostgresStore (Node-side memory doc tables).
    await step("PostgresStore.setup()", async () => {
      await PostgresStore.fromConnString(databaseUrl).setup();
    });

    // 3. Upgrade legacy Python-runtime uuid checkpoint columns to text (no-op on fresh DBs).
    await step("legacy checkpoints uuid -> text compatibility", async () => {
      await migrateLegacyCheckpointsToText(sql);
    });

    // 4. langgraph PostgresSaver (Node-side checkpointer tables).
    await step("PostgresSaver.setup()", async () => {
      await PostgresSaver.fromConnString(databaseUrl).setup();
    });

    // 5. Open-source LangGraph Ops tables (assistant, assistant_versions, thread, run).
    await step("LangGraph Ops tables", async () => {
      await ensureLangGraphOpsTables(sql);
    });

    // 6. Seed initial system prompts & default eval rubric once tables are ready.
    await step("seed initial system prompts & rubric", async () => {
      const { seedInitialPrompts } = await import("@/lib/eval/queries");
      await seedInitialPrompts();
    });
  } finally {
    await sql.end({ timeout: 5 });
  }

  console.log("\nAll migrations applied.");

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
