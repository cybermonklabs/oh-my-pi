#!/usr/bin/env bash
# unit.sh <tree> <name> <commit> "<src paths>" "<test paths>" [rounds]
# Green: the tests at the tree as it is. Red: the same tests after the commit's change to <src paths> is taken out of
# the tree (git diff <commit>^ <commit> -- <src> applied in reverse); the test files stay those of the tree.
# Logs: $RUNS/<name>-{green,red}-<i>.log, and $RUNS/<name>-summary.txt.
set -uo pipefail
tree=$1 name=$2 c=$3 src=$4 tests=$5 rounds=${6:-3}
mkdir -p "$RUNS"
sum=$RUNS/$name-summary.txt
cd "$tree"
git fetch -q --depth 2 origin "$c" || { echo "fetch of $c failed" | tee -a "$sum"; exit 1; }
echo "TREE $(git rev-parse HEAD) commit $c" | tee -a "$sum"
run_tests() {
	local label=$1
	for i in $(seq 1 "$rounds"); do
		for t in $tests; do
			pkg=${t%%/test/*}
			rel=${t#"$pkg"/}
			log=$RUNS/$name-$label-$i-$(basename "$t" .ts).log
			(cd "$tree/$pkg" && timeout 900 bun test "$rel") > "$log" 2>&1
			rc=$?
			line=$(grep -E '^ *[0-9]+ pass' "$log" | tail -n 1)
			fl=$(grep -E '^ *[0-9]+ fail' "$log" | tail -n 1)
			echo "$label round $i $(basename "$t"): exit $rc;${line};${fl}" | tee -a "$sum"
			grep -E '^\(fail\)' "$log" | sed 's/^/    /' | tee -a "$sum"
		done
	done
}
run_tests green
# shellcheck disable=SC2086
git diff "$c^" "$c" -- $src > "$RUNS/$name-change.diff"
echo "change taken out: $(wc -l < "$RUNS/$name-change.diff") diff lines over: $src" | tee -a "$sum"
if ! git apply -R "$RUNS/$name-change.diff"; then
	echo "plain reverse apply failed; trying -3" | tee -a "$sum"
	git apply -R -3 "$RUNS/$name-change.diff" || { echo "REVERT FAILED" | tee -a "$sum"; git status --short | tee -a "$sum"; exit 1; }
fi
git diff --stat | tee -a "$sum"
run_tests red
git checkout -q -- .
