#!/usr/bin/env bash
# Every browser run, one after another, each against its own fresh servers on this machine with the dev fake Stripe.
#
#   CHROME_PATH=<chromium or headless shell> bash scripts/e2e-all.sh [loopback agents company matching builders ux]
#
# Prints one line per run and leaves its log and pictures in $E2E_OUT (default: a new temporary folder).
set -uo pipefail
cd "$(dirname "$0")/.."

OUT=${E2E_OUT:-$(mktemp -d)}
export E2E_TRIAGE=$(openssl rand -hex 24) E2E_BOOTSTRAP=$(openssl rand -hex 24) A_TRIAGE=$(openssl rand -hex 24)
pids=()
stop() { [ ${#pids[@]} -gt 0 ] && kill "${pids[@]}" 2>/dev/null; wait 2>/dev/null; pids=(); }
trap stop EXIT

# serve <port> <triage token>: an empty Upfund, its fake Stripe on the next port
serve() {
  UPFUND_DB_PATH="$shots/$1.sqlite" PORT=$1 FAKE_STRIPE_PORT=$(($1 + 1)) PUBLIC_URL=http://localhost:$1 RATE_LIMIT_MAX=5000 \
    RELAY_RANGES_URL=off UPFUND_TRIAGE_TOKEN=$2 UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP \
    node --experimental-sqlite --no-warnings --import tsx src/server.ts > "$shots/server-$1.log" 2>&1 &
  pids+=($!)
  for _ in $(seq 60); do curl -fs "http://localhost:$1/api/health" > /dev/null && return; sleep 0.5; done
  echo "the server on port $1 did not start"; return 1
}

run() {
  case $1 in
    agents)
      serve 4073 "$E2E_TRIAGE" && serve 4075 "$A_TRIAGE" &&
        node scripts/e2e-agents.mjs http://localhost:4075 http://localhost:4073 "$shots" ;;
    ux)
      export UPFUND_SECRET=$(openssl rand -hex 32) FAKE_GITHUB=http://127.0.0.1:4419 UX_DB="$shots/4417.sqlite"
      export UPFUND_GITHUB_API=$FAKE_GITHUB UPFUND_GITHUB_WEB=$FAKE_GITHUB
      node --import tsx scripts/fake-github.ts 4419 > "$shots/github.log" 2>&1 &
      pids+=($!)
      serve 4417 "$E2E_TRIAGE" && node --experimental-sqlite scripts/ux-walkthrough.mjs http://localhost:4417 "$shots" ;;
    builders)
      export UPFUND_SECRET=$(openssl rand -hex 32) FAKE_GITHUB=http://127.0.0.1:4419
      export UPFUND_GITHUB_API=$FAKE_GITHUB UPFUND_GITHUB_WEB=$FAKE_GITHUB
      node --import tsx scripts/fake-github.ts 4419 > "$shots/github.log" 2>&1 &
      pids+=($!)
      serve 4417 "$E2E_TRIAGE" && node scripts/e2e-builders.mjs http://localhost:4417 "$shots" ;;
    *)
      serve 4417 "$E2E_TRIAGE" && node "scripts/e2e-$1.mjs" http://localhost:4417 http://127.0.0.1:4418 "$shots" ;;
  esac
}

failed=0
for name in ${@:-loopback agents company matching builders ux}; do
  shots="$OUT/$name"; mkdir -p "$shots"
  if run "$name" > "$shots/run.log" 2>&1; then echo "ok    $name"
  else failed=1; echo "FAIL  $name"; tail -40 "$shots/run.log"; fi
  stop
done
echo "logs and pictures: $OUT"
exit $failed
