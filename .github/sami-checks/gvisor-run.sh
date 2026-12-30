#!/usr/bin/env bash
# Inside a gVisor job's runsc container (gvisor.sh starts it), as root: one gVisor job's tests as
# WHO, run the way set.sh and nextest.sh run them on a host, with the same environment. As uid 1000
# the run starts with setpriv, so timeout, the bound runner, nextest and the test binary are all
# uid 1000's processes (the gate kit's launcher: under root's timeout, a uid 1000 test's
# `kill -0 $PPID` gets EPERM).
#   gvisor-run.sh WHO PART SHARD
#   - set: shard SHARD (1..SC_GV_SET_SHARDS) of the pi-shell test binaries (sc.py shard, set.sh's
#     weights), each in a libtest process of its own at --test-threads=4 under the hang bound
#     SC_BIN_BOUND, each test under the bound the tree's .config/nextest.toml gives it
#     (.github/sami/libtest-bound.py, set.sh's rule), with each passing test's output
#     (--show-output) so sc.py sees a test that skipped itself; the lib binary's run is also the
#     row gv-lib4-WHO.
#   - builtins: pi-builtins under nextest's default profile and the tree's .config/nextest.toml,
#     from the archive's metadata (no extraction: the archive is mounted read-only); the tests
#     SC_FOLDED names run in a second pass where names fold (nextest.sh's rule), when they do here.
# When a test that known-failures.txt lists `flaky: ` fails, the whole unit runs again in the same
# shape (the same binary or filter and passes, the same threads, the same user, gVisor), at most
# twice, while such a test has not passed: set.sh's and nextest.sh's rule.
# Each run of a unit, each retry too, gets a new, empty directory for its absence records
# (SC_ABSENT_DIR: a test whose run-time probe finds a capability missing writes its line there,
# pi_shell::testkit::absent), which sc.py reads beside the run's report (--absent).
# Writes /sc/res/<unit>.json (sc.py's result), /sc/res/logs/ and /sc/res/absent/.
set -uo pipefail
who=$1 part=$2 shard=$3
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
# known-failures.txt is the tested commit's (the tree's), the list the summary reads: a `flaky: `
# entry of that commit retries its unit here, and an entry only the dispatch branch has does not.
known=$SC_TREE/.github/sami-checks/known-failures.txt
per_test=$GITHUB_WORKSPACE/tool/.github/sami/libtest-bound.py
res=/sc/res
mkdir -p "$res/logs"
b=$(dmesg 2>&1)
case "${b%%$'\n'*}" in
	*"Starting gVisor"*) ;;
	*) echo "::error title=gVisor job::not in gVisor: '${b%%$'\n'*}'"; exit 1 ;;
esac
case $who in
	uid1000) as=(setpriv --reuid=1000 --regid=1000 --clear-groups) user=runner ;;
	root) as=() user=root ;;
	*) echo "::error::WHO is uid1000 or root, not '$who'"; exit 1 ;;
esac
home=/scratch/home-$who tmp=/scratch/tmp-$who fold=/scratch/fold/tmp-$who
mkdir -p "$home" "$tmp"
[ "$who" = uid1000 ] && chown 1000:1000 "$home" "$tmp"
# Every directory above the workspace open to every user to search, as host.sh opens the host's.
# The image's /home/runner (useradd -m) is 0750 and uid 1000's. Root's capabilities reach a file
# only in a user namespace where the file's owner is mapped, so root in a namespace of its own
# (`unshare --user --map-root-user`, where process_shell and zsh_mod_watch start their shells)
# could not search /home/runner, and its exec of a test binary failed with "Permission denied"
# (run 52430404607). The REACH line names each directory above obash, its mode and its owner, and
# whether WHO, as root of a user namespace of its own, runs obash there. The probe execs obash
# itself (python3's os.execv) under a time bound, and reads "reaches" only when it exits 0 and
# prints the feature list obash answers `--supported` with (its own flag, which no other shell
# has; a JSON array holding "job-control"). A version line proved too little: a GNU bash placed
# at this path answers `--version` with one, so the reading passed for any bash, not for the
# obash this build made. A file this user can stat, and can even see as executable, may
# still fail to run (a file whose interpreter is missing exits 127). `timeout` alone did not say
# so, because its execvp falls back to /bin/sh where execve gives ENOEXEC, so an empty mode-0755
# obash exited 0 through that shell and read "reaches"; and a program that ignores TERM held the
# probe past its 20 seconds, which the -k kill now ends. A namespace this host refuses is no
# reading of the path at all, so the line then reads UNKNOWN and the row stops here.
d=$GITHUB_WORKSPACE
while [ "$d" != / ]; do
	chmod o+x "$d" || { echo "::error::cannot open $d to every user"; exit 1; }
	d=$(dirname "$d")
