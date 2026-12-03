#!/usr/bin/env bash
# writers.sh [repo-dir]: every place in packages/coding-agent/src and packages/agent/src that writes a session's
# requested model or a live agent's model (the serving route), and every direct provider-request call, with
# file:line, for the c-member-tests list. Read-only.
set -euo pipefail
cd "${1:-/legion/scratch/tmp/r6/m}"
src=(packages/coding-agent/src packages/agent/src)
echo "## requested-model writes"
git grep -n -E '#requestedModel = |advisor\.requested = |\.requested = \{' -- "${src[@]}" || true
echo "## live agent model writes (serving route)"
git grep -n -E '\.setModel\(|#state\.model = |\.refitModel\(|state\.model = ' -- "${src[@]}" |
	grep -v -E 'session\.setModel|this\.#models\.setModel|runtime\.setModel|models\.setModel|^\S+:\s*(//|\*)' || true
echo "## route hooks installed"
git grep -n -E 'setRouteHook\(' -- "${src[@]}" || true
echo "## direct provider requests (pi-ai stream/complete callers)"
git grep -n -E '\b(streamSimple|completeSimple|stream|complete)\(' -- "${src[@]}" |
	grep -v -E '^\S+:\s*(//|\*)|function (streamSimple|completeSimple|stream|complete)\(|\.(stream|complete)\(' || true
