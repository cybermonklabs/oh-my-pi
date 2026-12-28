#!/bin/sh
# Usage: run.sh <session.jsonl> [build|resume|all|clean]
# Acceptance needs OMP_TEST_REPLAY_INPUT, the independently recorded prefix/settings/model metadata, whose
# `modelsConfigFile` is the recorded models.yml declaration routed to the model stand-in (models-routing.ts).
# The script holds the required lock across all its steps; final exports are never acquired by this script.
# Optional: OMP_TEST_REPLAY_TIMEOUT_S (seconds, default 21600), OMP_TEST_REPLAY_RSS_LIMIT_MIB (common.ts guard),
# and, for development only, OMP_TEST_REPLAY_ONLY_STOPS="63,8,40" (a subset whose verdict cannot pass),
# OMP_TEST_REPLAY_DIAGNOSE=1, which keeps raw error text and stderr in the run directory (a final run refuses it), and
# OMP_TEST_REPLAY_CPU_PROF=1, which has each replay process write a CPU profile under its process directory and needs
# OMP_TEST_REPLAY_ONLY_STOPS.
# A negative control sets OMP_TEST_REPLAY_CONTROL to a name in controls.ts (unset, the run has none, and only such
# a run on clean trees can pass); a scratch-copy control first makes its copy with prepare-control.sh. A control run
# also names, in OMP_TEST_REPLAY_CONTROL_BASELINE, a copy of the replay-input.json of the same stops run with no control
# from the same input; for a scratch-copy control, that run is on the commit its copy's control commit was made on.
# With no control or a Legion-commit control, the resume step first runs the generated five-day session
# (rv3-size.test.ts) on the same plugins and control, whose receipt the resume test's verdict checks; under any other
# control it does not run. The resume test refuses any variable this script does not set, and runs only while this
# script holds the lock. The build step refuses, before it builds, plugins whose reducers are not the harness's list.
set -f
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 2
package=$(CDPATH= cd -- "$here/../../.." && pwd) || exit 2
session=$(realpath -- "${1:?session JSONL input required}") || exit 2
step=${2:-all}
: "${OMP_TEST_REPLAY_LOCK:?shared exclusive lock required}"
: "${OMP_TEST_REPLAY_RUNS:?run root required}"
: "${OMP_TEST_REPLAY_INPUT:?recorded input descriptor required}"
: "${OMP_TEST_RESUME_EXTENSIONS:?actual plugin entries required}"
: "${OMP_TEST_REPLAY_LEGION_ROOT:?actual plugin repository required}"
: "${OMP_TEST_REPLAY_STACK_BIN:?prebuilt listener NATS fixturebuckets directory required}"
: "${OMP_TEST_REPLAY_PG_BIN:?PostgreSQL program directory required}"
bun=$(command -v bun) || exit 2
# The image's jj, which pi-legion's claim start spawns at each open. Each replay process's PATH gets a directory of the
# run's own that holds only a link to it (below), since the directory jj is in holds the pod's other programs.
jj=$(command -v jj) || { printf '%s\n' 'jj required on PATH' >&2; exit 2; }
input=$(realpath -- "$OMP_TEST_REPLAY_INPUT") || exit 2
root=$(jq -er '.runDir' "$input") || exit 2
root=$(realpath -m -- "$root") || exit 2
runs=$(realpath -m -- "$OMP_TEST_REPLAY_RUNS") || exit 2
case "$root/" in "$runs/"*) ;; *) printf '%s\n' 'recorded input run directory is outside replay runs' >&2; exit 2 ;; esac
case "$root" in /|/tmp|/legion|/legion/scratch|/legion/scratch/tmp) printf '%s\n' 'unsafe run root' >&2; exit 2 ;; esac
if [ "$step" = clean ]; then rm -rf -- "$root"; exit; fi
case "$step" in build|resume|all) ;; *) printf '%s\n' 'unknown replay step' >&2; exit 2 ;; esac
# Refused before any step runs; resume.test.ts refuses it as well, for a launch that does not come through here.
[ -z "${OMP_TEST_REPLAY_CPU_PROF:-}" ] || [ -n "${OMP_TEST_REPLAY_ONLY_STOPS:-}" ] ||
 { printf '%s\n' 'OMP_TEST_REPLAY_CPU_PROF needs OMP_TEST_REPLAY_ONLY_STOPS' >&2; exit 2; }
