#!/usr/bin/env bash
# prepare.sh <green|red|published>: bun and the program under test.
#   green:     e02821018319 as it is (checked out at $GITHUB_WORKSPACE/tree).
#   red:       the same tree with the change of 5ea95175e208 to packages/coding-agent/src/task/restore.ts taken out
#              (git diff <commit>^ <commit> -- <src> applied in reverse, as .github/slt/unit.sh does).
#   published: the release binary (.github/slt/published.sh sets OMP_PUBLISHED).
set -euo pipefail
tree=$1
commit=5ea95175e20857db8c9e31428826bb3db1a66ee6
src=packages/coding-agent/src/task/restore.ts
tool=$GITHUB_WORKSPACE/tool/.github/slt
mkdir -p "$RUNS"
if [ "$tree" = published ]; then
	bash "$tool/setup.sh"
	bash "$tool/published.sh"
	exit 0
fi
bash "$tool/setup.sh" "$GITHUB_WORKSPACE/tree"
cd "$GITHUB_WORKSPACE/tree"
if [ "$tree" = red ]; then
	git fetch -q --depth 2 origin "$commit"
	git diff "$commit^" "$commit" -- "$src" > "$RUNS/red-change.diff"
	echo "change taken out: $(wc -l < "$RUNS/red-change.diff") diff lines over $src"
	git apply -R "$RUNS/red-change.diff"
	git diff --stat
fi
# Which code the tree runs: the per-subagent record before each start (red) or one batch before the first (green).
echo "TREE $tree $(git rev-parse HEAD): 'await startRevival(' x$(grep -c 'await startRevival(' "$src" || true), 'for (const { id } of found.revivals)' x$(grep -c 'for (const { id } of found.revivals)' "$src" || true)"
