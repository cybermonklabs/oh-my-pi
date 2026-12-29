#!/usr/bin/env bash
# run.sh <green|red|published> <h53|h68>: the suite's cases with the real program of that tree.
set -uo pipefail
tree=$1 suite=$2
here=$GITHUB_WORKSPACE/tool/.github/slt/fast-policy
mkdir -p "$RUNS"
if [ "$tree" = published ]; then
	OMP_CMD=$(printf '["%s"]' "$OMP_PUBLISHED")
else
	OMP_CMD=$(printf '["%s","%s"]' "$(command -v bun)" "$GITHUB_WORKSPACE/tree/packages/coding-agent/src/cli.ts")
fi
export OMP_CMD TREE_LABEL=$tree
echo "OMP_CMD=$OMP_CMD"
bun "$here/$suite.ts" 2>&1 | tee "$RUNS/$suite-$tree.log"
exit "${PIPESTATUS[0]}"