done
bin=$CARGO_TARGET_DIR/debug/obash d=$CARGO_TARGET_DIR/debug dirs=
while [ "$d" != / ]; do dirs="$(stat -c '%a %u:%g %n' "$d")${dirs:+; $dirs}" d=$(dirname "$d"); done
# The probe (reach-probe.py beside this script, the same text as the platform-checks leg's) opens
# the binary once without following a link, hashes that one descriptor and runs it through
# /proc/self/fd, so the digest it reports is the digest of what ran. It reads "reaches" only when
# the file is the one this row recorded before it ran anything (sha256) and its answer to obash's
# own --supported flag decodes whole, as JSON, into a list of feature names holding job-control.
# Weaker readings each let something else through: a version line is printed by any bash, and a
# text match on the list accepted partial output, malformed output and another program printing
# the same list.
probe=$(cd "$(dirname "$0")" && pwd)/reach-probe.py
built=$(sha256sum "$bin" | cut -d' ' -f1)
ns=$("${as[@]}" unshare --user --map-root-user python3 "$probe" "$bin" "$built" 2>&1 | tr '\n' ' ')
case $ns in
	"reaches "* | "does not reach "*) echo "REACH $who: root of a user namespace $ns; directories: $dirs" ;;
	*)
		echo "REACH $who: UNKNOWN, no user namespace to read the path in: $ns; directories: $dirs"
		echo "::error::the REACH probe could not make a user namespace: $ns"
		exit 1
		;;
esac
# The sticky-directory FIFO (host.sh's): mode 0666, uid 65534, in a 1777 directory of root's. The
# test that opens it reads fs.protected_fifos first, which gVisor does not have, so it checks nothing
# here (known-failures.txt lists its skip for the gVisor rows).
fifo=/scratch/sticky/report.txt
if ! { install -d -o root -g root -m 1777 "$(dirname "$fifo")" && mkfifo -m 0666 "$fifo" && chown 65534:65534 "$fifo"; }; then
	echo "::error::the sticky FIFO $fifo was not made"
	exit 1
fi
# The tests' environment: set.sh's and nextest.sh's, with this user's home and temporary directory,
# and gvisor for PI_VFS_TEST_KERNEL, the kernel the tests run on: this script has read gVisor's own
# banner in dmesg above, so runsc runs them, whatever uname says.
envv=(HOME="$home" USER="$user" LOGNAME="$user" PATH="$SC_TEST_PATH" RUST_BACKTRACE=1 RSYNC_REFERENCE_REQUIRED=1
	PI_TEST_STICKY_FIFO="$fifo" PI_VFS_TEST_KERNEL=gvisor)
pf=$(cat /proc/sys/fs/protected_fifos 2>&1) || true
echo "GVISOR $who $part $shard: uid=$("${as[@]}" id -u) kernel=$(uname -r) cpus=$(nproc) fs.protected_fifos=[$pf] [${b%%$'\n'*}]"
# new_absent NAME: sets `absent` to a new, empty directory of absence records for one run of a unit,
# WHO's to write. One it cannot make is a path that is not there, which sc.py reads UNKNOWN.
mkdir -p "$res/absent"
new_absent() {
	absent=$res/absent/$1
	if ! { mkdir "$absent" && { [ "$who" != uid1000 ] || chown 1000:1000 "$absent"; }; }; then
		echo "::error::the absence records $absent were not made"
		absent=$res/absent/$1.not-made
	fi
}

