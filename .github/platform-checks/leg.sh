#!/usr/bin/env bash
# One test leg: runs the archive of one tree, as the runner's user or as root, PC_COUNT
# repeats as one nextest stress run. Nothing is built here. Writes $PC/results: meta.env,
# list.json (the tests the filter selects, ignored ones included), junit.xml, list.log and
# run.log. Exits 0 when nextest ran; the verdict is the report job's.
set -uo pipefail
res=$PC/results
meta=$res/meta.env
mkdir -p "$res"
{
	echo "platform=$PC_PLATFORM"
	echo "tree=$PC_TREE"
	echo "who=$PC_WHO"
	echo "leg=$PC_LEG"
	# The run and attempt this leg ran in: the report reads a leg that names another, or none, as
	# UNKNOWN, never as the result of the attempt its job last ran in.
	echo "run_id=${GITHUB_RUN_ID:-}"
	echo "attempt=${GITHUB_RUN_ATTEMPT:-}"
	echo "offset=$PC_OFFSET"
	echo "count=$PC_COUNT"
	echo "image=${ImageOS:-?}/${ImageVersion:-?}"
	# The bash the tests compare with when they read PI_TEST_REAL_BASH (the host step sets it on macOS).
	echo "pi_test_real_bash=${PI_TEST_REAL_BASH:-unset}"
	if [ -n "${PI_TEST_REAL_BASH:-}" ]; then echo "pi_test_real_bash_version=$("$PI_TEST_REAL_BASH" --version | head -n 1)"; fi
} > "$meta"
fail() {
	echo "note=$*" >> "$meta"
	echo "::error::$*"
	exit 1
}

archive=$PC/archive/$PC_TREE.tar.zst
[ -s "$archive" ] || fail "no archive of $PC_TREE: its build failed or did not run"
nx=$(command -v cargo-nextest) || fail "cargo-nextest is not installed"
echo "nextest=$("$nx" nextest --version | head -n 1)" >> "$meta"

# PC_SLOW_PERIOD, PC_GRACE and PC_LEG_DEADLINE are for the tool's own controls (controls.sh).
cfg=$PC/platform-checks.toml
cat > "$cfg" << EOF
# The leg's own profile. The tree's .config/nextest.toml still applies, and its per-test
# overrides (threads-required, a longer slow-timeout) come before these settings.
[profile.platform-checks]
fail-fast = false
failure-output = "final"
success-output = "$([ "${PC_KEEP_SUCCESS_OUTPUT:-}" = true ] && echo final || echo never)"
retries = $PC_RETRIES
slow-timeout = { period = "${PC_SLOW_PERIOD:-60s}", terminate-after = $PC_TIMEOUT_MINUTES, grace-period = "${PC_GRACE:-10s}" }

[profile.platform-checks.junit]
path = "junit.xml"
store-success-output = $([ "${PC_KEEP_SUCCESS_OUTPUT:-}" = true ] && echo true || echo false)
store-failure-output = true
EOF

as_who() {
	if [ "$PC_WHO" = root ]; then
		sudo env "PATH=$PATH" HOME=/root USER=root LOGNAME=root RUST_BACKTRACE=1 "$@"
	else
		"$@"
	fi
}
if [ "$PC_WHO" = root ]; then
	echo "uid=$(sudo id -u)" >> "$meta"
else
	echo "uid=$(id -u 2> /dev/null || echo "$USERNAME")" >> "$meta"
fi

# The archive goes back where it was built ($PC/out/target), and the source at $PC/tree: the
# paths compiled into the test binaries hold.
common=(--archive-file "$archive" --extract-to "$PC/out" --extract-overwrite
	--workspace-remap "$PC/tree" --tool-config-file "platform-checks:$cfg" --profile platform-checks
	-E "$PC_FILTER")
as_who "$nx" nextest list "${common[@]}" --run-ignored all --message-format json > "$res/list.json" 2> "$res/list.log"
rc=$?
echo "list_exit=$rc" >> "$meta"
[ "$rc" = 0 ] || fail "nextest list failed (exit $rc): a bad filter, or an archive this runner cannot run"
[ -d "$CARGO_TARGET_DIR/debug" ] || fail "the archive did not extract to $CARGO_TARGET_DIR"

