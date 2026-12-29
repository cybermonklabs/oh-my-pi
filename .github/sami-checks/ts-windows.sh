#!/usr/bin/env bash
# The Windows row's TypeScript unit (sc.py WINDOWS_TS) on windows-2025, in Git Bash, from the
# workspace root, in the tree after `bun install`: one `bun test` of a file that skips itself on
# every other platform, with a JUnit report, read by sc.py bun-only-here with bun's own summary line
# (a skipped case there reads UNKNOWN: the file did not run where it must). bun is a Windows
# program, so every path it is given is relative: a POSIX path that MSYS does not convert names no
# file. The test preload clears the machine's environment names, so no env -i here (Windows
# programs need SYSTEMROOT and the like).
# The verdict is the summary's: this script ends 0 once the unit wrote its result.
set -uo pipefail
tool=tool/.github/sami-checks
# The runner image has `python` (a `python3` on PATH can be the Microsoft Store's stub), whose
# text output ends its lines with CR LF.
py=$(command -v python || command -v python3)
IFS=$'\t' read -r -a f < <("$py" "$tool/sc.py" windows-ts | tr -d '\r')
unit=${f[0]} dir=${f[1]} bound=${f[2]}
args=("${f[@]:3}")
mkdir -p sc/res/logs
safe=$(printf '%s' "windows-$unit" | tr -c 'A-Za-z0-9_.-' '_')
log=sc/res/logs/$safe.log
junit=sc/res/logs/$safe.junit.xml
# From tree/<dir> back to the workspace root.
up=../$(printf '%s' "$dir" | sed 's#[^/][^/]*#..#g')
# The tree's own per-test timeout, as ts.sh reads it (OMP_TEST_TIMEOUT in its ci.yml, else 30 s).
omp_timeout=$(sed -n 's/^ *OMP_TEST_TIMEOUT: *"\{0,1\}\([0-9][0-9]*\)"\{0,1\} *$/\1/p' tree/.github/workflows/ci.yml | head -n 1)
omp_timeout=${omp_timeout:-30}
echo "RUNNER $(uname -a); bun $(bun --version); commit $(git -C tree rev-parse HEAD)"
s=$(date +%s)
(cd "tree/$dir" && OMP_TEST_TIMEOUT="$omp_timeout" timeout -k 10 "$bound" bun test --timeout="$((omp_timeout * 1000))" \
	--reporter=junit --reporter-outfile="$up/$junit" "${args[@]}" < /dev/null) > "$log" 2>&1
rc=$?
secs=$(($(date +%s) - s))
"$py" "$tool/sc.py" bun-only-here "$junit" "$log" "$rc" "$secs" windows "$unit" > "sc/res/$safe.json"
echo "BUN windows $unit exit=$rc ${secs}s $(grep -E '^Ran [0-9]+ tests? across' "$log" | tail -n 1)"
cat "$log"
"$py" -c 'import json, sys; r = json.load(open(sys.argv[1])); print("RESULT", r["status"], r["passed"], "passed", r["failed"], "failed", r["ignored"], "skipped", r["note"])' "sc/res/$safe.json"
exit 0