if [ "$part" = set ]; then
	# run_bin LOG TIMEOUT ARGS...: $bin as WHO in the tests' environment, its absence records in $absent.
	run_bin() {
		local out=$1 bound=$2
		shift 2
		(cd "$SC_TREE/crates/pi-shell" && "${as[@]}" env -i "${envv[@]}" SC_ABSENT_DIR="$absent" TMPDIR="$tmp" CARGO_PKG_NAME=pi-shell \
			CARGO_MANIFEST_DIR="$SC_TREE/crates/pi-shell" \
			timeout --verbose -k 10 "$bound" python3 "$per_test" --nextest-config "$SC_TREE/.config/nextest.toml" \
			--package pi-shell -- "$bin" -Z unstable-options --format json --report-time --show-output "$@") > "$out" 2>&1 < /dev/null
	}
	threads=(--test-threads=4)
	python3 "$tool/sc.py" shard "$who" "$shard" "$SC_GV_SET_SHARDS" /sc/meta/binaries-metadata.json "$tool/pi-shell-seconds.txt" > /scratch/shard.tsv ||
		{ echo "::error::sc.py shard failed"; exit 1; }
	echo "SHARD $who $shard: $(wc -l < /scratch/shard.tsv) binaries: $(cut -f1 /scratch/shard.tsv | tr '\n' ' ')"
	n=0
	while IFS=$'\t' read -r ident bin; do
		n=$((n + 1))
		safe=$(printf '%s' "$ident" | tr -c 'A-Za-z0-9_.-' '_')
		log=$res/logs/$safe.log
		if [ ! -x "$bin" ]; then
			echo "{\"row\": \"gv-set-$who\", \"unit\": \"$ident\", \"who\": \"$who\", \"status\": \"UNKNOWN\", \"exit\": \"-\", \"seconds\": 0, \"passed\": 0, \"failed\": 0, \"ignored\": 0, \"self_skipped\": [], \"failures\": [], \"tests\": [], \"note\": \"the archive has no executable at $bin\"}" > "$res/$safe.json"
			continue
		fi
		new_absent "$safe"
		ran=$absent
		s=$(date +%s.%N)
		run_bin "$log" "$SC_BIN_BOUND" "${threads[@]}"
		rc=$?
		secs=$(python3 -c "import time; print(f'{time.time() - $s:.1f}')")
		python3 "$tool/sc.py" libtest "$log" "$rc" "$secs" "gv-set-$who" "$ident" "$who" --absent "$ran" > "$res/$safe.json"
		echo "BIN $ident $who exit=$rc ${secs}s $(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["status"], "passed", r["passed"], "failed", r["failed"], r["note"])' "$res/$safe.json")"
		flaky_read=$(python3 "$tool/sc.py" flaky-failed "$res/$safe.json" "$known") || { echo "::error::sc.py flaky-failed could not read $known (above), so which failures of $ident to retry is not known"; exit 1; }
		mapfile -t flaky < <(printf '%s' "$flaky_read")
		for try in 1 2; do
			[ "${#flaky[@]}" -gt 0 ] || break
			rlog=$res/logs/$safe.retry$try.log
			new_absent "$safe.retry$try"
			run_bin "$rlog" "$SC_BIN_BOUND" "${threads[@]}"
			left=()
			for t in "${flaky[@]}"; do
				got=$(python3 "$tool/sc.py" retried "$res/$safe.json" "$t" "$rlog" "the binary again, ${threads[*]}, as $who, gVisor runsc" --absent "$absent")
				echo "RETRY $ident $who $t: try $try of 2 (the whole binary): $got"
				[ "$got" = pass ] || left+=("$t")
			done
			flaky=(${left[@]+"${left[@]}"})
		done
		if [ "$ident" = pi-shell ]; then
			python3 "$tool/sc.py" libtest "$log" "$rc" "$secs" "gv-lib4-$who" "$ident" "$who" --absent "$ran" > "$res/gv-lib4.json"
			# The control of the host's map limit (gvisor-host.sh): the orphan_jobs module at 4 threads
			# died of SIGSEGV under the runner's default vm.max_map_count, and must pass here, with each
			# of its tests by name (sc.py ORPHAN_CONTROL_TESTS; a filter that selects nothing is UNKNOWN).
			olog=$res/logs/gv-orphan.log
			s=$(date +%s.%N)
			new_absent gv-orphan
			run_bin "$olog" 600 --test-threads=4 testkit::suites::orphan_jobs
			orc=$?
			osecs=$(python3 -c "import time; print(f'{time.time() - $s:.1f}')")
			python3 "$tool/sc.py" gv-control "$olog" "$orc" "$osecs" "gv-orphan-$who" testkit::suites::orphan_jobs "$who" --absent "$absent" > "$res/gv-orphan.json"
			echo "CONTROL orphan_jobs $who exit=$orc ${osecs}s $(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["status"], "passed", r["passed"], "failed", r["failed"], r["note"])' "$res/gv-orphan.json")"
		fi
	done < /scratch/shard.tsv
	echo "SHARD $who $shard done: $n binaries"
	exit 0
