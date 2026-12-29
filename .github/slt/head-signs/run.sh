#!/usr/bin/env bash
# run.sh <green|red|published> <git|gitfast|mcp>: hs.py against one build; results in $GITHUB_WORKSPACE/runs/<variant>-<group>.
set -uo pipefail
variant=$1 group=$2
res=$GITHUB_WORKSPACE/runs/$variant-$group
mkdir -p "$res"
if [ "$variant" = published ]; then
	omp=$(printf '["%s"]' "$OMP_PUBLISHED")
else
	omp=$(printf '["%s","%s"]' "$(command -v bun)" "$GITHUB_WORKSPACE/tree/packages/coding-agent/src/cli.ts")
	git -C "$GITHUB_WORKSPACE/tree" log --format='TREE %H %s' -n 1 | tee "$res/tree.txt"
fi
base=$(mktemp -d "$RUNNER_TEMP/hs.XXXXXX")
slow=4
[ "$group" = gitfast ] && slow=0
HS_SLOW=$slow HS_VARIANT=$variant HS_GROUP=$group HS_OMP=$omp HS_RES=$res HS_BASE=$base \
	timeout 2400 python3 -I "$GITHUB_WORKSPACE/tool/.github/slt/head-signs/hs.py" 2>&1 | tee "$res/hs.log"
grep -c '^ROW' "$res/hs.log" || echo "UNKNOWN: no row written"
