#!/bin/sh
# cspell:ignore LANGSERVE
# Single image, role-dispatched entrypoint.
#
# ROLE controls what runs in this container:
#   all       — Next.js (:3000) + OSS LangGraph Node server (:2024)
#   frontend  — Next.js only on :3000
#   backend   — OSS LangGraph Node server only on :2024

set -eu

# Keep the production graph registry in sync with langgraph.json.
LANGSERVE_GRAPHS="$(node -e '
  const fs = require("node:fs");
  const { graphs } = JSON.parse(fs.readFileSync("langgraph.json", "utf8"));
  process.stdout.write(JSON.stringify(graphs));
')"
export LANGSERVE_GRAPHS

ROLE="${ROLE:-all}"

# Apply DB migrations at startup (idempotent).
# Skipped when DATABASE_URL is unset so dev/in-memory runs aren't blocked.
if [ -n "${DATABASE_URL:-}" ]; then
  echo "[start.sh] applying DB migrations..."
  pnpm db:migrate
fi

run_frontend() {
  echo "[start.sh] ROLE=frontend → next start (port 3000)"
  exec pnpm start
}

run_backend() {
  echo "[start.sh] ROLE=backend → @langchain/langgraph-api Node server (port ${PORT:-2024})"
  exec pnpm exec tsx backend/server.ts
}

trap 'kill ${NEXT_PID:-} ${BACKEND_PID:-} 2>/dev/null || true' TERM INT

run_all() {
  echo "[start.sh] ROLE=all → next start + @langchain/langgraph-api Node server"

  pnpm exec tsx backend/server.ts &
  BACKEND_PID=$!

  # Next.js reads $PORT too; clear it so pnpm start binds 3000, not 2024.
  unset PORT
  pnpm start &
  NEXT_PID=$!

  # POSIX `wait` blocks until any child exits; no `-n` (bash-only).
  wait
  EXIT=$?
  kill $NEXT_PID $BACKEND_PID 2>/dev/null || true
  exit $EXIT
}

case "$ROLE" in
  all)      run_all ;;
  frontend) run_frontend ;;
  backend)  run_backend ;;
  *)
    echo "[start.sh] unknown ROLE=$ROLE (want all|frontend|backend)" >&2
    exit 1
    ;;
esac
