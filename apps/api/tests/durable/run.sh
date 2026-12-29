#!/usr/bin/env bash
# Payment durability tests: a throwaway Postgres and a local chain, nothing real.
#   pnpm --filter @sweep/api test:durable
#   ONLY="two tabs" pnpm --filter @sweep/api test:durable   (names containing it)
# Needs docker and anvil (Foundry).
set -euo pipefail
cd "$(dirname "$0")/../.."
NAME="sweep-durable-$$"; PG=55432; CHAIN=18545
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; kill ${ANVIL_PID:-} ${FORK_PID:-} 2>/dev/null || true; }
trap cleanup EXIT
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=t -p 127.0.0.1:$PG:5432 postgres:16-alpine >/dev/null
ANVIL="$(command -v anvil || echo "$HOME/.foundry/bin/anvil")"
"$ANVIL" --chain-id 84532 --block-base-fee-per-gas 5000000 --port $CHAIN --hardfork prague --silent & ANVIL_PID=$!
"$ANVIL" --fork-url "${FORK_URL:-https://sepolia.base.org}" --port $((CHAIN + 1)) --hardfork prague --silent & FORK_PID=$!

# Every variable .env defines, blanked: a developer's file holds real keys, a
# real mail provider and a real database, and libraries load it by themselves.
# Parsed by dotenv itself, so nothing it would read can slip past.
while IFS= read -r k; do [ -n "$k" ] && export "$k="; done < <(node -e '
  const fs = require("fs"), { parse } = require("dotenv");
  for (const f of [".env", ".env.local", "../web/.env", "../web/.env.local", "../web/prisma/.env", "../../.env"])
    if (fs.existsSync(f)) for (const k of Object.keys(parse(fs.readFileSync(f)))) if (/^[A-Za-z_]\w*$/.test(k)) console.log(k);')
export DATABASE_URL="postgresql://postgres:t@127.0.0.1:$PG/postgres?connection_limit=10"
export DIRECT_URL="$DATABASE_URL" ANVIL_URL="http://127.0.0.1:$CHAIN" ANVIL_FORK_URL="http://127.0.0.1:$((CHAIN + 1))"
for _ in $(seq 60); do docker exec "$NAME" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 0.5; done
node_modules/.bin/prisma db push --schema=../web/prisma/schema.prisma --skip-generate >/dev/null
node_modules/.bin/prisma db execute --schema=../web/prisma/schema.prisma --file=../web/prisma/constraints.sql >/dev/null
# The smart-contract delegate needs the real EntryPoint, so it runs on a fork.
status=0; MSCA=
[ -n "${ONLY:-}" ] || { node_modules/.bin/tsx tests/durable/msca.test.ts & MSCA=$!; }
node_modules/.bin/tsx tests/durable/durable.test.ts || status=1
[ -n "${ONLY:-}" ] || bash tests/durable/split.sh || status=1
[ -z "$MSCA" ] || wait $MSCA || status=1
exit $status
