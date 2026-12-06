#!/usr/bin/env bash
# INFRA-3907 trace probe of can1357/oh-my-pi#21932 (never for the pull request).
#
#   run.sh bisect   from packages/coding-agent, as natives-run.sh runs a file: 5 interleaved rounds of
#                   packages/ai/test/auth-storage-claude-reset.test.ts under each variant of b0ff3758's
#                   packages/ai/src hunks below; the same-millisecond red file under head and prev.
#   run.sh ci       from packages/ai with the argv and env scripts/ci-test-ts.ts gives `bun test` there
#                   (PI_TEST_RUNTIME=1, the two BUN_JSC knobs, --parallel=2 on a 4-core runner,
#                   --timeout=120000): 5 interleaved rounds of both files under head and prev.
#
# A variant copies files over packages/ai/src (b0ff3758's own copies are restored after each run):
#   head            b0ff3758 as committed
#   prev            all four files as at 57928241 (error/error-text.ts, error/flags.ts, judgment/chat.ts,
#                   oneshot-retry.ts): the packages/ai/src of 57928241
#   r-errtext       only error/error-text.ts reverted
#   r-flags         only error/flags.ts reverted
#   r-chat-oneshot  only judgment/chat.ts and oneshot-retry.ts reverted
#   k-errtext       every file reverted except error/error-text.ts
#   k-flags         every file reverted except error/flags.ts
#   r-F1..r-F4      one hunk group of error/flags.ts reverted: F1 the token-overflow cause walk (:153),
#                   F2 statusInternal (:622), F3 the ProviderHttpError branch's linkText (:890-914),
#                   F4 classify's linkMessage (:929)
# Each run prints one "TRACE21932-RUN ..." line; the summary prints failed runs per variant and file.
set -u
mode=${1:?usage: run.sh bisect|ci}
root=$(cd "$(dirname "$0")/../.." && pwd)
V=$root/scripts/trace21932/variants
src=$root/packages/ai/src
files=(error/error-text.ts error/flags.ts judgment/chat.ts oneshot-retry.ts)
main_file=auth-storage-claude-reset.test.ts
red_file=auth-storage-claude-reset-same-ms.test.ts
keep=$(mktemp -d)
for f in "${files[@]}"; do mkdir -p "$keep/$(dirname "$f")" && cp "$src/$f" "$keep/$f"; done
restore() { for f in "${files[@]}"; do cp "$keep/$f" "$src/$f"; done; }
prev() { for f in "$@"; do cp "$V/prev_${f//\//_}.txt" "$src/$f"; done; }
apply() {
	restore
	case $1 in
	head) ;;
	prev) prev "${files[@]}" ;;
	r-errtext) prev error/error-text.ts ;;
	r-flags) prev error/flags.ts ;;
	r-chat-oneshot) prev judgment/chat.ts oneshot-retry.ts ;;
	k-errtext) prev error/flags.ts judgment/chat.ts oneshot-retry.ts ;;
	k-flags) prev error/error-text.ts judgment/chat.ts oneshot-retry.ts ;;
	r-F1 | r-F2 | r-F3 | r-F4) cp "$V/flags-rev${1#r-}.ts.txt" "$src/error/flags.ts" ;;
	*) echo "unknown variant $1" >&2; exit 2 ;;
	esac
}
results=$(mktemp)
out=$(mktemp)
run() { # run <variant> <test file name> <round>
	apply "$1"
	local cmd rc
	if [ "$mode" = ci ]; then
		cd "$root/packages/ai"
		cmd=(env GITHUB_ACTIONS= PI_TEST_RUNTIME=1 BUN_JSC_useConcurrentGC=0 BUN_JSC_numberOfGCMarkers=1
			bun test --parallel=2 --timeout=120000 "./test/$2")
	else
		cd "$root/packages/coding-agent"
		cmd=(bun test "../ai/test/$2")
	fi
	echo "TRACE21932-START mode=$mode variant=$1 file=$2 round=$3 cwd=$PWD cmd=${cmd[*]}"
	"${cmd[@]}" >"$out" 2>&1
	rc=$?
	cat "$out"
	local pass fail ran failing
	pass=$(sed -nE 's/^[[:space:]]*([0-9]+) pass[[:space:]]*$/\1/p' "$out" | tail -n 1)
	fail=$(sed -nE 's/^[[:space:]]*([0-9]+) fail[[:space:]]*$/\1/p' "$out" | tail -n 1)
	ran=$(grep -E '^Ran [0-9]+ tests? across' "$out" | tail -n 1)
	failing=$(grep -E '^\(fail\) ' "$out" | sed -E 's/^\(fail\) //; s/ \[[0-9.]+m?s\]$//' | paste -sd ';' -)
	echo "TRACE21932-RUN mode=$mode variant=$1 file=$2 round=$3 rc=$rc pass=${pass:-?} fail=${fail:-?} ${ran:-no-summary} failing=[${failing}]"
	printf '%s\t%s\t%s\n' "$1" "$2" "$([ "$rc" = 0 ] && [ "${fail:-1}" = 0 ] && echo PASS || echo FAIL)" >>"$results"
	restore
}
if [ "$mode" = ci ]; then
	variants=(head prev)
else
	variants=(head prev r-errtext r-flags r-chat-oneshot k-errtext k-flags r-F1 r-F2 r-F3 r-F4)
fi
for round in 1 2 3 4 5; do
	for v in "${variants[@]}"; do run "$v" "$main_file" "$round"; done
	for v in head prev; do run "$v" "$red_file" "$round"; done
done
restore
echo "TRACE21932-SUMMARY mode=$mode: variant, file, failed runs of runs"
sort "$results" | awk -F'\t' '{k=$1"\t"$2; n[k]++; if ($3=="FAIL") f[k]++} END {for (k in n) printf "TRACE21932-SUMMARY %s\t%d of %d failed\n", k, f[k]+0, n[k]}' | sort
failed=$(grep -c 'FAIL$' "$results")
rm -rf -- "$keep" "$results" "$out"
[ "$failed" = 0 ]