fi

[ "$part" = builtins ] || { echo "::error::PART is set or builtins, not '$part'"; exit 1; }
cfg=/scratch/nextest-tool.toml
cat > "$cfg" << 'EOF'
# sami-checks adds only a JUnit report to the tree's default profile; it keeps each passing
# test's output, so sc.py nextest can see a test that skipped itself.
[profile.default.junit]
path = "junit.xml"
store-success-output = true
store-failure-output = true
EOF
junits=("$SC_TREE/target/nextest/default/junit.xml" "$CARGO_TARGET_DIR/nextest/default/junit.xml")
log=$res/logs/gv-builtins-$who.log
junit=$res/logs/gv-builtins-$who.junit.xml
: > "$log"
# pass TMPDIR FILTERSET JUNIT: one nextest run as WHO, its absence records in $absent; returns its exit code.
pass() {
	# Only this attempt's own report is the unit's evidence (nextest.sh's rule): the copy an earlier
	# attempt left at JUNIT and the producer's reports below are removed before this one runs, and each
	# must then be absent, whatever its time; one still there stops the attempt before nextest runs, and
	# it reads UNKNOWN (`nothing`, sc.py ran-nothing). A pass that ran no test (exit 94 or 4) sets
	# `nothing` to its exit, and a path not cleared sets it to not-cleared over that exit (nextest.sh's
	# rule). A pass that runs adds its copy to `own` (unit()'s), the reports its attempt wrote.
	local p
	rm -f "$3" "${junits[@]}"
	for p in "$3" "${junits[@]}"; do
		if [ -e "$p" ] || [ -L "$p" ]; then
			echo "::error::gvisor-run.sh: $p is still there after its removal, so this attempt of gv-builtins-$who does not run; it reads UNKNOWN"
			echo "sami-checks: not cleared: $p" >> "$log"
			nothing=not-cleared
			return 1
		fi
	done
	# sc.py nextest names the filterset of a pass that ran no test (exit 94 or 4) from this line.
	echo "nextest filterset: $2" >> "$log"
	own+=("$3")
	rm -f "${junits[@]}"
	(cd "$SC_TREE" && "${as[@]}" env -i "${envv[@]}" SC_ABSENT_DIR="$absent" TMPDIR="$1" CARGO_TERM_COLOR=never \
		cargo-nextest nextest run --binaries-metadata /sc/meta/binaries-metadata.json --cargo-metadata /sc/meta/cargo-metadata.json \
		--workspace-remap "$SC_TREE" --target-dir-remap "$CARGO_TARGET_DIR" --tool-config-file "sami-checks:$cfg" \
		-E "$2" --no-fail-fast) >> "$log" 2>&1 < /dev/null
	local rc=$? j
	case $rc in
		94 | 4) nothing=${nothing:-$rc} ;;
	esac
	for j in "${junits[@]}"; do
		[ -f "$j" ] || continue
		cp "$j" "$3"
		break
	done
	return "$rc"
}
# Where names fold: the host's casefold ext4 (gvisor-host.sh), bind-mounted at /scratch/fold. Whether
# a casefold directory folds names inside the sandbox is gVisor's behaviour, so it is probed here as
# WHO; when it does not, the SC_FOLDED tests run in the plain pass and their skips are reported.
folds=no
# shellcheck disable=SC2016 # the inner sh expands $1
if [ -n "${SC_FOLDED:-}" ] && [ -d "$fold" ] &&
	"${as[@]}" sh -c ': > "$1/fold-probe" && [ -e "$1/FOLD-PROBE" ]; r=$?; rm -f "$1/fold-probe"; exit $r' sh "$fold"; then
	folds=yes
