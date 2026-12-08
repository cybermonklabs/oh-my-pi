#!/usr/bin/env bash
# The TypeScript rows, in the tree after `bun install` with the natives job's addon in
# packages/natives/native (the only addon a workspace load reads). Each `bun test` runs as the gate
# kit ran it (kit-tsx driver.sh): env -i with bun on PATH and a fresh HOME, stdin /dev/null, a JUnit
# report; sc.py bun reads it with bun's own summary line. When a test that known-failures.txt names
# `flaky: ` fails, the unit's whole `bun test` runs again (the same files, flags and order), at most
# twice, while such a test has not passed; the summary reads its failure KNOWN only when it passed in
# such a retry.
#   ts.sh small           the suites sc.py's TS_SMALL lists, one after another
#   ts.sh ca SHARD        coding-agent --isolate, the files whose index (sorted) mod N is SHARD - 1
#   ts.sh checkts         bun run check:ts
#   ts.sh a1prime both    INFRA-8093's A1-prime browser diagnostic (no row reads it): both arms, in one run
# The verdicts are the summary's: this script ends 0 once every unit wrote its result.
set -uo pipefail
mode=$1
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
bun=$(command -v bun)
mkdir -p "$SC/res/logs"
# The Chrome the browser tests launch: the pinned Chrome for Testing (bun.sh chrome), when set.
chrome_env=()
[ -n "${PUPPETEER_EXECUTABLE_PATH:-}" ] && chrome_env=(PUPPETEER_EXECUTABLE_PATH="$PUPPETEER_EXECUTABLE_PATH")
# The per-test timeout the tree's own runner gives `bun test`: scripts/ci-test-ts.ts (testTimeoutMs,
# applyChunkBudget) passes --timeout=OMP_TEST_TIMEOUT seconds, 30 when unset, and the tree's
# .github/workflows/ci.yml sets OMP_TEST_TIMEOUT for its whole run (120 at 509a2d77). bun's own
# default, 5 s, applies to hooks too: browser-interactions.test.ts's browser launch hook timed out
# under it (run 45336629027). The value is read from the tree under test, and its tests see it too.
omp_timeout=$(sed -n 's/^ *OMP_TEST_TIMEOUT: *"\{0,1\}\([0-9][0-9]*\)"\{0,1\} *$/\1/p' "$SC_TREE/.github/workflows/ci.yml" | head -n 1)
omp_timeout=${omp_timeout:-30}
echo "TIMEOUT bun test --timeout=$((omp_timeout * 1000)) (OMP_TEST_TIMEOUT=$omp_timeout, the tree's ci.yml or its runner's default)"

one() { # <row> <unit> <dir> <bound seconds> <bun test args...>
	local row=$1 unit=$2 dir=$3 bound=$4 safe log junit s rc secs try rj t got
	shift 4
	safe=$(printf '%s' "$row-$unit" | tr -c 'A-Za-z0-9_.-' '_')
	log=$SC/res/logs/$safe.log
	junit=$SC/res/logs/$safe.junit.xml
	s=$(date +%s)
	bunrun "$dir" "$bound" "$junit" "$log" "$@"
	rc=$?
	secs=$(($(date +%s) - s))
	python3 "$tool/sc.py" bun "$junit" "$log" "$rc" "$secs" "$row" "$unit" > "$SC/res/$safe.json"
	echo "BUN $row $unit exit=$rc ${secs}s $(grep -E '^Ran [0-9]+ tests? across' "$log" | tail -n 1)"
	grep -E '^\(fail\)' "$log" | head -n 40 || true
	local flaky left
	mapfile -t flaky < <(python3 "$tool/sc.py" flaky-failed "$SC/res/$safe.json" "$tool/known-failures.txt")
	for try in 1 2; do
		[ "${#flaky[@]}" -gt 0 ] || break
		rj=$SC/res/logs/$safe.retry$try.xml
		bunrun "$dir" "$bound" "$rj" "$SC/res/logs/$safe.retry$try.log" "$@"
		left=()
		for t in "${flaky[@]}"; do
			got=$(python3 "$tool/sc.py" retried "$SC/res/$safe.json" "$t" "$rj" "the unit again: bun test, its $# arguments")
			echo "RETRY $row $unit $t: try $try of 2 (the whole unit): $got"
			[ "$got" = pass ] || left+=("$t")
		done
		flaky=(${left[@]+"${left[@]}"})
	done
}

bunrun() { # <dir> <bound seconds> <JUnit report> <log> <bun test args...>: one `bun test`; returns its exit
	local dir=$1 bound=$2 junit=$3 log=$4 home rc
	shift 4
	home=$(mktemp -d)
	(cd "$SC_TREE/$dir" && timeout -k 10 "$bound" env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
		OMP_TEST_TIMEOUT="$omp_timeout" ${chrome_env[@]+"${chrome_env[@]}"} \
		"$bun" test --timeout="$((omp_timeout * 1000))" --reporter=junit --reporter-outfile="$junit" "$@" < /dev/null) > "$log" 2>&1
	rc=$?
	rm -rf "${home:?}"
	return "$rc"
}