# Every directory above the leg's paths open to every user to search, as the sami-checks host
# rows' host.sh opens a host's. GitHub's /home/runner is 0750 and the runner user's, and $PC
# and the tree sit under it. Root's capabilities reach a file only in a user namespace where
# that file's owner is mapped, so root in a namespace of its own (`unshare --user
# --map-root-user`, where pi-shell's process_shell and zsh_mod_watch start their shells) could
# not search /home/runner, and its exec of a test binary read "Permission denied" on every
# ubuntu root leg (run 52429026533). The REACH line names each directory above the test
# binaries with its mode and owner, and whether this leg's user, as root of a user namespace of
# its own, reaches them. skip_path_open is this fix's control: the loop then stops below the
# runner's home, which leaves the root legs failing the same way.
if [ "${RUNNER_OS:-}" = Linux ]; then
	stop=/
	[ "${PC_SKIP_PATH_OPEN:-}" = true ] && stop=$HOME
	d=$CARGO_TARGET_DIR
	while [ "$d" != "$stop" ] && [ "$d" != / ]; do
		sudo chmod o+x "$d" || fail "cannot open $d to every user"
		d=$(dirname "$d")
	done
	# The probe (reach-probe.py beside this script, the same text as the gVisor rows') opens the
	# binary once without following a link, copies it into a sealed memfd and runs that copy
	# (execveat, else /proc/<pid>/fd/N, never the path), so the digest it reports, taken from the
	# sealed bytes, is the digest of what ran; where the kernel refuses that, it runs the file's
	# own descriptor between two fstat samples and two hashes, and the line says so. It reads "reaches" only
	# when the file is the one this job recorded after the build (sha256) and its answer to
	# obash's own --supported flag decodes whole, as JSON, into a list of feature names holding
	# job-control. Weaker readings each let something else through: a version line is printed by
	# any bash, and a text match on the list accepted partial output, malformed output and
	# another program printing the same list. A file this user can stat, and can even see as
	# executable, may still fail to run (a file whose interpreter is missing exits 127);
	# `timeout` alone did not say so, because its execvp falls back to /bin/sh where execve gives
	# ENOEXEC, so an empty mode-0755 obash exited 0 through that shell and read "reaches". The
	# probe's own bound (20 s, held until the child is reaped) ends a program that ignores TERM. Anything else is no reading of the path
	# and reads UNKNOWN: an archive of another crate carries no obash, and GitHub's runner user
	# cannot write /proc/self/uid_map, so the user legs read UNKNOWN there. A leg that selected
	# a test needing such a namespace does not pass on that reading: pc.py (NAMESPACE_TESTS)
	# reads this reach= line back out of meta.env and reads the leg UNKNOWN, and each test it
	# covers UNKNOWN too, rather than count the early returns of those tests as passes. A leg
	# that selected none of them is not failed for the probe.
	bin=$CARGO_TARGET_DIR/debug/obash
	d=$CARGO_TARGET_DIR/debug dirs=
	while [ "$d" != / ]; do dirs="$(stat -c '%a %u:%g %n' "$d")${dirs:+; $dirs}" d=$(dirname "$d"); done
	if [ -e "$bin" ]; then
		# The digest comes from the build job, through build.env in the archive this leg
		# chose (choose_archive moves the record beside the archive): hashing the probed path
		# here would compare the file with itself. A record that is missing, or that carries
		# no digest, leaves it empty, and the probe then reads "no expected digest" and the
		# tests needing the namespace read UNKNOWN. Nothing is hashed in this script, so a
		# FIFO at the path cannot block it either.
		built=$(sed -n 's/^obash_sha256=//p' "$PC/archive/build.env" 2> /dev/null | tail -n 1)
		case $built in *[!0-9a-f]* | "") built= ;; esac
		[ "${#built}" -eq 64 ] || built=
		echo "obash_sha256=$built" >> "$meta"
		probe=$(cd "$(dirname "$0")" && pwd)/reach-probe.py
		ns=$(as_who unshare --user --map-root-user python3 "$probe" "$bin" "$built" 2>&1 | tr '\n' ' ')
	else
		ns="no obash in this archive"
	fi
	case $ns in "reaches "* | "does not reach "*) ;; *) ns="UNKNOWN, the probe did not run: $ns" ;; esac
	# The digest the build recorded is named here too, also where the probe never ran (GitHub's
	# user legs): the job log then shows the record reached this leg.
	echo "REACH $PC_WHO: root of a user namespace $ns; the build recorded [${built:-none}]; directories: $dirs"
	echo "reach=$ns" >> "$meta"
fi

stress=()
[ "$PC_COUNT" -gt 1 ] && stress=(--stress-count "$PC_COUNT")
# nextest writes its store under the workspace root, which --workspace-remap made $PC/tree.
junit=$PC/tree/target/nextest/platform-checks/junit.xml
as_who rm -f "$junit"
# The leg's deadline. nextest's global-timeout restarts with each stress repeat, so it cannot
# bound a leg: a watchdog sends nextest SIGTERM 325 minutes in, and nextest stops its tests and
# still writes its JUnit report before the job's limit (345 minutes) would kill it. (On
# Windows the signal ends nextest at once, with no report; the leg then reads UNKNOWN.) The 20
# minutes between them also hold the steps before this one, the archive's download (at most two
# 5-minute tries, platform-checks-platform.yml) and its zstd -t (at most 2 minutes, pc.py
# ZSTD_SECONDS) included, and the upload after it.
fired=$PC/deadline-fired
rm -f "$fired"
s=$(date +%s)
(
	if [ "$PC_WHO" = root ]; then
		exec sudo env "PATH=$PATH" HOME=/root USER=root LOGNAME=root RUST_BACKTRACE=1 \
			"$nx" nextest run "${common[@]}" ${stress[@]+"${stress[@]}"} --no-fail-fast --no-tests=pass
	fi
	exec "$nx" nextest run "${common[@]}" ${stress[@]+"${stress[@]}"} --no-fail-fast --no-tests=pass
) > "$res/run.log" 2>&1 &
pid=$!
(
	sleep "${PC_LEG_DEADLINE:-19500}" &
	nap=$!
	# Called off when nextest ends first: stop the sleep too.
	trap 'kill "$nap"; exit 0' TERM
	wait "$nap"
	touch "$fired"
	if [ "$PC_WHO" = root ]; then sudo kill -TERM "$pid"; else kill -TERM "$pid"; fi
) > /dev/null 2>&1 &
dog=$!
wait "$pid"
rc=$?
kill "$dog" 2> /dev/null
{
	echo "run_exit=$rc"
	echo "run_seconds=$(($(date +%s) - s))"
} >> "$meta"
if [ -f "$junit" ]; then
	as_who cat "$junit" > "$res/junit.xml"
else
	echo "note=nextest wrote no JUnit report (exit $rc)" >> "$meta"
fi
# A run the deadline ended: the tests it stopped read as failed in the report.
if [ -f "$fired" ]; then
	echo "cancelled=deadline" >> "$meta"
fi
echo "RUN $PC_TREE $PC_WHO leg $PC_LEG: nextest exit $rc in $(($(date +%s) - s)) s; $("$PY" "$GITHUB_WORKSPACE/.github/platform-checks/pc.py" brief "$res/junit.xml")"
exit 0
