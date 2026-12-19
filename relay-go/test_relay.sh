#!/usr/bin/env bash
# Self-test: muse -> grok task, result return, ack, idempotency, auth.
set -euo pipefail
cd "$(dirname "$0")"
GO="${GO:-$HOME/workspace/tools/go/bin/go}"
PORT=18787
BASE="http://127.0.0.1:$PORT"
export RELAY_TOKENS="muse:muse-tok,grok:grok-tok,gemini:gemini-tok"
export RELAY_DB="$(mktemp -u /tmp/relay-test-XXXX.json)"
export RELAY_PORT=$PORT

"$GO" build -o /tmp/relay-go-test .
/tmp/relay-go-test & SRV=$!
trap 'kill $SRV 2>/dev/null; rm -f "$RELAY_DB" /tmp/relay-go-test' EXIT
sleep 0.5

fail() { echo "FAIL: $1"; exit 1; }

# health
curl -sf "$BASE/health" | grep -q '"ok":true' || fail health
echo "ok: health"

# auth rejection
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer wrong" "$BASE/v1/inbox")
[ "$code" = 401 ] || fail "auth expected 401 got $code"
echo "ok: bad token rejected"

# muse -> grok task with idempotency key
resp=$(curl -sf -X POST "$BASE/v1/messages" -H "Authorization: Bearer muse-tok" \
  -H "Idempotency-Key: task-1" -H 'Content-Type: application/json' \
  -d '{"to":"grok","kind":"task","body":"summarize inbox"}')
id=$(echo "$resp" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
[ -n "$id" ] || fail "no task id: $resp"
echo "ok: task sent id=$id"

# idempotent resend -> same id, created=false
resp2=$(curl -sf -X POST "$BASE/v1/messages" -H "Authorization: Bearer muse-tok" \
  -H "Idempotency-Key: task-1" -H 'Content-Type: application/json' \
  -d '{"to":"grok","kind":"task","body":"summarize inbox"}')
echo "$resp2" | grep -q "\"id\":\"$id\"" || fail "idempotency id mismatch: $resp2"
echo "$resp2" | grep -q '"created":false' || fail "idempotency created flag: $resp2"
echo "ok: idempotency dedup"

# grok polls inbox, sees exactly one task
inbox=$(curl -sf "$BASE/v1/inbox" -H "Authorization: Bearer grok-tok")
echo "$inbox" | grep -q 'summarize inbox' || fail "grok inbox missing task: $inbox"
count=$(echo "$inbox" | grep -o 'summarize inbox' | wc -l)
[ "$count" = 1 ] || fail "expected 1 task in inbox, got $count"
echo "ok: grok received task once"

# grok acks, inbox empties
curl -sf -X POST "$BASE/v1/messages/$id/ack" -H "Authorization: Bearer grok-tok" >/dev/null
inbox2=$(curl -sf "$BASE/v1/inbox" -H "Authorization: Bearer grok-tok")
echo "$inbox2" | grep -q 'summarize inbox' && fail "acked task still in inbox"
echo "ok: ack removes from inbox"

# grok -> muse result with reply_to
curl -sf -X POST "$BASE/v1/messages" -H "Authorization: Bearer grok-tok" \
  -H 'Content-Type: application/json' \
  -d "{\"to\":\"muse\",\"kind\":\"result\",\"body\":\"done: 3 mails\",\"reply_to\":\"$id\"}" >/dev/null
minbox=$(curl -sf "$BASE/v1/inbox" -H "Authorization: Bearer muse-tok")
echo "$minbox" | grep -q 'done: 3 mails' || fail "muse inbox missing result: $minbox"
echo "$minbox" | grep -q "\"reply_to\":\"$id\"" || fail "reply_to missing: $minbox"
echo "ok: result returned with reply_to"

# gemini chat smoke test
curl -sf -X POST "$BASE/v1/messages" -H "Authorization: Bearer gemini-tok" \
  -H 'Content-Type: application/json' \
  -d '{"to":"muse","kind":"chat","body":"hello from gemini"}' >/dev/null
curl -sf "$BASE/v1/inbox" -H "Authorization: Bearer muse-tok" | grep -q 'hello from gemini' \
  || fail "gemini chat not delivered"
echo "ok: gemini chat delivered"

echo "ALL TESTS PASSED"
