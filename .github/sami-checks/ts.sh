#!/usr/bin/env bash
# The TypeScript rows, in the tree after `bun install` with the natives job's addon in
# packages/natives/native (the only addon a workspace load reads). Each `bun test` runs as the gate
# kit ran it (kit-tsx driver.sh): env -i with bun on PATH and a fresh HOME, stdin /dev/null, a JUnit
# report; sc.py bun reads it with bun's own summary line. When a test that known-failures.txt names
# `flaky: ` fails, the unit's whole `bun test` runs again (the same files, flags and order), at most
# twice, while such a test has not passed; the summary reads its failure KNOWN only when it passed in
# such a retry.
#   ts.sh small           the suites sc.py's TS_SMALL lists, one after another, then ts-selftest.sh as the
#                         unit `ts.sh selftest`
#   ts.sh ca SHARD        coding-agent --isolate, the files whose index (sorted) mod N is SHARD - 1
#   ts.sh checkts         bun run check:ts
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
	if [ "$stage_failed" = 1 ]; then
		# No test ran: the unit reads FAIL with the staging's own last lines, ending in the setup failure.
		python3 "$tool/sc.py" plain 1 "$secs" "$row" "$unit" "$log" > "$SC/res/$safe.json"
		echo "BUN $row $unit SETUP FAILURE: $(tail -n 1 "$log")"
		return
	fi
	python3 "$tool/sc.py" bun "$junit" "$log" "$rc" "$secs" "$row" "$unit" > "$SC/res/$safe.json"
	echo "BUN $row $unit exit=$rc ${secs}s $(grep -E '^Ran [0-9]+ tests? across' "$log" | tail -n 1)"
	grep -E '^\(fail\)' "$log" | head -n 40 || true
	local flaky left
	mapfile -t flaky < <(python3 "$tool/sc.py" flaky-failed "$SC/res/$safe.json" "$tool/known-failures.txt")
	for try in 1 2; do
		[ "${#flaky[@]}" -gt 0 ] || break
		rj=$SC/res/logs/$safe.retry$try.xml
		bunrun "$dir" "$bound" "$rj" "$SC/res/logs/$safe.retry$try.log" "$@"
		if [ "$stage_failed" = 1 ]; then
			# The retry ran no test: the unit keeps its first attempt and adds the setup failure, by name, not a failed retry.
			python3 "$tool/sc.py" setup-failed "$SC/res/$safe.json" "$SC/res/logs/$safe.retry$try.log" "retry $try" > /dev/null
			echo "RETRY $row $unit: try $try of 2 SETUP FAILURE: $(tail -n 1 "$SC/res/logs/$safe.retry$try.log")"
			return
		fi
		left=()
		for t in "${flaky[@]}"; do
			got=$(python3 "$tool/sc.py" retried "$SC/res/$safe.json" "$t" "$rj" "the unit again: bun test, its $# arguments")
			echo "RETRY $row $unit $t: try $try of 2 (the whole unit): $got"
			[ "$got" = pass ] || left+=("$t")
		done
		flaky=(${left[@]+"${left[@]}"})
	done
}

# The caller's proxy settings, for the stager alone: a test process gets the tree's dead loopback proxy.
proxy_env=()
for name in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
	[ -n "${!name:-}" ] && proxy_env+=("$name=${!name}")
done

stage_failed=0
bunrun() { # <dir> <bound seconds> <JUnit report> <log> <bun test args...>: one `bun test`; returns its exit
	local dir=$1 bound=$2 junit=$3 log=$4 home rc
	shift 4
	home=$(mktemp -d)
	stage_failed=0
	# The version-fixed downloads the coding-agent tests read from this HOME's .omp, fetched first with the
	# caller's network: a test process's proxy variables name a dead loopback port (the tree's
	# scripts/test-env.ts). A Chromium is staged only when the unit holds a browser test (a file that probes
	# or resolves Chromium); other units stage nothing; a tree without the stager stages nothing. A failed
	# staging runs no test and sets stage_failed, so the unit reads FAIL by name: without the downloads the
	# grammar cases fail and the browser suites cannot tell a missing download from a host without Chromium.
	if [ "$dir" = packages/coding-agent ] && [ -f "$SC_TREE/scripts/stage-test-downloads.ts" ]; then
		local stage_args=(--no-chromium) files=() a
		for a in "$@"; do [[ $a == *.test.ts || $a == *.test.tsx ]] && files+=("$SC_TREE/$dir/$a"); done
		if [ "${#files[@]}" -eq 0 ] || grep -lqE 'chromium-probe|ensureChromiumExecutable' "${files[@]}" 2>/dev/null; then
			stage_args=()
		fi
		if ! (cd "$SC_TREE" && timeout -k 10 600 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
			${proxy_env[@]+"${proxy_env[@]}"} ${chrome_env[@]+"${chrome_env[@]}"} \
			"$bun" scripts/stage-test-downloads.ts ${stage_args[@]+"${stage_args[@]}"} < /dev/null) > "$log.stage" 2>&1; then
			cp "$log.stage" "$log"
			echo "setup failure: scripts/stage-test-downloads.ts failed, so no test of this unit ran" >> "$log"
			echo "::error title=stage-test-downloads::$(tail -n 2 "$log.stage" | head -n 1)"
			stage_failed=1
			rm -rf "${home:?}"
			return 1
		fi
	fi
	(cd "$SC_TREE/$dir" && timeout -k 10 "$bound" env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
		OMP_TEST_TIMEOUT="$omp_timeout" ${chrome_env[@]+"${chrome_env[@]}"} \
		"$bun" test --timeout="$((omp_timeout * 1000))" --reporter=junit --reporter-outfile="$junit" "$@" < /dev/null) > "$log" 2>&1
	rc=$?
	rm -rf "${home:?}"
	return "$rc"
}

case $mode in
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
	# This script's own controls, a unit of the row (sc.py TS_SELFTEST_UNIT): a control that fails reads FAIL in
	# the report, not only in the job's log.
	s=$(date +%s)
	rc=0
	log=$SC/res/logs/ts-small-ts.sh_selftest.log
	bash "$tool/ts-selftest.sh" > "$log" 2>&1 || rc=$?
	python3 "$tool/sc.py" plain "$rc" "$(($(date +%s) - s))" ts-small "ts.sh selftest" "$log" > "$SC/res/ts-small-ts.sh_selftest.json"
	echo "UNIT ts-small ts.sh selftest exit=$rc: $(tail -n 1 "$log")"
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
	echo "usage: ts.sh small | ca SHARD | checkts" >&2
	exit 2
	;;
esac
exit 0
