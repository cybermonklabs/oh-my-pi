#!/usr/bin/env bash
# The subagent memory row: Oh My Pi's memory test of 100 task subagents at once, all on the main
# thread, each holding the Python kernel its first eval started
# (packages/coding-agent/test/subagent-memory.integration.test.ts), in the tree after `bun install`
# with the natives job's addon. One `bun test` of that file with PI_TEST_SUBAGENT_MEMORY_HELPERS=100
# (a PI_TEST_ name, which the test preload that bun reads there keeps), as ts.sh runs one: env -i
# with bun on PATH and a fresh HOME, stdin /dev/null, under a time bound. The test gives itself its
# own timeout, which bun's default does not cut short. One unit; sc.py
# subagent-memory judges the test's result record itself, with bun's exit and summary and this
# script's sweep of the run's processes, which runs before the result is written.
# SC_SUBAGENT_MEMORY_PLANT (parent, kernel, rss or other) first puts one of the test's controls in the
# tree (sc.py subagent-memory-plant), for a run of its controls; SC_SUBAGENT_MEMORY_SWEEP_FAIL makes the
# sweep report an error, for a run of its own control; no input of sami-checks.yml sets either. The
# verdicts are the summary's: this script ends 0 once it wrote the result, unless the sweep failed.
set -uo pipefail
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
logs=$SC/res/logs
mkdir -p "$logs"
unit=packages/coding-agent/test/subagent-memory.integration.test.ts
bun=$(command -v bun)
if [ -n "${SC_SUBAGENT_MEMORY_PLANT:-}" ]; then
	python3 "$tool/sc.py" subagent-memory-plant "$SC_SUBAGENT_MEMORY_PLANT" "$SC_TREE" || exit 1