fi
echo "FOLD $who: names fold in $fold under gVisor: $folds (SC_FOLDED: ${SC_FOLDED:-none})"
# unit JUNIT: the unit's run, one pass or two where names fold (one directory of absence records); returns its exit.
unit() {
	local out=$1 rc rc1 rc2 c own=()
	nothing= # pass sets it: not-cleared, or the exit (94 or 4) of a pass that ran no test
	# Every attempt writes to one log: sc.py ran-nothing reads only this attempt's part (attempt_part).
	echo "sami-checks attempt: $out" >> "$log"
	if [ "$folds" = no ]; then
		pass "$tmp" 'package(pi-builtins)' "$out"
		return
	fi
	# The attempt's reports, the two passes' merged one and each pass's copy, are removed, and must then be
	# absent, before either pass runs (pass()'s rule): one still there would be read as this attempt's, and
	# found here it stops the attempt before nextest runs at all.
	rm -f "$out" "${out%.xml}.pass1.xml" "${out%.xml}.pass2.xml"
	for c in "$out" "${out%.xml}.pass1.xml" "${out%.xml}.pass2.xml"; do
		if [ -e "$c" ] || [ -L "$c" ]; then
			echo "::error::gvisor-run.sh: $c is still there after its removal, so this attempt of gv-builtins-$who does not run; it reads UNKNOWN"
			echo "sami-checks: not cleared: $c" >> "$log"
			nothing=not-cleared
			return 1
		fi
	done
	pass "$tmp" "package(pi-builtins) - ($SC_FOLDED)" "${out%.xml}.pass1.xml"
	rc1=$?
	# nextest.sh's rule: a pass 1 that did not run leaves the attempt no report of its own, and pass 2
	# does not run; after a pass 2 that did not run, pass 1's report alone is merged, and its failures stay.
	[ "$nothing" = not-cleared ] && return 1
	pass "$fold" "package(pi-builtins) & ($SC_FOLDED)" "${out%.xml}.pass2.xml"
	rc2=$?
	[ "$nothing" = not-cleared ] && nothing=later-pass-not-cleared
	# nextest.sh's rule: a pass that did not end normally (0 or 100) gives the unit its exit; else
	# 100 if either pass had a failure.
	rc=0
	for c in "$rc1" "$rc2"; do
		case $c in
			0) ;;
			100) [ "$rc" = 0 ] && rc=100 ;;
			*) rc=$c && break ;;
		esac
	done
	echo "PASSES gv-builtins-$who: exit $rc1 in $tmp, exit $rc2 in $fold"
	python3 "$tool/sc.py" junit-merge "$out" "${own[@]}" ||
		echo "::error::the two passes' JUnit reports do not merge; the unit reads UNKNOWN"
	return "$rc"
}
s=$(date +%s)
new_absent gv-builtins
unit "$junit"
rc=$?
ran0=${nothing:-$rc}
secs=$(($(date +%s) - s))
python3 "$tool/sc.py" nextest "$junit" "$rc" "$secs" "gv-builtins-$who" pi-builtins "$who" --absent "$absent" > "$res/gv-builtins.json"
flaky_read=$(python3 "$tool/sc.py" flaky-failed "$res/gv-builtins.json" "$known") || { echo "::error::sc.py flaky-failed could not read $known (above), so which failures of pi-builtins to retry is not known"; exit 1; }
mapfile -t flaky < <(printf '%s' "$flaky_read")
for try in 1 2; do
	# A run that did not run (not-cleared) was read from a report that is not its own: it chooses no retry,
	# and its failures go when it is read below (nextest.sh reads it before it chooses).
	[ "${#flaky[@]}" -gt 0 ] && [ "$ran0" != not-cleared ] || break
	rj=$res/logs/gv-builtins-$who.retry$try.xml
	new_absent "gv-builtins.retry$try"
	unit "$rj"
	rrc=$?
	# A retry that ran no test in a pass, or did not run: the unit reads UNKNOWN, and its report is not read.
	python3 "$tool/sc.py" ran-nothing "$res/gv-builtins.json" "$try" "${nothing:-$rrc}" "$log" "$rj" > /dev/null
	left=()
	for t in "${flaky[@]}"; do
		got=$(python3 "$tool/sc.py" retried "$res/gv-builtins.json" "$t" "$rj" "the unit again: nextest, nextest's threads ($(nproc) CPUs), as $who, gVisor runsc" --absent "$absent")
		echo "RETRY gv-builtins-$who $t: try $try of 2 (the whole unit): $got"
		[ "$got" = pass ] || left+=("$t")
	done
	flaky=(${left[@]+"${left[@]}"})
done
# A run that ran no test in a pass (exit 94 or 4), or did not run: the unit reads UNKNOWN, lends no pass,
# and no reader reads its report (read here, after its retries, as the result is final; nextest.sh reads
# it at once).
python3 "$tool/sc.py" ran-nothing "$res/gv-builtins.json" 0 "$ran0" "$log" "$junit" > /dev/null
echo "ROW gv-builtins-$who: nextest exit $rc in ${secs}s; $(grep -E '^ *Summary ' "$log" | tr -s ' \n' ' ')"
tail -n 40 "$log"
