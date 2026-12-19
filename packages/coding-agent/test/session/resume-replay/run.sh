#!/bin/sh
# Replays one exported session: the record build (build.test.ts), then a resume at each compaction (resume.test.ts).
# CI runs neither: with no export named, both tests skip.
#
# Usage: run.sh <session.jsonl> [build|resume|all|clean|final <label>]
#
# Inputs, from the environment:
#   OMP_TEST_RESUME_EXTENSIONS       the plugins' extension entries (pi-envoy, pi-legion), joined by ":" (required)
#   OMP_TEST_REPLAY_MEMORY_SETTINGS  the pods' memory settings, a YAML file (required). The replay assumes Hindsight
#                                    append retains at every turn's end (memory.backend hindsight, hindsight.autoRetain
#                                    true, retainMode append, retainEveryNTurns 1), as it finds each stop's own retain
#                                    by the append claim the turn writes: both steps refuse other settings at their
#                                    start
#   OMP_TEST_REPLAY_RUNS             the directory that holds each session's run directory, runs/<name> (required):
#                                    every file derived from the session is written there
#   OMP_TEST_REPLAY_RESULTS          where `final` saves a run of record, <results>/<label> (required by final)
#   OMP_TEST_REPLAY_LOCK             a lock file each bun process holds while it runs, so that it runs alone (optional)
#   OMP_TEST_REPLAY_PLUGIN_SOURCES   more source directories the plugins load (their shared packages), joined by ":",
#                                    hashed with the plugins' own packages by `final` (optional)
#
# build:  writes runs/<name>/work/<name>.jsonl, the session with each compaction's record built as this checkout
#         builds it, and prints one build row per compaction. Each recorded Hindsight append marker is rewritten as
#         this checkout writes it (OMP_TEST_REPLAY_KEEP_MARKERS=1 keeps them as stored). A build refused as not exact
#         fails it.
# resume: resumes the working copy at each compaction as a restarted pod would and prints one row per compaction and a
#         summary; rows also go to runs/<name>/rows.jsonl. Each stop runs in a process of its own, one at a time
#         (OMP_TEST_REPLAY_CHUNK, default 1, puts that many stops in one process), as a resumed session's memory stays
#         in its process; the last process's summary covers every row. OMP_TEST_REPLAY_ONLY (compaction numbers joined
#         by ",") runs those, in one process; OMP_TEST_REPLAY_TO stops the chunks after that compaction. After the
#         chunks, each comparison stop (OMP_TEST_REPLAY_STOPS, compaction numbers joined by ","; by default ten spread
#         over the session, where if none has a card in its first request the one nearest the middle gives way to the
#         nearest stop that has one) is resumed partial and full in a process of its own, as a full open holds the
#         whole session; those stops are left out of the chunks. With OMP_TEST_REPLAY_ONLY, OMP_TEST_REPLAY_BOTH=1
#         resumes each listed stop both ways. A failed process ends the run: one that exits non-zero or prints no
#         passing result (a build made under other reducers, a build refused as not exact, a request or connection
#         past the stand-ins, an error either way of a resume, a reader the two ways answered apart, RSS past
#         OMP_TEST_REPLAY_RSS_LIMIT_MIB, default 6000). So does a run whose rows miss a stop it asked for. A full run
#         deletes the working copy at its end (OMP_TEST_REPLAY_KEEP_WORK=1 keeps it).
# all:    both, in that order (the default).
# final:  a run of record: copies the export into runs/<name>/export, runs both steps on that copy, saves the logs, the
#         rows, the build's sidecar and the summary under <results>/<label>, and deletes runs/<name> (the copy, the
#         working copy and every store file) whether the run passed or not.
# clean:  deletes runs/<name>, where every file derived from the session is written (the working copy, its sidecars,
#         the rows, the logs and the replay's home, agent and temporary directories).
#
# Each bun process runs with --smol and a 3000 s bound. The environment is emptied first: the plugins must not reach
# the machine's Envoy, Dispatch or Legion daemon. Every HTTP request is answered in-process by the replay's stand-ins
# (the model gateway, Dispatch, the recorded Hindsight server); any other request, and every socket, fails the run. A
# subprocess runs outside those in-process guards: its proxy settings name a port nothing listens on, with no NO_PROXY
# or no_proxy at all, so a request it makes is refused. Legion's state directory and the XDG directories lie under the
# run directory, so whatever a plugin writes goes too.
here=$(cd "$(dirname "$0")" && pwd)
package=$(cd "$here/../../.." && pwd)
session=$(realpath "$1")
step=${2:-all}
: "${OMP_TEST_RESUME_EXTENSIONS:?names no plugin}"
: "${OMP_TEST_REPLAY_MEMORY_SETTINGS:?names no memory settings file}"
: "${OMP_TEST_REPLAY_RUNS:?names no directory for the runs}"
settings=$(realpath "$OMP_TEST_REPLAY_MEMORY_SETTINGS")
bun=$(command -v bun) || { echo "no bun on PATH" >&2; exit 2; }
name=$(basename "$session" .jsonl)
scratch=$(realpath -m "$OMP_TEST_REPLAY_RUNS/runs/$name")
mkdir -p "$scratch/work"

