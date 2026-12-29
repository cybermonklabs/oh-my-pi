#!/bin/bash
# run.sh <nice|nice-faults|watch>: repeats of two tests of omp-shell under load. Each row of $OUT/rows.tsv:
# case, repeats asked, repeats run, passed, failed, seconds, load processes.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"
NICE=sys::spawn::unix::tests::ordinary_spawn_sets_tool_nice
WATCH=sys::ready::tests::a_dropped_watch_leaves_the_wait_before_its_descriptor_closes
CPUS=$(nproc)
{ uname -r; echo "cpus $CPUS, nice $(nice)"; git -C "$SC_TREE" rev-parse HEAD; } | tee "$OUT/about.txt"

build() { # build <label>: the test program of the crate, at $OUT/../bin-<label>
	(cd "$SC_TREE" && cargo test -p omp-shell --lib --no-run --locked --message-format=json) >"$OUT/../build.json" 2>"$OUT/build-$1.err" ||
		{ tail -n 60 "$OUT/build-$1.err"; exit 1; }
	BIN=$(jq -r 'select(.reason=="compiler-artifact" and .profile.test and .target.name=="omp_shell") | .executable' "$OUT/../build.json" | tail -n 1)
	[ -x "$BIN" ] || { echo "no test program"; exit 1; }
	cp "$BIN" "$OUT/../bin-$1" && BIN=$OUT/../bin-$1
	date -u +"built $1 %FT%TZ"
}

LOAD=()
load() { # load <n> [cpu]: n processes that only compute
	local i
	for ((i = 0; i < $1; i++)); do
		if [ -n "${2:-}" ]; then taskset -c "$2" bash -c 'while :; do :; done' & else bash -c 'while :; do :; done' & fi
		LOAD+=($!)
	done
}
unload() { [ ${#LOAD[@]} = 0 ] || { kill "${LOAD[@]}"; wait "${LOAD[@]}" 2>/dev/null; LOAD=(); }; }

repeat() { # repeat <case> <times> <most seconds> <tests that must run each time> <command...>
	local name=$1 times=$2 most=$3 want=$4 i pass=0 fail=0 start=$SECONDS log=$OUT/../one.log ran
	shift 4
	for ((i = 1; i <= times && SECONDS - start < most; i++)); do
		if (cd "$SC_TREE/crates/shell" && timeout -k 5 600 "$@") >"$log" 2>&1; then
			# A filter that matches nothing passes too.
			ran=$(sed -n 's/^test result: ok\. \([0-9]*\) passed.*/\1/p' "$log")
			if [ "${ran:-0}" -ge "$want" ] && { [ "$want" -gt 5 ] || ! grep -q 'skipping .*_nice' "$log"; }; then pass=$((pass + 1)); else
				fail=$((fail + 1)); cp "$log" "$OUT/$name-$i.empty.log"; fi
		else
			fail=$((fail + 1))
			[ "$fail" -gt 12 ] || cp "$log" "$OUT/$name-$i.log"
			grep -E '^test .*FAILED' "$log" | sed "s/^/$name /" >>"$OUT/failed.txt"
		fi
	done
	printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$times" $((i - 1)) "$pass" "$fail" $((SECONDS - start)) "${#LOAD[@]}" | tee -a "$OUT/rows.tsv"
}

nice_rows() { # nice_rows <times>
	# One CPU for the test, its programs and three others: a launcher that is woken runs at once.
	load 3 0
	repeat one-cpu "$1" 900 1 taskset -c 0 "$BIN" --nocapture --exact "$NICE"
	unload
	# All CPUs, four times as many computing processes, the five nice tests in one process.
	load $((CPUS * 4))
	repeat all-cpus-five "$1" 900 5 "$BIN" --nocapture --test-threads=8 sets_tool_nice
	unload
}

case $1 in
nice)
	build plain
	nice_rows 400
	load $((CPUS * 2))
	repeat whole-spawn-module 200 900 100 "$BIN" --nocapture --test-threads=8 sys::spawn::unix::tests::
	unload
	;;
nice-faults)
	for fault in before-exec never-set; do
		git -C "$SC_TREE" checkout -q -- crates
		python3 -I "$HERE/fault.py" "$SC_TREE" "$fault" || exit 1
		build "$fault"
		load 3 0
		repeat "$fault-one-cpu" 20 300 1 taskset -c 0 "$BIN" --nocapture --exact "$NICE"
		unload
	done
	;;
watch)
	build plain
	load $((CPUS * 2))
	repeat watch-alone 300 600 1 "$BIN" --nocapture --exact "$WATCH"
	repeat watch-beside-spawns 300 1200 5 "$BIN" --test-threads=16 "$WATCH" parked_ sets_tool_oom_score a_waiting_redirection_open a_process_that_applies
	unload
	for with in busy spawners; do
		git -C "$SC_TREE" checkout -q -- crates
		python3 -I "$HERE/fault.py" "$SC_TREE" "$with" || exit 1
		build "$with"
		load $((CPUS * 2))
		repeat "watch-beside-$with" 300 600 1 "$BIN" --nocapture --exact "$WATCH"
		unload
	done
	;;
map-lock)
	python3 -I "$HERE/fault.py" "$SC_TREE" map-lock || exit 1
	build map-lock
	repeat map-lock-idle 200 600 1 "$BIN" --nocapture --exact "$NICE"
	load $((CPUS * 2))
	repeat map-lock-loaded 200 900 1 "$BIN" --nocapture --exact "$NICE"
	repeat map-lock-five 200 900 5 "$BIN" --nocapture --test-threads=1 sets_tool_nice
	unload
	;;
esac
echo "== rows"; cat "$OUT/rows.tsv"
echo "== failed tests"; sort "$OUT/failed.txt" 2>/dev/null | uniq -c
echo "== messages"; grep -hA4 'panicked at' "$OUT"/*.log 2>/dev/null | sed -E 's/\([0-9]+\)/(n)/; s/pid: [0-9]+/pid: n/' | sort | uniq -c | sort -rn | head -n 30
