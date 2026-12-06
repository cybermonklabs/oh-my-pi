#!/usr/bin/env bash
# INFRA-3907 trace probe of can1357/oh-my-pi#21932 (never for the pull request): run
# packages/ai/test/auth-storage-claude-reset.test.ts 5 times the way scripts/ci-test-ts.ts runs
# `bun test` for packages/ai: from packages/ai, with GITHUB_ACTIONS cleared, PI_TEST_RUNTIME=1, the two
# BUN_JSC knobs, --parallel=2 (its budget on a 4-core runner with OMP_TEST_CONCURRENCY=4) and
# --timeout=120000 (OMP_TEST_TIMEOUT=120). One "TRACE21932-CI ..." line per run, then the count.
set -u
cd "$(dirname "$0")/../../packages/ai"
out=$(mktemp)
failed=0
for round in 1 2 3 4 5; do
	env GITHUB_ACTIONS= PI_TEST_RUNTIME=1 BUN_JSC_useConcurrentGC=0 BUN_JSC_numberOfGCMarkers=1 \
		bun test --parallel=2 --timeout=120000 ./test/auth-storage-claude-reset.test.ts >"$out" 2>&1
	rc=$?
	cat "$out"
	pass=$(sed -nE 's/^[[:space:]]*([0-9]+) pass[[:space:]]*$/\1/p' "$out" | tail -n 1)
	fail=$(sed -nE 's/^[[:space:]]*([0-9]+) fail[[:space:]]*$/\1/p' "$out" | tail -n 1)
	ran=$(grep -E '^Ran [0-9]+ tests? across' "$out" | tail -n 1)
	failing=$(grep -E '^\(fail\) ' "$out" | sed -E 's/^\(fail\) //; s/ \[[0-9.]+m?s\]$//' | paste -sd ';' -)
	echo "TRACE21932-CI round=$round rc=$rc pass=${pass:-?} fail=${fail:-?} ${ran:-no-summary} failing=[${failing}]"
	if [ "$rc" != 0 ] || [ "${fail:-1}" != 0 ]; then failed=$((failed + 1)); fi
done
rm -f -- "$out"
echo "TRACE21932-CI $failed of 5 runs failed"
[ "$failed" = 0 ]
