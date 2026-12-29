#!/usr/bin/env bash
# run.sh: the probes of the reviewer of INFRA-9191 and a sweep over provider limits, on the tree in $SC_TREE.
set -uo pipefail
bun=$(command -v bun)
cd "$SC_TREE/packages/coding-agent" || exit 1
mkdir -p "$OUT"
for f in compaction-output-retry-wire-probe compaction-output-budget-followup compaction-output-retry-wire-measure compaction-today-measure compaction-ordinary-measure; do
	cp "$TOOL/.github/infra-8609/$f.test.ts" test/ || exit 1
	home=$(mktemp -d "$RUNNER_TEMP/home.XXXXXXXXXX")
	timeout -k 10 2400 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" NODE_ENV=production "$bun" test --no-orphans --timeout=900000 "./test/$f.test.ts" < /dev/null > "$OUT/$f.log" 2>&1
	echo "$f exit $?"
	grep -aE "^\((pass|fail)\)|^ *[0-9]+ (pass|fail)|^(Expected|Received)|^error" "$OUT/$f.log" | cut -c1-600
done
