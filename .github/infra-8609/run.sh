#!/usr/bin/env bash
# run.sh <side> <alone|batch|keep> <times>: entry-index-lists.test.ts as ts.sh ca runs it (env -i, a fresh HOME,
# --isolate, a JUnit report), alone or behind the two files that ran before it in the failed run 52441337923. The files
# after it in that batch start once it has ended, so they are left out. One JSON line per time in $OUT.
set -uo pipefail
side=$1 mode=$2 times=$3
bun=$(command -v bun)
cd "$SC_TREE/packages/coding-agent" || exit 1
t=test/session/entry-index-lists.test.ts
python3 -I "$TOOL/.github/infra-8609/patch.py" "$t" "$([ "$mode" = keep ] && echo keep || echo release)" || exit 1
files=("./$t")
[ "$mode" = alone ] || files=(./test/session/cold-entries-readers.test.ts ./test/session/compaction-end-collection.test.ts "./$t")
mkdir -p "$OUT"
for ((n = 1; n <= times; n++)); do
	home=$(mktemp -d "$RUNNER_TEMP/home.XXXXXXXXXX")
	log=$OUT/$n.log
	timeout -k 10 600 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" OMP_TEST_TIMEOUT=120 \
		"$bun" test --timeout=120000 --reporter=junit --reporter-outfile="$OUT/$n.xml" --isolate "${files[@]}" < /dev/null > "$log" 2>&1
	rc=$?
	rm -rf "${home:?}"
	python3 -I - "$side" "$mode" "$n" "$rc" "$log" "$OUT/$n.xml" >> "$OUT/result.jsonl" <<'E'
import json, re, sys
import xml.etree.ElementTree as ET
side, mode, n, rc, log, xml = sys.argv[1:]
text = open(log, errors="replace").read()
m = re.search(r"^ENTRY_INDEX (\{.*\})$", text, re.M)
verdict = "not run"
others = []
try:
    for case in ET.parse(xml).getroot().iter("testcase"):
        failed = case.find("failure") is not None or case.find("error") is not None
        if case.get("name", "").startswith("hold no slot per entry"):
            verdict = "fail" if failed else "pass"
        elif failed:
            others.append(case.get("name"))
except Exception as error:
    others.append(repr(error))
print(json.dumps({"side": side, "mode": mode, "n": int(n), "exit": int(rc), "verdict": verdict, "others": others, "measured": json.loads(m[1]) if m else None}))
E
	tail -n 1 "$OUT/result.jsonl"
done
