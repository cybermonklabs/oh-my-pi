#!/usr/bin/env bash
# The TypeScript rows, in the tree after `bun install` with the natives job's addon in
# packages/natives/native (the only addon a workspace load reads). Each `bun test` runs as the gate
# kit ran it (kit-tsx driver.sh): env -i with bun on PATH and a fresh HOME, stdin /dev/null, a JUnit
# report; sc.py bun reads it with bun's log: its summary line, and each skip line of the tests' console
# output, which the report does not hold. When a test that known-failures.txt names `flaky: ` fails,
# the unit's whole `bun test` runs again (the same files, flags and order), at most twice, while such a
# test has not passed; each retry is read with its report and its log, and the summary reads its
# failure KNOWN only when it passed in such a retry.
#   ts.sh small           the suites sc.py's TS_SMALL lists, one after another
#   ts.sh native          the suites sc.py's TS_NATIVE lists, then sc.py ts-drift: each suite that a mode
#                         of the runner ts-drift-pin.json names runs (its own --dry-run, which needs the
#                         tree's `bun install`) and no row runs, and each file of the tree's CI surface,
#                         or site no one reviewed, that differs from that pin. A suite added through
#                         product code (code outside root scripts/ and packages' scripts/ and bench/
#                         that a CI helper or a product entrypoint imports) reads PASS until someone
#                         pins again; upstream's runner dry run stays the precise check for suites.
#                         The site reader models shell and TypeScript and is not a parser: it does not
#                         see what a wrapper function's callers pass it, a process call inside a
#                         template's ${...}, one made through globalThis or a re-export, or a call's
#                         cwd: option.
#   ts.sh ca SHARD        coding-agent --isolate, the files whose index (sorted) mod N is SHARD - 1, but
#                         sql_files, in processes of at most 10 consecutive files, one unit read from all
#                         of them
#   ts.sh sql             coding-agent --isolate, sql_files in one process, one after another, against
#                         the server OMP_TEST_SQL_MYSQL_URL names
#   ts.sh pg SHARD        coding-agent --isolate, every file that reaches a PostgreSQL URL (pg.py files,
#                         found in the tree, sharded by sorted index), against this job's PostgreSQL
#                         service, then pg.py check: no case may skip for a server this job sets
#   ts.sh checkts         bun run check:ts
# SC_PLANT=ts-small or ts-native (the row of `small` or `native`) first puts that row's control in the
# tree (sc.py plant: a failing test for each bun unit, and for ts-native a package the drift unit must
# name), and each unit of the row must then read FAIL naming it.
# The verdicts are the summary's: this script ends 0 once every unit wrote its result.
set -uo pipefail
mode=$1
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
bun=$(command -v bun)
mkdir -p "$SC/res/logs"
# The Chrome the browser tests launch: the pinned Chrome for Testing (bun.sh chrome), when set.
chrome_env=()
[ -n "${PUPPETEER_EXECUTABLE_PATH:-}" ] && chrome_env=(PUPPETEER_EXECUTABLE_PATH="$PUPPETEER_EXECUTABLE_PATH")
# The MySQL-family server ts.sh sql runs sql_files against (sami-checks.yml's ts-sql service), when set.
sql_env=()
[ -n "${OMP_TEST_SQL_MYSQL_URL:-}" ] && sql_env=(OMP_TEST_SQL_MYSQL_URL="$OMP_TEST_SQL_MYSQL_URL")
# The PostgreSQL servers ts.sh pg runs its files against (sami-checks.yml's ts-pg job, the same
# major version as the product's own instance, agents-postgres: POSTGRES_16). The names come from
# pg.py, which holds them for its own guards too: bunrun runs `env -i`, so a name that is not in
# pg_env never reaches `bun test`, and the tests read it as unset. OMP_TEST_SQL_SOAK_MS and
# OMP_TEST_POSTGRES_DSN were dropped that way in run 52562891751, where the soak then ran no case
# and called itself "runs 8 workers for 0 ms on postgres".
pg_env=()
while read -r v; do
	[ -n "${!v:-}" ] && pg_env+=("$v=${!v}")
done < <(python3 "$tool/pg.py" names)
# The coding-agent files ts.sh sql runs. Every case of theirs needs that server and skips without its URL, so
# ts.sh ca, whose job has no server, leaves them out.
sql_files=(test/session/rv3-sql.test.ts test/session/rv4-rv3sql-trace.test.ts)
# The per-test timeout the tree's own runner gives `bun test`: scripts/ci-test-ts.ts (testTimeoutMs,
# applyChunkBudget) passes --timeout=OMP_TEST_TIMEOUT seconds, 30 when unset, and the tree's
# .github/workflows/ci.yml sets OMP_TEST_TIMEOUT for its whole run (120 at 509a2d77). bun's own
# default, 5 s, applies to hooks too: browser-interactions.test.ts's browser launch hook timed out
# under it (run 45336629027). The value is read from the tree under test, and its tests see it too.
omp_timeout=$(sed -n 's/^ *OMP_TEST_TIMEOUT: *"\{0,1\}\([0-9][0-9]*\)"\{0,1\} *$/\1/p' "$SC_TREE/.github/workflows/ci.yml" | head -n 1)
omp_timeout=${omp_timeout:-30}
echo "TIMEOUT bun test --timeout=$((omp_timeout * 1000)) (OMP_TEST_TIMEOUT=$omp_timeout, the tree's ci.yml or its runner's default)"
if [ "${SC_PLANT:-}" = "ts-$mode" ]; then
	python3 "$tool/sc.py" plant "ts-$mode" "$SC_TREE" || exit 1
