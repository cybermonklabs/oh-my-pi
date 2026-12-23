#!/bin/sh
# Usage: plugin-rows-precheck.sh <worktree> <manifest> <out dir>
# The three control rows whose tests need the Legion plugins, under the full list's plugin environment: each test once
# without its patch (it must pass), then the row through run-controls.sh (it must fail).
set -u
wt=$1 manifest=$2 out=$3
L=/legion/scratch/tmp/legion-replay-4c4d7e15
export OMP_TEST_RESUME_EXTENSIONS="$L/packages/pi-envoy/extensions/envoy.ts:$L/packages/pi-legion/extensions/legion.ts"
export OMP_TEST_REPLAY_LEGION_ROOT="$L" OMP_TEST_NATS_SERVER=/legion/scratch/tmp/replay-stack-bin/natsd
export OMP_TEST_STORE_MASK_REQUIRE_PLUGIN_REDUCERS=1
rows='r30-40-store-mask-escaped-literal-dropped r30-40-store-mask-raw-literal-dropped r30-40-cold-record-same-inputs-plugins'
mkdir -p "$out" || exit 2
tab=$(printf '\t')
for row in $rows; do
	line=$(grep "^$row$tab" "$manifest") || { echo "$row missing from $manifest"; exit 2; }
	file=$(printf '%s\n' "$line" | cut -f3)
	pattern=$(printf '%s\n' "$line" | cut -f4)
	(cd "$wt/packages/coding-agent" && flock /legion/scratch/tmp/infra-7923-build.lock sh -c 'ulimit -v 6291456; exec timeout 900 bun test "$1" -t "$2"' sh "$file" "$pattern") </dev/null >"$out/$row.base.log" 2>&1
	printf '%s base exit=%s %s\n' "$row" "$?" "$(grep -E '^ *[0-9]+ (pass|fail|skip)$' "$out/$row.base.log" | tr -s ' ' | paste -sd' ')"
done
/legion/scratch/tmp/controls/run-controls.sh "$wt" "$manifest" "$out" $rows
cut -c1-400 "$out/results.txt"
