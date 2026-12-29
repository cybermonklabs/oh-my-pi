#!/usr/bin/env bash
# run.sh <green|red|published> <file|pg-none|pg-all|pg-rec>: restore.ts over ROUNDS rounds; log in $RUNS.
set -uo pipefail
tree=$1 mode=$2
mkdir -p "$RUNS"
bun_exe=$(command -v bun)
if [ "$tree" = published ]; then
	cmd=$(printf '["%s"]' "$OMP_PUBLISHED")
else
	cmd=$(printf '["%s","%s"]' "$bun_exe" "$GITHUB_WORKSPACE/tree/packages/coding-agent/src/cli.ts")
fi
mkdir -p "$RUNNER_TEMP/transpiler-cache"
cd "$RUNNER_TEMP"
OMP_CMD="$cmd" ROUNDS="${ROUNDS:-4}" N="${N:-3}" BUN_RUNTIME_TRANSPILER_CACHE_PATH="$RUNNER_TEMP/transpiler-cache" \
	timeout 3000 "$bun_exe" "$GITHUB_WORKSPACE/tool/.github/slt/restore/restore.ts" "$tree" "$mode" 2>&1 | tee "$RUNS/restore-$tree-$mode.log"
grep -E 'ROUND|SUMMARY' "$RUNS/restore-$tree-$mode.log" | sed 's/^/  /' >> "$GITHUB_STEP_SUMMARY" || true
