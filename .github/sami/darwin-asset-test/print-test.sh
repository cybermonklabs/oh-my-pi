#!/usr/bin/env bash
# Print-mode test of an omp binary against a local stub chat server.
# Usage: print-test.sh <omp binary> <stub_openai.py>
# It passes when `omp -p` exits 0, prints the stub's reply as a line of its
# own, and the stub logged a chat request for the configured model that
# carries the prompt. It needs no login: the only model server is the stub.
set -euo pipefail
bin=$1 stub=$2
rt="$(mktemp -d)"
mkdir -p "$rt/home/.omp/agent" "$rt/data" "$rt/work"
python3 "$stub" "$rt/port" "$rt/requests.jsonl" &
stub_pid=$!
trap 'kill "$stub_pid" 2>/dev/null || true' EXIT
for _ in $(seq 50); do [ -s "$rt/port" ] && break; sleep 0.1; done
port="$(cat "$rt/port")"
cat >"$rt/home/.omp/agent/models.yml" <<YML
providers:
  stub:
    baseUrl: http://127.0.0.1:${port}/v1
    auth: none
    api: openai-completions
    models:
      - id: stub-model
        name: Stub model
        reasoning: false
        input: [text]
        contextWindow: 32000
        maxTokens: 1024
YML
set +e
(cd "$rt/work" && HOME="$rt/home" XDG_DATA_HOME="$rt/data" XDG_CONFIG_HOME="$rt/home/.config" XDG_CACHE_HOME="$rt/home/.cache" \
  "$bin" -p --model stub/stub-model --no-session --no-title "Reply with one word: ready" \
  >"$rt/out.txt" 2>"$rt/err.txt")
rc=$?
set -e
echo "print rc=$rc"
echo "--- stdout"; cat "$rt/out.txt"
echo "--- stderr (last 20 lines)"; tail -n 20 "$rt/err.txt"
echo "--- stub requests"; cat "$rt/requests.jsonl" 2>/dev/null || echo "(none)"
fail() { echo "PRINT-TEST FAIL: $1"; exit 1; }
[ "$rc" = 0 ] || fail "omp -p exited $rc"
grep -qxF 'STUB-REPLY-7f3c' "$rt/out.txt" || fail "stdout does not hold the stub's reply as its own line"
grep -F '"path": "/v1/chat/completions"' "$rt/requests.jsonl" | grep -F '"model": "stub-model"' | grep -qF 'Reply with one word: ready' ||
  fail "the stub logged no chat request for stub-model that carries the prompt"
echo "PRINT-TEST OK"