fi
echo "PYTHON $(command -v python3) $(python3 --version 2>&1)"
home=$(mktemp -d)
run=
# The sweep's boundary: the start time of a process started before the run, so every process of the
# run is born at it or after.
born=$(python3 -c 'text = open("/proc/self/stat").read(); print(text[text.rindex(")") + 2:].split(" ")[19])')
swept=
# INT or TERM goes to the test's timeout (by its job, so never to a pid bash has reaped), which passes
# it on to its process group: bun and the CLI. The EXIT trap then sweeps what is left of the run.
stop() {
	if [ -n "$run" ]; then
		kill -s "$1" %1 2>/dev/null
		wait "$run"
	fi
	exit "$2"
}
# Ends what is left of the run, by the test's own teardown's rules: a process is the run's when its
# environment holds an entry equal, byte for byte, to TMPDIR=<this home> (bun's) or to a run marker the
# test printed under this home (its CLI's, kernels' and controls'); no HOME and no command line count.
# Each process of this user is opened as a pidfd, and its stat and environ are read after that; one born
# before the run is passed over before its environ is read, and each marked one is killed through its
# pidfd and waited on, round after round until a round finds none. Any error but a vanished process
# (ENOENT, ESRCH), and any process still running at the bound, fails the sweep (exit 1). It counts as
# done only once it has run to its end, so that a signal during it leaves the EXIT trap to sweep again.
sweep() {
	python3 - "$home" "$born" "$logs/subagent-memory.log" >"$logs/subagent-memory-sweep.log" 2>&1 <<'EOF'
import errno, os, re, select, signal, sys, time
home, born, log = sys.argv[1], int(sys.argv[2]), sys.argv[3]
home_marker = b'TMPDIR=' + os.fsencode(home)
markers = {home_marker}
try:
    with open(log, 'rb') as f:
        for line in f:
            m = re.match(rb'subagent memory: run marker (TMPDIR=[^\n]*)\n?$', line)
            if m and m.group(1).startswith(home_marker + b'/'):
                markers.add(m.group(1))
except OSError:
    pass
uid, me = os.getuid(), os.getpid()
VANISHED = (errno.ENOENT, errno.ESRCH)
deadline = time.monotonic() + 20
done, failed, problems, rounds, ended = set(), set(), [], [], 0
if os.environ.get('SC_SUBAGENT_MEMORY_SWEEP_FAIL'):
    problems.append('injected (SC_SUBAGENT_MEMORY_SWEEP_FAIL)')
def read(pid, what):
    with open(f'/proc/{pid}/{what}', 'rb') as f:
        return f.read()
while True:
    waiting, found = {}, 0
    for name in os.listdir('/proc'):
        if not name.isdigit() or int(name) == me or int(name) in failed:
            continue
        pid = int(name)
        try:
            if os.stat(f'/proc/{pid}').st_uid != uid:
                continue
            fd = os.pidfd_open(pid)
        except OSError as e:
            if e.errno not in VANISHED:
                problems.append(f'{pid}: {e}')
                failed.add(pid)
            continue
        kept = False
        try:
            # Bytes: a process name, which the stat holds, need not be UTF-8.
            data = read(pid, 'stat')
            fields = data[data.rindex(b')') + 2:].split(b' ')
            start = int(fields[19])
            if start >= born and fields[0] not in (b'Z', b'X') and (pid, start) not in done:
                if markers & set(read(pid, 'environ').split(b'\0')):
                    found += 1
                    done.add((pid, start))
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                    waiting[fd] = pid
                    kept = True
        except OSError as e:
            if e.errno not in VANISHED:
                problems.append(f'{pid}: {e}')
                failed.add(pid)
        finally:
            if not kept:
                os.close(fd)
    rounds.append(found)
    while waiting and time.monotonic() < deadline:
        for fd in select.select(list(waiting), [], [], max(0, deadline - time.monotonic()))[0]:
            waiting.pop(fd)
            os.close(fd)
            ended += 1
    if waiting:
        problems += [f'{pid}: still running at the bound' for pid in waiting.values()]
        break
    if found == 0:
        break
    if time.monotonic() >= deadline:
        problems.append('marked processes still appeared at the bound')
        break
names = ', '.join(sorted(marker.decode(errors='replace') for marker in markers))
print(f'SUBAGENT-MEMORY sweep: markers {names}; rounds finding {", ".join(map(str, rounds))}; {ended} ended')
for problem in problems:
    print(f'SUBAGENT-MEMORY sweep: error: {problem}')
sys.exit(1 if problems else 0)
EOF
	local status=$?
	swept=1
	cat "$logs/subagent-memory-sweep.log"
	return "$status"
}
leave() {
	local status=$?
	if [ -z "$swept" ]; then
		sweep || [ "$status" != 0 ] || status=1
	fi
	rm -rf -- "$home"
	exit "$status"
}
trap leave EXIT
trap 'stop INT 130' INT
trap 'stop TERM 143' TERM
s=$(date +%s)
# .log, not .json: the summary loads every .json under the results as a unit's result. In the
# background, so that a trap runs while it runs. TMPDIR puts the test's own home, and so its CLI's and
# kernels', under the run's home.
(cd "$SC_TREE/packages/coding-agent" && exec timeout -k 10 2400 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
	TMPDIR="$home" PI_TEST_SUBAGENT_MEMORY_HELPERS=100 "$bun" test --no-env-file "./${unit#packages/coding-agent/}" < /dev/null) \
	> "$logs/subagent-memory.log" 2>&1 &
run=$!
wait "$run"
rc=$?
secs=$(($(date +%s) - s))
sweep
sweep_rc=$?
python3 "$tool/sc.py" subagent-memory "$unit" "$logs/subagent-memory.log" "$rc" "$secs" "$sweep_rc" \
	"$logs/subagent-memory-sweep.log" > "$SC/res/subagent-memory.json"
echo "SUBAGENT-MEMORY exit=$rc ${secs}s sweep=$sweep_rc"
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["status"], r["note"]); [print("  FAIL", f) for f in r["failures"]]' "$SC/res/subagent-memory.json"
echo "--- what the test printed:"
grep '^subagent memory: ' "$logs/subagent-memory.log"
echo "--- bun's last 40 lines:"
tail -n 40 "$logs/subagent-memory.log"
[ "$sweep_rc" = 0 ]