# Each bun process runs in an environment emptied by `env -i`, so the caller's PI_CODING_AGENT_DIR, OMP_PROFILE,
# PI_PROFILE, XDG_*, LEGION_STATE_DIR, session store and proxy settings never reach it. With no profile named, Oh My
# Pi's directories (dirs.ts) follow the config root the test preload puts under TMPDIR, and the XDG and OMP_* overrides
# below. Every one of them, with the agent directory, home and Legion state, lies in a directory of the process's own
# under the run directory, removed when it exits: no replay process sees a live Oh My Pi profile, its Hindsight
# outbox, its leases or logs, nor what an earlier replay process left.
run() {
	test=$1
	log=$scratch/$2
	proc=$(mktemp -d "$scratch/proc.XXXXXX")
	mkdir -p "$proc/agent" "$proc/home" "$proc/tmp" "$proc/legion-state" "$proc/xdg" "$proc/omp"
	if [ -n "${OMP_TEST_REPLAY_LOCK:-}" ]; then
		set -- flock "$OMP_TEST_REPLAY_LOCK" timeout 3000 "$bun" --smol test --timeout 2900000 "$here/$test"
	else
		set -- timeout 3000 "$bun" --smol test --timeout 2900000 "$here/$test"
	fi
	(
		cd "$package" &&
			env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$proc/home" TMPDIR="$proc/tmp" LANG=C.UTF-8 \
				OMP_TEST_RESUME_EXTENSIONS="$OMP_TEST_RESUME_EXTENSIONS" OMP_TEST_REPLAY_MEMORY_SETTINGS="$settings" \
				OMP_TEST_REPLAY_FILE="$session" OMP_TEST_REPLAY_WORK="$scratch/work/$name.jsonl" \
				OMP_TEST_REPLAY_AGENT_DIR="$proc/agent" OMP_TEST_REPLAY_CWD="$scratch/cwd" \
				OMP_TEST_REPLAY_OUT="$scratch/rows.jsonl" OMP_TEST_REPLAY_ONLY="${OMP_TEST_REPLAY_ONLY:-}" \
				OMP_TEST_REPLAY_BOTH="${OMP_TEST_REPLAY_BOTH:-}" \
				OMP_TEST_REPLAY_STEP_BOUND_MS="${OMP_TEST_REPLAY_STEP_BOUND_MS:-300000}" \
				OMP_TEST_REPLAY_RSS_LIMIT_MIB="${OMP_TEST_REPLAY_RSS_LIMIT_MIB:-6000}" \
				OMP_TEST_REPLAY_COMPARE="${compare_one:-}" OMP_TEST_REPLAY_KEEP_MARKERS="${OMP_TEST_REPLAY_KEEP_MARKERS:-}" \
				OMP_TEST_REPLAY_RUN_DIR="$scratch" OMP_TEST_REPLAY_TRACE_REDUCER="${OMP_TEST_REPLAY_TRACE_REDUCER:-}" \
				OMP_TEST_REPLAY_TRACE_FIELD="${OMP_TEST_REPLAY_TRACE_FIELD:-uncertain}" \
				OMP_TEST_REPLAY_BUILD_TO="${OMP_TEST_REPLAY_BUILD_TO:-0}" \
				LEGION_STATE_DIR="$proc/legion-state" XDG_STATE_HOME="$proc/xdg/state" \
				XDG_CONFIG_HOME="$proc/xdg/config" XDG_CACHE_HOME="$proc/xdg/cache" XDG_DATA_HOME="$proc/xdg/data" \
				OMP_WORKTREE_DIR="$proc/omp/wt" OMP_GITHUB_CACHE_DB="$proc/omp/github-cache.db" \
				OMP_COMMIT_CACHE_DB="$proc/omp/commit-inference.db" OMP_JUDGMENT_CACHE_DB="$proc/omp/judgment-cache.db" \
				OMP_AUTH_BROKER_SNAPSHOT_CACHE="$proc/omp/auth-broker-snapshot.enc" \
				HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 \
				http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 all_proxy=http://127.0.0.1:9 \
				"$@"
		echo "$?" >"$proc/status"
	) 2>&1 | tee "$log"
	status=$(cat "$proc/status" 2>/dev/null)
	rm -rf -- "$proc"
	if [ "$status" != 0 ]; then
		echo "stopped: $test exited with status ${status:-unknown}, see $log" >&2
		return 1
	fi
	# Each file holds one test: a process that ended before bun's report, or whose test skipped, printed no " 1 pass".
	if ! grep -Eq '^ *1 pass$' "$log" || ! grep -Eq '^ *0 fail$' "$log"; then
		echo "stopped: $test printed no passing result, see $log" >&2
		return 1
	fi
}