case $mode in
a1prime)
	# The files of a1prime-cases.json (the six that hold the 22 G1/G2 cases), per arm, run by bunrun as
	# `ts.sh ca` runs a shard (env -i, a fresh HOME, the tree's --timeout, a JUnit report, --isolate), in
	# two `bun test` runs: the observed run, every file but role-ax, with one flag more, --preload of the
	# launch observer (a1prime-observer.ts, copied into the arm's directory, where it writes
	# observer.jsonl); and the unobserved run, browser-role-ax.test.ts alone with the same flags and
	# binary and no preload, because a preload would load puppeteer-core before role-ax's product path
	# imports it under an overridden process.cwd().
	# The arms differ only in PUPPETEER_EXECUTABLE_PATH: pinned, the Chrome for Testing bun.sh chrome
	# installed; runner, the runner's own google-chrome as webmcp-probe takes it (command -v). Both arms
	# run here, in this one invocation: an arm is never run alone or repeated by dispatching again.
	# a1prime-host.sh records the host, read-only, before the arms and after each; a1prime.py reads it
	# all into $SC/a1prime/reading.md.
	# Proposed arithmetic ceiling: 2*(1200+600) + four 10 s kill delays = 3640 s. A 3900 s
	# step leaves 260 s for unmeasured overhead; the existing Tests step/retries can still exhaust
	# the 5400 s leg. Passing-browser durations are unmeasured. timeout does not prove detached
	# Chrome descendants exited; no broad killing or automatic repeat is performed here.
	# Exit 124/137 stops later diagnostic Bun invocations, not evidence capture; neither proves a cause
	# or descendant exit. The read-only witness samples only launch-recorded pids, without killing any.
	out=$SC/a1prime
	case ${2:-} in
	both) arms=(pinned runner) ;;
	*)
		echo "usage: ts.sh a1prime both (one dispatch runs both arms; no arm runs alone)" >&2
		exit 2
		;;
	esac
	mkdir -p "$out"
	python3 "$tool/a1prime.py" selftest > "$out/selftest.txt" 2>&1 || {
		cat "$out/selftest.txt"
		echo "::error title=A1-prime::the reader's controls failed (a1prime.py selftest)"
		exit 1
	}
	mapfile -t observed < <(python3 "$tool/a1prime.py" files "$tool/a1prime-cases.json" observed)
	mapfile -t unobserved < <(python3 "$tool/a1prime.py" files "$tool/a1prime-cases.json" unobserved)
	pinned=${PUPPETEER_EXECUTABLE_PATH:-}
	runner=$(command -v google-chrome || true)
	commit=$(git -C "$SC_TREE" rev-parse HEAD)
	bash "$tool/a1prime-host.sh" "$out" before "$pinned" "$runner"
	stopped_after_timeout=false
	for arm in "${arms[@]}"; do
		exe=$pinned
		[ "$arm" = runner ] && exe=$runner
		mkdir -p "$out/$arm"
		cp "$tool/a1prime-observer.ts" "$out/$arm/observer.ts"
		chrome_env=(PUPPETEER_EXECUTABLE_PATH="$exe")
		up0=$(cut -d' ' -f1 /proc/uptime)
		s=$(date +%s)
		if [ "$stopped_after_timeout" = true ]; then
			rc=stopped-after-timeout rc_ax=stopped-after-timeout secs=0 secs_ax=0 upmid=$up0
		elif [ -n "$exe" ] && [ -x "$exe" ]; then
			echo "A1PRIME $arm observed: PUPPETEER_EXECUTABLE_PATH=$exe bun test --timeout=$((omp_timeout * 1000)) --reporter=junit --isolate --preload $out/$arm/observer.ts ${observed[*]}"
			bunrun packages/coding-agent 1200 "$out/$arm/junit.xml" "$out/$arm/bun.log" --isolate --preload "$out/$arm/observer.ts" "${observed[@]}"
			rc=$?
			secs=$(($(date +%s) - s))
			upmid=$(cut -d' ' -f1 /proc/uptime)
			case $rc in
			124|137)
				stopped_after_timeout=true
				python3 "$tool/a1prime.py" surviving-pids "$out" "$arm" observed
				;;
			esac
			if [ "$stopped_after_timeout" = true ]; then
				rc_ax=stopped-after-timeout secs_ax=0
			else
				s=$(date +%s)
				echo "A1PRIME $arm unobserved: PUPPETEER_EXECUTABLE_PATH=$exe bun test --timeout=$((omp_timeout * 1000)) --reporter=junit --isolate ${unobserved[*]}"
				bunrun packages/coding-agent 600 "$out/$arm/role-ax.junit.xml" "$out/$arm/role-ax.log" --isolate "${unobserved[@]}"
				rc_ax=$?
				secs_ax=$(($(date +%s) - s))
				case $rc_ax in
				124|137)
					stopped_after_timeout=true
					python3 "$tool/a1prime.py" surviving-pids "$out" "$arm" unobserved
					;;
				esac
			fi
		else
			echo "::error title=A1-prime::the $arm arm has no executable ('$exe')"
			rc=none rc_ax=none secs=0 secs_ax=0 upmid=$up0
		fi
		up1=$(cut -d' ' -f1 /proc/uptime)
		python3 "$tool/sc.py" bun "$out/$arm/junit.xml" "$out/$arm/bun.log" "$rc" "$secs" a1prime "$arm" > "$out/$arm/bun.json"
		python3 "$tool/sc.py" bun "$out/$arm/role-ax.junit.xml" "$out/$arm/role-ax.log" "$rc_ax" "$secs_ax" a1prime "$arm role-ax" > "$out/$arm/role-ax.bun.json"
		python3 "$tool/a1prime.py" arm "$out" "$arm" "$exe" "$rc" "$rc_ax" "$((secs + secs_ax))" "$up0" "$upmid" "$up1" "$commit" "$SC_TREE/packages/coding-agent"
		echo "A1PRIME $arm exit=$rc ${secs}s $(grep -E '^Ran [0-9]+ tests? across' "$out/$arm/bun.log" 2> /dev/null | tail -n 1)"
		echo "A1PRIME $arm role-ax exit=$rc_ax ${secs_ax}s $(grep -E '^Ran [0-9]+ tests? across' "$out/$arm/role-ax.log" 2> /dev/null | tail -n 1)"
		bash "$tool/a1prime-host.sh" "$out" "after-$arm" "$pinned" "$runner"
	done
	python3 "$tool/a1prime.py" read "$out" "$tool/a1prime-cases.json" > "$out/reading.md"
	echo "A1PRIME reading exit=$?"
	cat "$out/reading.md"
	;;