fi

one() { # <row> <unit> <dir> <bound seconds> <bun test args...>
	local row=$1 unit=$2 dir=$3 bound=$4 safe log junit s rc rrc secs try rj t got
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
		rrc=$?
		left=()
		for t in "${flaky[@]}"; do
			got=$(python3 "$tool/sc.py" retried "$SC/res/$safe.json" "$t" "$rj" "the unit again: bun test, its $# arguments" --exit "$rrc")
			echo "RETRY $row $unit $t: try $try of 2 (the whole unit): $got"
			[ "$got" = pass ] || left+=("$t")
		done
		flaky=(${left[@]+"${left[@]}"})
	done
}

# HOME-backed tracked fixtures must stay outside temp roots, which product privacy excludes.
# Keep each invocation's disposable HOME in job-owned $SC, outside uploaded $SC/res.
bunrun() { # <dir> <bound seconds> <JUnit report> <log> <bun test args...>: one `bun test`; returns its exit
	local dir=$1 bound=$2 junit=$3 log=$4 home rc
	shift 4
	home=$(mktemp -d "$SC/home.XXXXXXXXXX")
	(cd "$SC_TREE/$dir" && timeout -k 10 "$bound" env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
		OMP_TEST_TIMEOUT="$omp_timeout" ${chrome_env[@]+"${chrome_env[@]}"} ${sql_env[@]+"${sql_env[@]}"} \
		${pg_env[@]+"${pg_env[@]}"} \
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
		home=$(mktemp -d "$SC/home.XXXXXXXXXX")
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
native)
	while IFS=$'\t' read -r -a f; do
		one ts-native "${f[0]}" "${f[1]}" "${f[2]}" "${f[@]:3}"
	done < <(python3 "$tool/sc.py" ts-native)
	if timeout -k 10 120 python3 "$tool/sc.py" ts-drift "$SC_TREE" > "$SC/res/ts-native-drift.json"; then
		python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("DRIFT", r["status"], r["note"]); [print(" ", f) for f in r["failures"]]' "$SC/res/ts-native-drift.json"
	else
		echo "::error title=ts-drift::sc.py ts-drift failed or its 120 s bound ended it, so its unit has no result and reads UNKNOWN"
	fi
	;;
ca)
	shard=$2
	mapfile -t files < <(cd "$SC_TREE/packages/coding-agent" && find test -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) | LC_ALL=C sort)
	# sql_files keep their index, so every other file stays in the shard it had with them.
	mine=()
	for i in "${!files[@]}"; do
		[ $((i % SC_CA_SHARDS + 1)) = "$shard" ] || continue
		case " ${sql_files[*]} " in *" ${files[$i]} "*) continue ;; esac
		mine+=("./${files[$i]}")
	done
	# At most 10 files share a process, as upstream's scripts/ci-test-ts.ts chunks the coding-agent suites: under
	# --isolate a process keeps memory from every file it ran, and one over a whole shard grows to many GB, where the
	# tests that bound the process's RSS or read a whole-heap snapshot fail and Bun aborts building one.
	part_files=10
	parts=$(((${#mine[@]} + part_files - 1) / part_files))
	echo "SHARD coding-agent $shard/$SC_CA_SHARDS: ${#mine[@]} of ${#files[@]} files, in $parts processes (ts.sh sql runs ${sql_files[*]})"
	[ "${#mine[@]}" -gt 0 ] || { echo "::error::no coding-agent test file in this shard"; exit 1; }
	unit="shard $shard/$SC_CA_SHARDS"
	mkdir -p "$SC/ca-parts"
	results=()
	for ((p = 0; p < parts; p++)); do
		part="$unit part $((p + 1))/$parts"
		one ts-ca "$part" packages/coding-agent 3000 --isolate "${mine[@]:p*part_files:part_files}"
		# Out of $SC/res, which the summary reads every result of: only the shard's own result is a unit there.
		safe=$(printf '%s' "ts-ca-$part" | tr -c 'A-Za-z0-9_.-' '_')
		mv "$SC/res/$safe.json" "$SC/ca-parts/$safe.json"
		results+=("$SC/ca-parts/$safe.json")
	done
	safe=$(printf '%s' "ts-ca-$unit" | tr -c 'A-Za-z0-9_.-' '_')
	python3 "$tool/sc.py" bun-parts ts-ca "$unit" "${results[@]}" > "$SC/res/$safe.json"
	;;
sql)
	# Each file must be able to run: with no URL its every case skips, and bun, given a file that is gone and one that
	# is there, runs the second and can end 0.
	[ "${#sql_env[@]}" -gt 0 ] || { echo "::error::OMP_TEST_SQL_MYSQL_URL is not set, so every case of ${sql_files[*]} would skip"; exit 1; }
	for file in "${sql_files[@]}"; do
		[ -f "$SC_TREE/packages/coding-agent/$file" ] || { echo "::error::packages/coding-agent/$file, which ts.sh sql runs, is not in the tree"; exit 1; }
	done
	one ts-sql mysql packages/coding-agent 900 --isolate "${sql_files[@]/#/./}"
	;;
pg)
	# The PostgreSQL side of the session store: every coding-agent file that reaches
	# OMP_TEST_SQL_POSTGRES_URL (pg.py files, found in the tree), against this job's PostgreSQL
	# service. Before this row no check ran one, and 1,476 of these cases skipped in every run.
	shard=$2
	[ "${#pg_env[@]}" -gt 0 ] || { echo "::error::no OMP_TEST_SQL_POSTGRES_* URL is set, so every PostgreSQL case of this row would skip"; exit 1; }
	# A name this job sets that bunrun does not pass on is dropped by its `env -i` without a word, and
	# every test then reads it as unset (run 52562891751). The job says which names it means, so the
	# two lists are compared here, and this row is red while they differ.
	for v in $(env | sed -n 's/^\(OMP_TEST_[A-Z0-9_]*\)=.*/\1/p'); do
		case "$v" in OMP_TEST_TIMEOUT | OMP_TEST_SQL_MYSQL_URL) continue ;; esac
		case " ${pg_env[*]} " in
		*" $v="*) ;;
		*) echo "::error::$v is set for this job, and ts.sh does not give it to bun test: add it to pg.py (PROVIDED or ALSO_SET), which both lists come from"; exit 1 ;;
		esac
	done
	mapfile -t mine < <(python3 "$tool/pg.py" files "$SC_TREE" "$shard" "$SC_PG_SHARDS")
	[ "${#mine[@]}" -gt 0 ] || { echo "::error::no coding-agent test file reaches a PostgreSQL URL in shard $shard/$SC_PG_SHARDS"; exit 1; }
	for file in "${mine[@]}"; do
		[ -f "$SC_TREE/packages/coding-agent/$file" ] || { echo "::error::packages/coding-agent/$file, which ts.sh pg runs, is not in the tree"; exit 1; }
	done
	# At most 10 files share a process, as ts.sh ca does it: under --isolate a process keeps the memory of
	# every file it ran.
	part_files=10
	parts=$(((${#mine[@]} + part_files - 1) / part_files))
	echo "SHARD coding-agent PostgreSQL $shard/$SC_PG_SHARDS: ${#mine[@]} files, in $parts processes"
	unit="shard $shard/$SC_PG_SHARDS"
	mkdir -p "$SC/pg-parts"
	results=()
	for ((p = 0; p < parts; p++)); do
		part="$unit part $((p + 1))/$parts"
		one ts-pg "$part" packages/coding-agent 3000 --isolate "${mine[@]:p*part_files:part_files}"
		safe=$(printf '%s' "ts-pg-$part" | tr -c 'A-Za-z0-9_.-' '_')
		mv "$SC/res/$safe.json" "$SC/pg-parts/$safe.json"
		results+=("$SC/pg-parts/$safe.json")
	done
	safe=$(printf '%s' "ts-pg-$unit" | tr -c 'A-Za-z0-9_.-' '_')
	python3 "$tool/sc.py" bun-parts ts-pg "$unit" "${results[@]}" > "$SC/res/$safe.json"
	# The guards (pg.py check): a case that found no server, a file that ran nothing, a PostgreSQL case
	# that skipped with no reason this row allows. Their unit is the row's, so the summary reads them,
	# and a finding ends this script non-zero so the job is red whatever the summary says.
	s=$(date +%s)
	python3 "$tool/pg.py" check "$SC_TREE" "$SC/res" "$shard" "$SC_PG_SHARDS" > "$SC/res/logs/pg-guards-$shard.log" 2>&1
	grc=$?
	cat "$SC/res/logs/pg-guards-$shard.log"
	# The check's own witness. A run of it that ends before its summary line (it died on the tree, say)
	# leaves a log that holds no finding, which reads exactly like a clean one; and a shard whose count
	# is 0 enumerated nothing. Either is NOT RUN, and this row is red for it.
	if ! grep -Eq "^PG shard $shard/$SC_PG_SHARDS: .* [1-9][0-9]* case\(s\) ran" "$SC/res/logs/pg-guards-$shard.log"; then
		echo "::error::pg.py check wrote no \"PG shard $shard/$SC_PG_SHARDS: ... case(s) ran\" line with a count above 0: it enumerated nothing, so this shard is NOT RUN, not a pass"
		grc=1
	fi
	python3 "$tool/sc.py" plain "$grc" "$(($(date +%s) - s))" ts-pg "guards $shard/$SC_PG_SHARDS" \
		"$SC/res/logs/pg-guards-$shard.log" > "$SC/res/ts-pg-guards-$shard.json"
	[ "$grc" = 0 ] || exit "$grc"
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
	echo "usage: ts.sh small | native | ca SHARD | sql | checkts" >&2
	exit 2
	;;
esac
exit 0
