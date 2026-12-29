#!/usr/bin/env bash
# red.sh <tree>: take the source change of 5069d6123b28 (H9066) out of the tree, as unit.sh does: git diff <c>^ <c> over
# its two source files, applied in reverse (three-way when the plain apply does not fit). The diff that results is kept
# in $GITHUB_WORKSPACE/runs/red-tree/. Scratch branch of tester SmallLossesTester (INFRA-8609), lane exit-rows.
set -euo pipefail
tree=$1
c=5069d6123b285736967f27f4f22d2f8c26c69a12
src="packages/tui/src/driver/index.ts packages/tui/src/driver/output/writer.ts"
out=$GITHUB_WORKSPACE/runs/red-tree
mkdir -p "$out"
cd "$tree"
git fetch -q --depth 2 origin "$c"
# shellcheck disable=SC2086
git diff "$c^" "$c" -- $src > "$out/change.diff"
if ! git apply -R "$out/change.diff" 2> "$out/apply.txt"; then
	echo "plain reverse apply failed; three-way" | tee -a "$out/apply.txt"
	git apply -R -3 "$out/change.diff" 2>&1 | tee -a "$out/apply.txt"
fi
# shellcheck disable=SC2086
git diff HEAD -- $src > "$out/red-vs-green.diff"
git diff HEAD --stat | tee "$out/stat.txt"
if grep -q 'resync(): boolean' packages/tui/src/driver/output/writer.ts; then echo "::error::the red tree still has resync()"; exit 1; fi
grep -q 'if (dead || handoffStalled) return false;' packages/tui/src/driver/index.ts || { echo "::error::the red tree lacks the old settle"; exit 1; }
# shellcheck disable=SC2086
if grep -q '<<<<<<<' $src; then echo "::error::conflict markers in the red tree"; exit 1; fi
echo "RED TREE OK: $(wc -l < "$out/red-vs-green.diff") diff lines"
