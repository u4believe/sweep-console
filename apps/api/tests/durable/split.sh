#!/usr/bin/env bash
# Three services: the API, settlement with the signing keys, and events with
# neither keys nor a renewal schedule.
# Started by run.sh, with its database and blanked environment. Needs a build.
set -uo pipefail
cd "$(dirname "$0")/../.."
[ -f dist/billing/runner.js ] || { echo "FAIL  run: pnpm --filter @sweep/api build"; exit 1; }
T=$(mktemp -d); A=; W=; E=; trap 'kill $A $W 2>/dev/null; [ -z "$E" ] || kill -- -$E 2>/dev/null; rm -rf "$T"' EXIT
K=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
export JWT_SECRET=x PLATFORM_API_SIGNING_SECRET=x APP_URL=http://localhost:3000 DIRECT_SETTLEMENT_ENABLED=true
export PLATFORM_TREASURY_ADDRESS=0x2222222222222222222222222222222222222222 SUPPORTED_SOURCE_CHAINS=base DELEGATION_RPC_84532=$ANVIL_URL ARC_TESTNET_RPC_URL=$ANVIL_URL
unset NODE_ENV
export QUERY_URL="$DATABASE_URL"
sql() { node -e 'const {PrismaClient}=require("@prisma/client");const p=new PrismaClient();p.$queryRawUnsafe(process.argv[1]).then(r=>{console.log(r.map(x=>Object.values(x).join("|")).join("\n"));process.exit(0)}).catch(e=>{console.error(e.message);process.exit(1)})' "$1"; }
fail=0; ok() { if [ "$2" = "$3" ]; then echo "PASS  $1"; else echo "FAIL  $1: expected [$3], got [$2]"; fail=1; fi; }

sql "delete from jobs" >/dev/null
PLATFORM_PRIVATE_KEY=$K JOB_QUEUES=settlement node dist/billing/runner.js > "$T/w" 2>&1 & W=$!
for _ in $(seq 40); do grep -q "SIGNER_ADDRESSES=" "$T/w" && break; sleep 0.25; done
ADDR=$(grep -oE 'SIGNER_ADDRESSES=\S+' "$T/w" | cut -d= -f2-)
SIGNER_ADDRESSES="$ADDR" JOB_QUEUES=none PORT=18099 node dist/index.js > "$T/a" 2>&1 & A=$!
# As Railway starts it, so the start command is tested too.
START=$(node -p 'JSON.parse(require("fs").readFileSync("../../railway.json")).deploy.startCommand')
(cd ../.. && SERVICE=events BILLING_WORKER= exec setsid sh -c "$START") > "$T/e" 2>&1 & E=$!
for _ in $(seq 40); do grep -q "working events" "$T/e" && break; sleep 0.25; done
for _ in $(seq 60); do curl -sf localhost:18099/health >/dev/null && break; sleep 0.25; done

ok "split: the API holds no keys" "$(grep -c 'holds no signing keys' "$T/a")" 1
sql "insert into mandates(id,\"mandateId\",\"merchantId\",\"externalRef\",\"maxAmount\",\"periodDuration\",interval,chains,\"expiresAt\",\"sessionToken\",\"linkExpiresAt\",\"isTestMode\",\"updatedAt\") select 'split','mdt_split',id,'u',5000000,2592000,'monthly','{base}',now()+interval '9 day','splittok',now()+interval '1 day',true,now() from merchants limit 1" >/dev/null
BODY=$(curl -s localhost:18099/authorize/mdt_split)
ok "split: a keyless API still names the right delegate" "$(echo "$BODY" | grep -oiE '"delegate":"0x[0-9a-f]{40}"' | head -1 | tr A-F a-f)" '"delegate":"0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"'
sql "insert into jobs(id,queue,kind,payload,network,\"dedupeKey\",\"updatedAt\") values('s1','settlement','charge.execute','{\"chargeDbId\":\"none\"}','testnet','s1',now()),('s2','events','email.charge_receipt','{\"chargeDbId\":\"none\"}','testnet','s2',now())" >/dev/null
for _ in $(seq 24); do [ "$(sql "select count(*) from jobs where status='done'")" = 2 ] && break; sleep 0.25; done
ok "split: both queues are worked" "$(sql "select id,status from jobs order by id" | tr '\n' ' ')" "s1|done s2|done "
ok "split: payments by settlement, not the API" "$(grep -c 'none vanished' "$T/w")/$(grep -c 'none vanished' "$T/a")" "1/0"
ok "split: events works only events, with no renewal schedule" "$(grep -c 'working events on' "$T/e")/$(grep -c 'Cron jobs registered' "$T/e")/$(grep -c 'Cron jobs registered' "$T/w")" "1/0/1"
ok "split: the API works nothing" "$(grep -c 'works no queues' "$T/a")" 1
# A second copy of the API, with the limits shared as they are on Live.
kill $A; wait $A 2>/dev/null
for n in 1 2; do
  RATE_LIMIT_SHARED=true SIGNER_ADDRESSES="$ADDR" JOB_QUEUES=none PORT=1810$n node dist/index.js > "$T/a$n" 2>&1 & eval "A$n=$!"
done
A="$A1 $A2"
for n in 1 2; do for _ in $(seq 60); do curl -sf localhost:1810$n/health >/dev/null && break; sleep 0.25; done; done
login() { curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d '{"email":"no@example.test","password":"wrong-password"}' localhost:1810$1/auth/login; }
for i in $(seq 10); do login 1 >/dev/null; login 2 >/dev/null; done
ok "copies: 20 failed sign-ins across both use up the limit on each" "$(login 1)/$(login 2)" "429/429"
# Half a request, then SIGTERM, then the other half.
SENT=$(node -e 'const r=require("http").request({port:18101,path:"/client-errors",method:"POST",headers:{"content-type":"text/plain","content-length":10}},x=>{console.log(x.statusCode);process.exit(0)});r.on("error",e=>{console.log(e.code);process.exit(0)});r.write("hello");setTimeout(()=>process.kill(+process.argv[1],"SIGTERM"),400);setTimeout(()=>r.end("world"),1500)' "$A1")
ok "copies: a stopping copy finishes what it was answering, the other carries on" "$SENT/$(curl -s -o /dev/null -w '%{http_code}' localhost:18102/health)" "204/200"
for _ in $(seq 20); do kill -0 "$A1" 2>/dev/null || break; sleep 0.25; done
ok "copies: and then it stops" "$(kill -0 "$A1" 2>/dev/null && echo running || echo stopped)" stopped
# Three services building at once, with a table to create.
sql "drop table rate_limits" >/dev/null
P=; for n in 1 2 3; do PATH="$PWD/node_modules/.bin:$PATH" sh scripts/db-push.sh > "$T/p$n" 2>&1 & P="$P $!"; done
R=; for p in $P; do wait "$p"; R="$R$?"; done
ok "deploys: three at once take turns and all succeed" "$R/$(cat "$T"/p? | grep -c 'push failed')/$(cat "$T"/p? | grep -c 'constraints applied')" "000/0/3"
ok "deploys: they did wait for each other" "$([ "$(cat "$T"/p? | grep -c 'waiting for it')" -ge 1 ] && echo yes)" yes
[ $fail = 0 ] || { echo "--- worker"; tail -5 "$T/w"; echo "--- events"; tail -8 "$T/e"; echo "--- api"; tail -8 "$T/a"; tail -5 "$T"/a[12]; tail -6 "$T"/p?; echo "$BODY" | cut -c1-300; }
exit $fail