webmcp-probe)
	# A diagnostic, not a unit: test/tools/browser-webmcp.test.ts against the runner's own
	# google-chrome and against the pinned Chrome for Testing, each in a fresh HOME.
	for exe in "$(command -v google-chrome || true)" "${PUPPETEER_EXECUTABLE_PATH:-}"; do
		[ -n "$exe" ] || continue
		home=$(mktemp -d)
		out=$( (cd "$SC_TREE/packages/coding-agent" && timeout -k 10 600 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
			OMP_TEST_TIMEOUT="$omp_timeout" PUPPETEER_EXECUTABLE_PATH="$exe" \
			"$bun" test --timeout="$((omp_timeout * 1000))" ./test/tools/browser-webmcp.test.ts < /dev/null) 2>&1)
		rm -rf "${home:?}"
		echo "WEBMCP $("$exe" --version) ($exe): $(printf '%s\n' "$out" | grep -E '^ *[0-9]+ (pass|fail)$' | tr -s ' \n' ' ')"
		printf '%s\n' "$out" | grep -m 3 -E 'does not expose WebMCP|no native WebMCP|cannot invoke' || true
	done
	;;
small)
	while IFS=$'\t' read -r -a f; do
		one ts-small "${f[0]}" "${f[1]}" "${f[2]}" "${f[@]:3}"
	done < <(python3 "$tool/sc.py" ts-small)
	;;
ca)
	shard=$2
	mapfile -t files < <(cd "$SC_TREE/packages/coding-agent" && find test -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) | LC_ALL=C sort)
	mine=()
	for i in "${!files[@]}"; do
		[ $((i % SC_CA_SHARDS + 1)) = "$shard" ] && mine+=("./${files[$i]}")
	done
	echo "SHARD coding-agent $shard/$SC_CA_SHARDS: ${#mine[@]} of ${#files[@]} files"
	[ "${#mine[@]}" -gt 0 ] || { echo "::error::no coding-agent test file in this shard"; exit 1; }
	one ts-ca "shard $shard/$SC_CA_SHARDS" packages/coding-agent 3000 --isolate "${mine[@]}"
	;;
checkts)
	s=$(date +%s)
	(cd "$SC_TREE" && timeout -k 10 2400 "$bun" run check:ts) > "$SC/res/logs/checkts.log" 2>&1 < /dev/null
	rc=$?
	python3 "$tool/sc.py" plain "$rc" "$(($(date +%s) - s))" checkts check:ts "$SC/res/logs/checkts.log" > "$SC/res/checkts.json"
	echo "CHECKTS exit=$rc"
	tail -n 40 "$SC/res/logs/checkts.log"
	;;
*)
	echo "usage: ts.sh small | ca SHARD | checkts | a1prime both" >&2
	exit 2
	;;
esac
exit 0
