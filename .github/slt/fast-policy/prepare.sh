#!/usr/bin/env bash
# prepare.sh <green|red|published> <h53|h68|h68acct>: bun and the program under test.
#   green:     e02821018319 as it is (checked out at $GITHUB_WORKSPACE/tree).
#   red:       the same tree with the repair's change to its source taken out (git diff <commit>^ <commit> -- <src>
#              applied in reverse, as .github/slt/unit.sh does).
#   published: the release binary (.github/slt/published.sh sets OMP_PUBLISHED).
set -euo pipefail
tree=$1 suite=$2
tool=$GITHUB_WORKSPACE/tool/.github/slt
mkdir -p "$RUNS"
case $suite in
h53)
	commit=e24fc8d4e13df4aedd63d501b1dca8195a917408
	src="packages/coding-agent/src/session/turn-recovery.ts"
	probe='if (this.#exclusiveRetryFallbackRole !== undefined) return false;'
	probe_file=packages/coding-agent/src/session/turn-recovery.ts
	;;
h68 | h68acct)
	commit=a24892b4eedda4aeabb7badf6c9962bd76039500
	src="packages/coding-agent/src/task/persisted-revive.ts packages/coding-agent/src/task/subagent-session-options.ts"
	probe='...(parts.stored ? spec.prepared.parentPolicy : undefined),'
	probe_file=packages/coding-agent/src/task/persisted-revive.ts
	;;
*)
	echo "unknown suite $suite"
	exit 1
	;;
esac
if [ "$tree" = published ]; then
	bash "$tool/setup.sh"
	bash "$tool/published.sh"
	exit 0
fi
bash "$tool/setup.sh" "$GITHUB_WORKSPACE/tree"
cd "$GITHUB_WORKSPACE/tree"
if [ "$tree" = red ]; then
	git fetch -q --depth 2 origin "$commit"
	# shellcheck disable=SC2086
	git diff "$commit^" "$commit" -- $src > "$RUNS/red-change-$suite.diff"
	echo "change taken out: $(wc -l < "$RUNS/red-change-$suite.diff") diff lines over $src"
	git apply -R "$RUNS/red-change-$suite.diff"
	git diff --stat
fi
# Which code the tree runs: the line the repair adds (h53) or removes (h68).
echo "TREE $tree $(git rev-parse HEAD): '$probe' x$(grep -cF -- "$probe" "$probe_file" || true) in $probe_file"