# One resume process of a chunked run, its log kept in resume.log.
part() {
	run resume.test.ts resume.part.log
	part_status=$?
	cat "$scratch/resume.part.log" >>"$scratch/resume.log"
	return $part_status
}

# The rows must hold a partial resume of each stop in $1 and a comparison of each stop in $2 (sorted, joined by ","),
# and the last summary must count them all.
check_rows() {
	resumed=$(jq -r 'select(.mode == "resume" and .way == "partial") | .k' "$scratch/rows.jsonl" | sort -n | paste -sd,)
	compared=$(jq -r 'select(.mode == "compare") | .k' "$scratch/rows.jsonl" | sort -n | paste -sd,)
	counted=$(grep -o '{"mode":"summary".*' "$scratch/resume.log" | tail -1 | jq -r '.resumed')
	expected=$(printf '%s\n' "$1" | tr , '\n' | grep -c .)
	if [ "$resumed" != "$1" ] || [ "$compared" != "$2" ] || [ "$counted" != "$expected" ]; then
		echo "stopped: rows of stops [$resumed], comparisons [$compared], a summary of ${counted:-no} resumes;" \
			"expected [$1], [$2] and $expected" >&2
		return 1
	fi
}

resume() {
	: >"$scratch/rows.jsonl"
	: >"$scratch/resume.log"
	if [ -n "${OMP_TEST_REPLAY_ONLY:-}" ]; then
		run resume.test.ts resume.log || return 1
		asked=$(printf '%s\n' "$OMP_TEST_REPLAY_ONLY" | tr , '\n' | grep . | sort -nu | paste -sd,)
		if [ "${OMP_TEST_REPLAY_BOTH:-}" = 1 ]; then check_rows "$asked" "$asked"; else check_rows "$asked" ""; fi
		return
	fi
	total=${OMP_TEST_REPLAY_TO:-$(jq '.compactions | length' "$scratch/work/$name.jsonl.build.json")}
	chunk=${OMP_TEST_REPLAY_CHUNK:-1}
	stops=${OMP_TEST_REPLAY_STOPS:-$(jq -r --argjson total "$total" '
		([range(1; 11) as $i | (($i * $total + 5) / 10 | floor)] | unique) as $named
		| [.compactions[] | select(.k <= $total and .cards > 0) | .k] as $carded
		| if ($carded | length) == 0 or any($named[]; . as $k | any($carded[]; . == $k)) then $named
			else ($named | min_by((. - $total / 2) | fabs)) as $middle
				| ($carded | min_by((. - $middle) | fabs)) as $nearest
				| ($named - [$middle] + [$nearest]) | unique
			end
		| map(tostring) | join(",")
	' "$scratch/work/$name.jsonl.build.json")}
	printf '%s\n' "$stops" | tr , '\n' >"$scratch/stops"
	first=1
	while [ "$first" -le "$total" ]; do
		last=$((first + chunk - 1))
		[ "$last" -gt "$total" ] && last=$total
		ks=$(seq "$first" "$last" | grep -vxF -f "$scratch/stops" | paste -sd,)
		if [ -n "$ks" ]; then
			OMP_TEST_REPLAY_ONLY=$ks part || return 1
		fi
		first=$((last + 1))
	done
	compared_stops=
	for k in $(printf '%s\n' "$stops" | tr , ' '); do
		[ "$k" -le "$total" ] || continue
		OMP_TEST_REPLAY_ONLY=$k compare_one=$k part || return 1
		compared_stops="$compared_stops $k"
	done
	check_rows "$(seq 1 "$total" | paste -sd,)" "$(printf '%s\n' $compared_stops | grep . | sort -nu | paste -sd,)" ||
		return 1
	rm -f "$scratch/resume.part.log" "$scratch/stops"
	# The working copy holds a whole session; once every stop's row is written it goes (OMP_TEST_REPLAY_KEEP_WORK=1
	# keeps it).
	[ -n "${OMP_TEST_REPLAY_KEEP_WORK:-}" ] || rm -f "$scratch/work/$name.jsonl"
}

# The plugins' packages (each extension entry lies in <package>/extensions/) and the shared source directories named.
plugin_dirs() {
	printf '%s\n' "$OMP_TEST_RESUME_EXTENSIONS" | tr : '\n' | while read -r entry; do
		[ -n "$entry" ] && realpath "$(dirname "$entry")/.."
	done
	printf '%s\n' "${OMP_TEST_REPLAY_PLUGIN_SOURCES:-}" | tr : '\n' | while read -r dir; do
		[ -n "$dir" ] && realpath "$dir"
	done
}
# Every source file a run can load, one sha256 line each: this checkout's coding-agent, agent and utils sources, then
# the plugins', without tests.
source_files() {
	(cd "$package/.." && find coding-agent/src agent/src utils/src -name '*.ts' -not -name '*.test.ts' | sort | xargs sha256sum)
	plugin_dirs | sort -u | while read -r dir; do
		(cd "$(dirname "$dir")" && find "$(basename "$dir")" -name '*.ts' -not -path '*/node_modules/*' -not -name '*.test.ts' \
			-not -path '*/test/*' -not -path '*/__tests__/*' | sort | xargs sha256sum | sed 's#  #  plugin:#')
	done
}
# The sources a run measures: the session, memory and roster files by name, and each tree as one hash (its files are
# in sources.files.*).
sources() {
	(cd "$package/src" && sha256sum hindsight/memory-transcript.ts session/session-manager.ts session/session-reducers.ts \
		session/session-storage.ts session/sql-session-storage.ts session/resume-record.ts session/core-reducers.ts \
		task/irc-roster-records.ts)
	printf '%s  checkout (coding-agent, agent and utils sources)\n' "$(grep -v '  plugin:' "$1" | sha256sum | cut -c1-64)"
	printf '%s  plugins\n' "$(grep '  plugin:' "$1" | sha256sum | cut -c1-64)"
}

# Saves a run of record under <results>/<label>: what the run printed and wrote, not the session or its copy.
save() {
	results=$OMP_TEST_REPLAY_RESULTS/$1
	mkdir -p "$results"
	for file in build.log resume.log rows.jsonl "work/$name.jsonl.build.json" sources.start sources.end \
		sources.files.start sources.files.end; do
		[ -e "$scratch/$file" ] && cp "$scratch/$file" "$results/"
	done
	grep -o '{"mode":"summary".*' "$scratch/resume.log" 2>/dev/null | tail -1 >"$results/summary.json"
}

case $step in
build) run build.test.ts build.log || exit 1 ;;
resume) resume || exit 1 ;;
all) { run build.test.ts build.log && resume; } || exit 1 ;;
final)
	label=${3:?final needs a results label}
	: "${OMP_TEST_REPLAY_RESULTS:?names no results directory}"
	# A run that ended without a result (killed, or stopped) left its export and run directory: they go first.
	rm -rf -- "$scratch"
	mkdir -p "$scratch/work" "$scratch/export"
	cp "$session" "$scratch/export/$name.jsonl"
	session=$scratch/export/$name.jsonl
	source_files >"$scratch/sources.files.start"
	sources "$scratch/sources.files.start" >"$scratch/sources.start"
	run build.test.ts build.log && resume
	status=$?
	source_files >"$scratch/sources.files.end"
	sources "$scratch/sources.files.end" >"$scratch/sources.end"
	# A source that changed during the run may make it measure two trees: a run that passed exits 3, so that what
	# changed (sources.files.*) is checked before the run stands.
	if ! cmp -s "$scratch/sources.start" "$scratch/sources.end"; then
		echo "sources changed during the run" >&2
		[ "$status" = 0 ] && status=3
	fi
	save "$label"
	rm -rf -- "$scratch"
	exit $status
	;;
clean) rm -rf -- "$scratch" ;;
*)
	echo "unknown step: $step" >&2
	exit 2
	;;
esac
