#!/bin/sh
# Usage: run-controls.sh <worktree> <manifest> <out dir> [row ...]
#
# Runs each census row's negative control at the worktree's HEAD, one at a time
# under the pod's build lock and memory cap: applies the row's patch to the
# production code, runs the row's named test, takes the patch back off, and
# appends one line to <out dir>/results.txt. With rows named, runs only those.
#
# A manifest line is tab-separated: row, patch file (absolute), test file
# (relative to packages/coding-agent), the test name pattern (one bun -t
# pattern, matched as bun matches it), and flags: "pg" when the test needs
# PostgreSQL, "plugins" when it needs the Legion plugin tree loaded
# (OMP_TEST_RESUME_EXTENSIONS and its partners, from $LEGION_PLUGIN_ROOT,
# default the 4c4d7e15 replay tree), comma-separated. Lines starting with #
# are skipped.
#
# A control counts only as "fails": the patch applied, the named test ran, at
# least one test failed and the file loaded. "PASSED" means the test still
# passed under the control; "no-test" means the pattern matched nothing;
# "error" means the file did not load or the run ended otherwise. Each line
# also gives kinds=, how each failing test failed (fail-kinds.py: expect,
# expect-input, timeout, or thrown:<Type>@<top frame>); the result does not
# read it.
set -u
[ $# -ge 3 ] || { echo "usage: $0 <worktree> <manifest> <out dir> [row ...]" >&2; exit 2; }
wt=$1 manifest=$2 out=$3
shift 3
lock=/legion/scratch/tmp/infra-7923-build.lock
pkg=$wt/packages/coding-agent
mkdir -p "$out" || exit 2
head=$(git -C "$wt" rev-parse HEAD) || exit 2
if [ -n "$(git -C "$wt" status --porcelain --untracked-files=no)" ]; then
	echo "refused: $wt has uncommitted changes to tracked files" >&2
	exit 2
fi
tab=$(printf '\t')
plugin_root=${LEGION_PLUGIN_ROOT:-/legion/scratch/tmp/legion-replay-4c4d7e15}
# Tabs are IFS whitespace, so an empty field collapses: the flags share one field.
while IFS="$tab" read -r row patch file pattern flags; do
	case "$row" in '' | '#'*) continue ;; esac
	if [ $# -gt 0 ]; then
		wanted=no
		for r in "$@"; do [ "$r" = "$row" ] && wanted=yes; done
		[ "$wanted" = yes ] || continue
	fi
	log=$out/$row.log
	psha=$(sha256sum <"$patch" | cut -c1-16)
	if ! git -C "$wt" apply --check "$patch" </dev/null >"$log" 2>&1; then
		printf '%s result=apply-failed head=%s patch=%s patch_sha256=%s\n' "$row" "$head" "$patch" "$psha" >>"$out/results.txt"
		continue
	fi
	git -C "$wt" apply "$patch" </dev/null || exit 2
	start=$(date -u +%FT%TZ)
	# A row's environment, as words for env: the paths in it hold no spaces. The positional parameters are the row filter.
	envs=
	case ",$flags," in *,pg,*) envs="OMP_TEST_SQL_POSTGRES_URL=${LEGION_TEST_PG_DSN:-}" ;; esac
	case ",$flags," in *,plugins,*)
		envs="$envs OMP_TEST_RESUME_EXTENSIONS=$plugin_root/packages/pi-envoy/extensions/envoy.ts:$plugin_root/packages/pi-legion/extensions/legion.ts OMP_TEST_REPLAY_LEGION_ROOT=$plugin_root OMP_TEST_NATS_SERVER=/legion/scratch/tmp/replay-stack-bin/natsd OMP_TEST_STORE_MASK_REQUIRE_PLUGIN_REDUCERS=1" ;;
	esac
	# shellcheck disable=SC2086
	(cd "$pkg" && env $envs flock "$lock" sh -c 'ulimit -v 6291456; exec bun test "$1" -t "$2"' sh "$file" "$pattern") </dev/null >"$log" 2>&1
	code=$?
	git -C "$wt" apply -R "$patch" </dev/null || { echo "refused: could not take $patch back off" >&2; exit 2; }
	pass=$(sed -n 's/^ *\([0-9][0-9]*\) pass$/\1/p' "$log" | tail -n 1)
	fail=$(sed -n 's/^ *\([0-9][0-9]*\) fail$/\1/p' "$log" | tail -n 1)
	errs=$(grep -c -E '^# Unhandled error|^ *[0-9]+ errors?$' "$log")
	failed=$(grep -E '^\(fail\) ' "$log" | sed 's/^(fail) //; s/ \[[0-9.]*m\{0,1\}s\]$//' | head -n 3 | tr '\n' ';')
	kinds=$(python3 "$(dirname -- "$0")/fail-kinds.py" "$log") || kinds=reader-failed
	if [ "${fail:-0}" -gt 0 ] && [ "$errs" -eq 0 ] && [ -n "$failed" ]; then
		result=fails
	elif [ "$code" -eq 0 ] && [ "${pass:-0}" -gt 0 ]; then
		result=PASSED
	elif [ "${pass:-0}" -eq 0 ] && [ "${fail:-0}" -eq 0 ] && [ "$errs" -eq 0 ]; then
		result=no-test
	else
		result=error
	fi
	printf '%s result=%s exit=%s pass=%s fail=%s start=%s head=%s patch=%s patch_sha256=%s file=%s pattern="%s" kinds="%s" failed="%s"\n' \
		"$row" "$result" "$code" "${pass:-0}" "${fail:-0}" "$start" "$head" "$patch" "$psha" "$file" "$pattern" "$kinds" "$failed" >>"$out/results.txt"
done <"$manifest"