mkdir -p "$root/work" "$root/driver/home" "$root/driver/tmp" "$root/driver/agent" "$root/driver/omp" "$root/driver/xdg/config" "$root/driver/xdg/data" "$root/driver/xdg/state" "$root/driver/xdg/cache" "$root/driver/legion-state" "$root/driver/bin"
chmod 700 "$root" "$root/driver"
jj_dir=$root/driver/bin
ln -sf -- "$jj" "$jj_dir/jj" || exit 2
work=$root/work/session.jsonl
manifest=${OMP_TEST_REPLAY_MANIFEST:-$work.manifest.json}
generated=$root/generated-receipt.json
# The replay's limit in seconds; the default fits every eligible stop of an acceptance session. A test's own
# limit is this; `timeout` gets 5 minutes more, so the test fails and cleans up before the process is killed.
timeout_s=${OMP_TEST_REPLAY_TIMEOUT_S:-21600}
case "$timeout_s" in ''|*[!0-9]*|0*) printf '%s\n' 'OMP_TEST_REPLAY_TIMEOUT_S must be a positive whole number of seconds' >&2; exit 2 ;; esac
# One exclusive lock over every step, so nothing runs between the generated five-day session and the replay.
exec 9>>"$OMP_TEST_REPLAY_LOCK" || exit 2
flock -x 9 || exit 2
run_case() {
 test_file=$1
 filter=$2
 log=$root/$3
 preload=$4
 writers_gate=${5:-}
 # `test` must come first: after a flag, Bun reads `test` as the package's `test` script (the whole heavy suite).
 if [ -n "$preload" ]; then
  set -- "$bun" test --no-env-file --no-install --preload "$preload" "$here/$test_file" -t "$filter" --timeout "$((timeout_s * 1000))"
 else
  set -- "$bun" test --no-env-file --no-install "$here/$test_file" -t "$filter" --timeout "$((timeout_s * 1000))"
 fi
 (
  cd "$package" || exit 2
  env -i PATH="$(dirname -- "$bun"):/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 \
   HOME="$root/driver/home" TMPDIR="$root/driver/tmp" PI_CODING_AGENT_DIR="$root/driver/agent" OMP_CONFIG_ROOT="$root/driver/omp" \
   XDG_CONFIG_HOME="$root/driver/xdg/config" XDG_DATA_HOME="$root/driver/xdg/data" XDG_STATE_HOME="$root/driver/xdg/state" XDG_CACHE_HOME="$root/driver/xdg/cache" \
   LEGION_STATE_DIR="$root/driver/legion-state" \
   OMP_TEST_REPLAY_FILE="$session" OMP_TEST_REPLAY_WORK="$work" OMP_TEST_REPLAY_MANIFEST="$manifest" OMP_TEST_REPLAY_INPUT="$input" \
   OMP_TEST_REPLAY_RUN_DIR="$root" OMP_TEST_REPLAY_AGENT_DIR="$root/driver/agent" OMP_TEST_REPLAY_CWD="$root/legion" \
   OMP_TEST_REPLAY_MEMORY_SETTINGS="${OMP_TEST_REPLAY_MEMORY_SETTINGS:-}" OMP_TEST_RESUME_EXTENSIONS="$OMP_TEST_RESUME_EXTENSIONS" \
   OMP_TEST_REPLAY_LEGION_ROOT="$OMP_TEST_REPLAY_LEGION_ROOT" OMP_TEST_REPLAY_STACK_BIN="$OMP_TEST_REPLAY_STACK_BIN" OMP_TEST_REPLAY_PG_BIN="$OMP_TEST_REPLAY_PG_BIN" \
   OMP_TEST_REPLAY_LOCK="$OMP_TEST_REPLAY_LOCK" OMP_TEST_REPLAY_CONTROL="${OMP_TEST_REPLAY_CONTROL:-}" \
   OMP_TEST_REPLAY_CONTROL_BASELINE="${OMP_TEST_REPLAY_CONTROL_BASELINE:-}" \
   OMP_TEST_RESUME_SIZE_RECEIPT="$generated" OMP_TEST_REPLAY_GENERATED_RECEIPT="$generated" \
   OMP_TEST_REPLAY_TIMEOUT_S="$timeout_s" OMP_TEST_REPLAY_ONLY_STOPS="${OMP_TEST_REPLAY_ONLY_STOPS:-}" OMP_TEST_REPLAY_JJ_DIR="$jj_dir" \
   OMP_TEST_REPLAY_DIAGNOSE="${OMP_TEST_REPLAY_DIAGNOSE:-}" \
   ${OMP_TEST_REPLAY_CPU_PROF:+OMP_TEST_REPLAY_CPU_PROF=$OMP_TEST_REPLAY_CPU_PROF} \
   ${writers_gate:+OMP_TEST_REPLAY_WRITERS_GATE=$writers_gate} \
   ${OMP_TEST_REPLAY_RSS_LIMIT_MIB:+OMP_TEST_REPLAY_RSS_LIMIT_MIB=$OMP_TEST_REPLAY_RSS_LIMIT_MIB} \
   timeout "$((timeout_s + 300))" "$@"
 ) >"$log" 2>&1
 status=$?
 chmod 600 "$log"
 if [ "$status" -ne 0 ]; then
  printf 'replay-failed log=%s sha256=%s\n' "$log" "$(sha256sum "$log" | cut -d ' ' -f 1)" >&2
  return "$status"
 fi
 printf 'replay-complete log=%s sha256=%s\n' "$log" "$(sha256sum "$log" | cut -d ' ' -f 1)"
}
# Whether the plugins declare the reducers this harness lists, less the one a Legion-commit control removes
# (plugin-size-fixture.ts `declarations`); its stderr names each id that differs.
check_declarations() {
 ifs=$IFS
 IFS=:
 set -- $OMP_TEST_RESUME_EXTENSIONS
 IFS=$ifs
 (
  cd "$package" || exit 2
  env -i PATH="$(dirname -- "$bun"):/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 \
   HOME="$root/driver/home" TMPDIR="$root/driver/tmp" PI_CODING_AGENT_DIR="$root/driver/agent" OMP_CONFIG_ROOT="$root/driver/omp" \
   XDG_CONFIG_HOME="$root/driver/xdg/config" XDG_DATA_HOME="$root/driver/xdg/data" XDG_STATE_HOME="$root/driver/xdg/state" XDG_CACHE_HOME="$root/driver/xdg/cache" \
   LEGION_STATE_DIR="$root/driver/legion-state" OMP_TEST_REPLAY_CONTROL="${OMP_TEST_REPLAY_CONTROL:-}" \
   timeout 300 "$bun" --no-env-file --no-install "$here/plugin-size-fixture.ts" declarations "$root/driver" "$@"
 ) >&2 || { printf 'replay-plugin-declarations-refused\n' >&2; return 1; }
}
if [ "$step" = build ] || [ "$step" = all ]; then
 # First, since the replay otherwise finds the difference only at its verdict, after the build and the stops.
 check_declarations || exit 1
 # A fork-commit control's commit restores product files whole to an older commit, where the writers' own test below
 # cannot pass, so its build skips that test; every other build runs it. The build refuses a skip the rule does not
 # allow and records the outcome in its receipt (controls.ts `replayWritersGateSkippable`, `replayWritersGate`).
 writers_rule=$(cd "$package" && "$bun" --no-env-file --no-install -e 'const controls = await import("./test/session/resume-replay/controls.ts");
process.stdout.write(controls.replayWritersGateSkippable(controls.replayControl(process.argv[1])) ? "skip" : "run");' -- "${OMP_TEST_REPLAY_CONTROL:-}") || exit 2
 case "$writers_rule" in
 skip) writers_outcome=skipped ;;
 run)
  # The writers' own test skips without this preload, which only this step gives, and the build relies on those writers.
  run_case build.test.ts 'uses the actual marker and compaction writers with recorded identities and physical ranges' build-writers.log "$here/build-preload.ts" || exit "$?"
  # Bun exits 0 for a skipped test too, and the test skips where the preload installed no bridge: only one test that ran
  # and passed proves the writers.
  if ! grep -qx ' 1 pass' "$root/build-writers.log" || ! grep -qx ' 0 fail' "$root/build-writers.log" ||
   grep -q '^ [1-9][0-9]* skip$' "$root/build-writers.log"; then
   printf 'replay-writers-test-not-passed log=%s\n' "$root/build-writers.log" >&2
   exit 1
  fi
  writers_outcome=passed
  ;;
 *) printf '%s\n' 'replay-writers-rule-unknown' >&2; exit 2 ;;
 esac
 run_case build.test.ts 'builds the working copy' build.log "$here/build-preload.ts" "$writers_outcome" || exit "$?"
fi
if [ "$step" = resume ] || [ "$step" = all ]; then
 [ -s "$manifest" ] || { printf '%s\n' 'replay manifest missing' >&2; exit 2; }
 # A control can make the generated session's records fail; its receipt still goes on to the verdict, which judges it.
 rm -f -- "$generated"
 # The fixture takes no control but a Legion-commit one (plugin-size-fixture.ts, `control-unsupported`), and the verdict needs
 # the receipt only of a run with no control or with such a control: under any other, the fixture's refusal would fail it.
 case "${OMP_TEST_REPLAY_CONTROL:-}" in
 ''|legion-phase-stall-removed|legion-trial-journal-removed)
  run_case ../rv3-size.test.ts 'keeps all 30 records with their id sets within the writer cap and preserves actual reader answers' generated.log ''
  ;;
 esac
 run_case resume.test.ts 'replays every eligible stop through real RPC and PostgreSQL' resume.log '' || exit "$?"
 "$here/report.sh" "$root"
fi
