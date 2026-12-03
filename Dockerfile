# Single image. Base = `node:22-bookworm-slim` — pure open-source MIT
# Node.js 22 runtime running Next.js (:3000) and the MIT-licensed
# `@langchain/langgraph-api` server (`backend/server.ts`, :2024) backed
# by PostgresSaver, PostgresStore, and PostgresOps. Zero proprietary
# LangGraph runtime or LangSmith license key required.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /deps/langgraph-app

# Deps first (cached layer when the lockfile doesn't change).
# BuildKit cache-mount the pnpm store so packages survive across
# builds — only changed deps are re-fetched when the lockfile
# changes. Combined with CD.yml's `cache-to: type=gha,mode=max`,
# the store persists across CI runs.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches/*.patch ./patches/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,id=pnpm \
    corepack enable && pnpm install --frozen-lockfile

# App source.
COPY . .

# Build Next.js. `next build` statically evaluates App Router routes;
# CD.yml exposes a build-time Postgres via `--build-arg DATABASE_URL=...`.
ENV NEXT_TELEMETRY_DISABLED=1
ARG DATABASE_URL=postgresql://postgres:postgres@localhost:5432/langgraph_app
ENV DATABASE_URL=${DATABASE_URL}
ENV BETTER_AUTH_SECRET=build_secret_aabbccddeeff00112233445566778899
ENV BETTER_AUTH_URL=http://localhost:3000
ENV LANGGRAPH_ASSISTANT_ID=agent
# All client-visible values (LANGGRAPH_ASSISTANT_ID, LANGGRAPH_PUBLIC_URL,
# WALLET_CONNECT_PROJECT_ID, R2_ALLOWED_CONTENT_TYPES, ATTACHMENTS_ENABLED,
# LOGTO_ENABLED) are server-only env surfaced at request time via
# `window.__CONFIG__` in app/layout.tsx (CLAUDE.md rule #12).
RUN pnpm build

ENV PORT=2024
ENV LANGGRAPH_SERVER_HOST=0.0.0.0

COPY scripts/start.sh /usr/local/bin/start.sh
RUN chmod +x /usr/local/bin/start.sh

EXPOSE 3000 2024

HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=10 \
  CMD node -e 'const r=process.env.ROLE||"all";const urls=[];if(r==="all"||r==="frontend")urls.push("http://127.0.0.1:3000/api/auth/get-session");if(r==="all"||r==="backend")urls.push("http://127.0.0.1:2024/ok");Promise.all(urls.map(u=>fetch(u))).then(res=>process.exit(res.every(x=>x.ok)?0:1)).catch(()=>process.exit(1))'

ENTRYPOINT ["/usr/local/bin/start.sh"]
