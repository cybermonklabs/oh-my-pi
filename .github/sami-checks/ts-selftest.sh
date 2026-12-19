#!/usr/bin/env bash
# Controls of ts.sh's download staging, on hand-made trees (bun and python3 on PATH), run as the ts-small row's
# `ts.sh selftest` unit (ts.sh small). The caller's proxy is set (HTTPS_PROXY, https_proxy) for every case.
#   1. a coding-agent unit whose staging fails runs no test, and its result reads FAIL with the staging's own
#      diagnostic and "setup failure";
#   2. a unit whose first staging works and whose flaky failure (known-failures.txt `flaky: `) is retried, with
#      the retry's staging failing, runs its test once, and reads FAIL with its first attempt's failure and the
#      setup failure, not as a retry that failed;
#   3. a unit whose staging works runs its test and reads its own result; the stager got the caller's proxy and
#      `--no-chromium` (no file of the unit probes Chromium), and the test got no caller's proxy;
#   4. a unit holding a browser test (a file that probes Chromium) stages Chromium: no `--no-chromium`.
# Prints `SELFTEST <n> of <n> cases as expected` and exits 0, or names each case that was not and exits 1.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cases=0
bad=0
check() { # <label> <got> <want>
	cases=$((cases + 1))
	[ "$2" = "$3" ] || { echo "SELFTEST FAIL $1: got [$2], want [$3]"; bad=$((bad + 1)); }
}
CALLER_PROXY=http://127.0.0.1:1

# The tool: this directory, with a known-failure list that names the planted test flaky in any ts-ca shard.
mkdir -p "$work/gw/tool/.github"
cp -r "$here" "$work/gw/tool/.github/sami-checks"
printf 'ts-ca\trunner\t*\tsuite::flaky case\tflaky: the ts.sh selftest plants it\n' > "$work/gw/tool/.github/sami-checks/known-failures.txt"

# Every stub stager first records the proxy it was started with and its arguments, one line per run.
STAGE_RECORD='import * as fs from "node:fs";
fs.appendFileSync(`${import.meta.dir}/stage.log`, `${process.env.HTTPS_PROXY ?? ""}|${process.env.https_proxy ?? ""}|${process.argv.slice(2).join(" ")}\n`);'

tree() { # <name> <stager body> <test passes: yes|no> [browser]: a tree with one coding-agent test file that logs each run
	local t=$work/$1 browser=""
	mkdir -p "$t/scripts" "$t/packages/coding-agent/test" "$t/.github/workflows"
	printf 'env:\n  OMP_TEST_TIMEOUT: "30"\n' > "$t/.github/workflows/ci.yml"
	printf '%s\n%s\n' "$STAGE_RECORD" "$2" > "$t/scripts/stage-test-downloads.ts"
	local want=2
	[ "$3" = yes ] && want=1
	[ "${4:-}" = browser ] && browser='// A browser test: it would import ./tools/chromium-probe.'
	cat > "$t/packages/coding-agent/test/a.test.ts" <<EOF
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
$browser
describe("suite", () => {
	test("flaky case", () => {
		fs.appendFileSync("$t/ran.log", \`ran|\${process.env.HTTPS_PROXY ?? ""}|\${process.env.https_proxy ?? ""}\\n\`);
		expect(1).toBe($want);
	});
});
EOF
	echo "$t"
}

run() { # <tree> <results dir>: ts.sh ca 1 of 1 shard, with the caller's proxy set
	(cd "$work" && GITHUB_WORKSPACE=$work/gw SC=$2 SC_TREE=$1 SC_CA_SHARDS=1 HTTPS_PROXY=$CALLER_PROXY https_proxy=$CALLER_PROXY \
		bash "$work/gw/tool/.github/sami-checks/ts.sh" ca 1) > "$2.out" 2>&1
}

result() { # <results dir> <python expression over the result d>
	python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$1/res/ts-ca-shard_1_1.json" "$2"
}

runs() { [ -f "$1/ran.log" ] && wc -l < "$1/ran.log" | tr -d ' ' || echo 0; }
line() { [ -f "$1/$2" ] && sed -n "${3}p" "$1/$2" || echo "(no $2)"; }

# 1. The staging fails on the first attempt.
t1=$(tree first 'console.error("stage-test-downloads: planted failure"); process.exit(1);' no)
run "$t1" "$work/sc1"
check "first attempt: status" "$(result "$work/sc1" 'd["status"]')" FAIL
check "first attempt: names the staging" "$(result "$work/sc1" '"planted failure" in d["failures"][0] and "setup failure" in d["failures"][0]')" True
check "first attempt: tests run" "$(runs "$t1")" 0

# 2. The staging works once; the flaky test fails; the retry's staging fails.
t2=$(tree retry "const count = \`\${import.meta.dir}/stage-count\`;
const n = fs.existsSync(count) ? Number(fs.readFileSync(count, \"utf8\")) + 1 : 1;
fs.writeFileSync(count, String(n));
if (n > 1) { console.error(\"stage-test-downloads: planted failure on try \" + n); process.exit(1); }
console.log(\"stage-test-downloads: tlaplus in place\");" no)
run "$t2" "$work/sc2"
check "retry: status" "$(result "$work/sc2" 'd["status"]')" FAIL
check "retry: keeps the first attempt's failure" "$(result "$work/sc2" 'd["failures"][0]')" "suite::flaky case"
check "retry: names the staging" "$(result "$work/sc2" 'any("planted failure on try 2" in f and "setup failure" in f for f in d["failures"][1:])')" True
check "retry: tests run" "$(runs "$t2")" 1

# 3. The staging works and the test passes.
t3=$(tree pass 'console.log("stage-test-downloads: tlaplus in place");' yes)
run "$t3" "$work/sc3"
check "staged: status" "$(result "$work/sc3" 'd["status"]')" PASS
check "staged: tests run" "$(runs "$t3")" 1
check "staged: the stager got the caller's proxy, and no Chromium" "$(line "$t3" scripts/stage.log 1)" "$CALLER_PROXY|$CALLER_PROXY|--no-chromium"
check "staged: the test got no caller's proxy" "$(line "$t3" ran.log 1)" "ran||"

# 4. A unit with a browser test.
t4=$(tree browser 'console.log("stage-test-downloads: tlaplus and Chromium in place");' yes browser)
run "$t4" "$work/sc4"
check "browser test: the stager stages Chromium" "$(line "$t4" scripts/stage.log 1)" "$CALLER_PROXY|$CALLER_PROXY|"
check "browser test: status" "$(result "$work/sc4" 'd["status"]')" PASS

if [ "$bad" -gt 0 ]; then
	echo "SELFTEST $((cases - bad)) of $cases cases as expected"
	for o in "$work"/sc*.out; do echo "--- $o"; tail -n 20 "$o"; done
	exit 1
fi
echo "SELFTEST $cases of $cases cases as expected"
