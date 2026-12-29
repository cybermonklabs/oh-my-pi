#!/usr/bin/env bash
# run.sh <mode> <times>: the two test files as ts.sh ca runs them (env -i, a fresh HOME, --isolate, a JUnit report).
# lists: entry-index-lists.test.ts behind the two files that ran before it in the failed run 52441337923.
# sampler: memory-sampler.test.ts behind the nine files of its batch. probe: the byte counts themselves.
# reads: how often the sampler test's two reads differ. mut-*: lists on a tree whose index keeps a slot per entry.
# One JSON line per time in $OUT/result.jsonl.
set -uo pipefail
mode=$1 times=$2
here=$TOOL/.github/infra-8609
bun=$(command -v bun)
cd "$SC_TREE" || exit 1
case "$mode" in mut-*) MUTATE=${mode#mut-} python3 -I "$here/mutate.py" || exit 1 && git diff --stat ;; esac
cd packages/coding-agent || exit 1
mkdir -p "$OUT"
# The supposed cause put in on purpose: a full collection is asked for, and nobody waits for it.
if [ "$mode" = sampler-requested ]; then
	python3 -I - test/memory-sampler.test.ts <<'P' || exit 1
import sys
text = open(sys.argv[1]).read()
old = "		const keep = Buffer.alloc(8 * 1024 * 1024, 1);\n"
assert text.count(old) == 1
open(sys.argv[1], "w").write(text.replace(old, "		Bun.gc(false);\n" + old))
P
	git diff | cat
fi
case "$mode" in
sampler*)
	want="reports JSC's extra memory as"
	files=(./test/mcp-command-reauth-acp.test.ts ./test/mcp-env-policy.test.ts ./test/mcp-host/link-client.test.ts
		./test/mcp-host/upstream-probe.test.ts ./test/mcp-manager-initial-connection-cleanup.test.ts
		./test/mcp-reload-fs-cache.test.ts ./test/mcp-test-lazy-seed.test.ts ./test/mcp/oauth-reauth-abort-race.test.ts
		./test/memories/instructions.test.ts ./test/memory-sampler.test.ts)
	;;
*)
	want="hold no slot per entry"
	files=(./test/session/cold-entries-readers.test.ts ./test/session/compaction-end-collection.test.ts
		./test/session/entry-index-lists.test.ts)
	;;
esac
for ((n = 1; n <= times; n++)); do
	home=$(mktemp -d "$RUNNER_TEMP/home.XXXXXXXXXX")
	log=$OUT/$n.log
	clean=(env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" OMP_TEST_TIMEOUT=120)
	case "$mode" in
	probe) "${clean[@]}" "$bun" ./test/fixtures/entry-index-bytes-probe.ts 120000 < /dev/null 2> "$log" | tee -a "$OUT/result.jsonl" ;;
	reads) "${clean[@]}" "$bun" "$here/reads.ts" < /dev/null 2> "$log" | tee -a "$OUT/result.jsonl" ;;
	*)
		timeout -k 10 600 "${clean[@]}" "$bun" test --timeout=120000 --reporter=junit --reporter-outfile="$OUT/$n.xml" \
			--isolate "${files[@]}" < /dev/null > "$log" 2>&1
		python3 -I - "$mode" "$n" "$?" "$want" "$OUT/$n.xml" <<'E' | tee -a "$OUT/result.jsonl"
import json, sys
import xml.etree.ElementTree as ET
mode, n, rc, want, xml = sys.argv[1:]
verdict, others, passed = "not run", [], 0
try:
    for case in ET.parse(xml).getroot().iter("testcase"):
        failed = case.find("failure") is not None or case.find("error") is not None
        if case.get("name", "").startswith(want):
            verdict = "fail" if failed else "pass"
        elif failed:
            others.append(case.get("name"))
        else:
            passed += 1
except Exception as error:
    others.append(repr(error))
print(json.dumps({"mode": mode, "n": int(n), "exit": int(rc), "verdict": verdict, "others": others, "passed": passed}))
E
		;;
	esac
	rm -rf "${home:?}"
done
