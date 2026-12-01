#!/usr/bin/env bash
# Evidence only (a WIP branch's commit, never shipped): `bun run f7c-evidence` from the repository
# root. Builds omp-shell's lib tests once, then:
#   1. kill: runs each test of $held held after its fixtures started (F7C_HOLD), SIGKILLs the test
#      process alone, and lists which of its children still run 1 s later; three rounds each;
#   2. delay: runs pgrep_requires_an_externally_locked_pidfile with 31 s between the lock and the
#      locked pgrep (F7C_DELAY_MS);
#   3. slow exec: runs the three relay leftover tests with every execve delayed by 1 s (strace).
# Prints "f7c:" lines; exits non-zero only when it could not take a measurement.
set -u
cd "$(dirname "$0")/.." || exit 1
say() { echo "f7c: $*"; }
say "commit $(git rev-parse HEAD)"
need=()
command -v strace >/dev/null || need+=(strace)
command -v ps >/dev/null || need+=(procps)
command -v python3 >/dev/null || need+=(python3)
if [ "${#need[@]}" -gt 0 ]; then
	say "installing ${need[*]}"
	if ! { apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}" >/dev/null; }; then
		say "FAIL apt-get install ${need[*]}"
		exit 1
	fi
fi
say "$(python3 --version 2>&1); $(strace -V | head -n 1); $(ps --version 2>&1 | head -n 1)"
build=$(cargo test -p omp-shell --lib --no-run 2>&1)
rc=$?
bin=$(printf '%s\n' "$build" | sed -nE 's/^ *Executable unittests src\/lib\.rs \((.*)\)$/\1/p' | tail -n 1)
if [ "$rc" != 0 ] || [ ! -x "$bin" ]; then
	printf '%s\n' "$build" | tail -n 40
	say "FAIL build (exit $rc)"
	exit 1
fi
say "test binary $bin"
locker=shell::tests::process_control::pgrep_requires_an_externally_locked_pidfile
work=$(mktemp -d)

# 1. kill
held=(
	pkill_accepts_platform_signal_names
	pgrep_requires_an_externally_locked_pidfile
	kill_builtin_accepts_numeric_signal_for_multiple_processes
	kill_builtin_defaults_to_sigterm
	kill_builtin_preserves_negative_pid_process_group_operands
	kill_builtin_signals_group_when_marker_precedes_negative_pid
	kill_builtin_continues_after_target_failure
)
for t in "${held[@]}"; do
	for round in 1 2 3; do
		log=$work/hold-$t-$round.log
		F7C_HOLD=1 "$bin" --exact "shell::tests::process_control::$t" --nocapture >"$log" 2>&1 &
		tpid=$!
		for _ in $(seq 600); do
			grep -q '^F7C_HOLD: holding' "$log" && break
			sleep 0.1
		done
		if ! grep -q '^F7C_HOLD: holding' "$log"; then
			cat "$log"
			say "FAIL kill $t round $round: the test never held"
			exit 1
		fi
		kids=$(ps -o pid= --ppid "$tpid" | tr -s ' \n' ' ')
		say "kill $t round $round: test process $tpid holds"
		ps -o pid,ppid,stat,etime,args --ppid "$tpid" | sed 's/^/f7c:   before the kill: /'
		kill -KILL "$tpid"
		wait "$tpid" 2>/dev/null
		sleep 1
		alive=()
		n=0
		for k in $kids; do
			n=$((n + 1))
			st=$(ps -o stat= -p "$k" 2>/dev/null | tr -d ' ')
			case $st in
			'' | Z*) ;;
			*) alive+=("$k") ;;
			esac
		done
		if [ "${#alive[@]}" -gt 0 ]; then
			ps -o pid,ppid,stat,etime,args -p "$(
				IFS=,
				echo "${alive[*]}"
			)" | sed 's/^/f7c:   1 s after the kill: /'
			kill -KILL "${alive[@]}" 2>/dev/null
		fi
		say "kill $t round $round: RESULT ${#alive[@]} of the test's $n children still ran 1 s after the SIGKILL of the test process"
	done
done

# 2. delay
log=$work/delay.log
s=$(date +%s)
F7C_DELAY_MS=31000 "$bin" --exact "$locker" --nocapture >"$log" 2>&1
rc=$?
grep -E 'F7C_|python3 unavailable|panicked|left:|right:|^test |test result' "$log" | sed 's/^/f7c:   delay: /'
if grep -q 'python3 unavailable' "$log"; then
	say "FAIL delay: the test skipped itself"
	exit 1
fi
say "delay: RESULT test exit $rc after $(($(date +%s) - s)) s ($([ "$rc" = 0 ] && echo PASS || echo FAIL))"

# 3. slow exec
for t in held_bytes_wait_for_the_end_of_a_stream_a_leftover_holds \
	late_output_of_a_leftover_reaches_the_capture \
	exit_is_reported_while_a_leftover_holds_the_pipe; do
	log=$work/relay-$t.log
	s=$(date +%s)
	strace -f -qq -o /dev/null -e trace=execve -e inject=execve:delay_enter=1000000 \
		"$bin" --exact "sys::relay::tests::$t" >"$log" 2>&1
	rc=$?
	grep -E 'panicked|waited for|left:|right:|^test |test result' "$log" | sed "s/^/f7c:   $t: /"
	say "slow exec $t: RESULT test exit $rc after $(($(date +%s) - s)) s ($([ "$rc" = 0 ] && echo PASS || echo FAIL))"
done
rm -rf -- "$work"
say "end"
