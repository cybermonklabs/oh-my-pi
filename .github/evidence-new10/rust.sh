#!/usr/bin/env bash
# rust.sh PR TREE: the changed test of one pull request as it is, then with the fact it waits for taken away. One EVIDENCE line each.
set -uo pipefail
pr=$1; cd "$2" || exit 2; wrong=0; new=$(git rev-parse HEAD); old=$(git rev-parse HEAD~1)
bin() { cargo test -p omp-shell "${target[@]}" --no-run --message-format=json 2> "$RUNNER_TEMP/build.log" | jq -r 'select(.executable != null) | .executable' | tail -n 1; }
one() { # LABEL WANTED TEST SECONDS
  local rc=0 got t0=$SECONDS; timeout -k 5 "$4" "$exe" --exact "$3" > "$RUNNER_TEMP/one.log" 2>&1 || rc=$?
  if grep -q '^test result: ok. 1 passed' "$RUNNER_TEMP/one.log"; then got=pass; elif grep -q '^test result: FAILED. 0 passed; 1 failed' "$RUNNER_TEMP/one.log"; then got=fail; elif [ $rc = 124 ]; then got="no end"; else got="exit $rc"; fi
  [ "$got" = "$2" ] && note="as expected" || { note="NOT AS EXPECTED ($2)"; wrong=1; }
  echo "EVIDENCE #$pr $1: $got after $((SECONDS - t0)) s | $note | $(grep -aA1 'panicked at' "$RUNNER_TEMP/one.log" | tr '\n' ' ' | cut -c1-260)"
}
build() { exe=$(bin); [ -x "$exe" ] || { echo "EVIDENCE #$pr $1: no build"; tail -n 60 "$RUNNER_TEMP/build.log"; exit 2; }; }
if [ "$pr" = 24779 ]; then
  file=crates/shell/tests/session_commands.rs target=(--test session_commands) test=cancelling_the_run_abandons_a_pending_call limit=90
  break='s/&shell, "probe pending"/\&shell, "while :; do sleep 1; done; probe pending"/'
else
  file=crates/shell/src/sys/spawn/unix/tests.rs target=(--lib) test=sys::spawn::unix::tests::measured_spawns_end_as_their_program limit=60
  break='s/^\(\t*\)program = now;$/\1program = proc::ProcInfo { name: helper.clone(), ..now };/'
fi
build "new"; for i in 1 2 3; do one "new form" pass $test 120; done
"$exe" $([ "$pr" = 24779 ] || echo sys::spawn::unix::) > "$RUNNER_TEMP/all.log" 2>&1; echo "EVIDENCE #$pr its test file whole: $(grep '^test result' "$RUNNER_TEMP/all.log"), exit $?"
grep -q '^test result: ok' "$RUNNER_TEMP/all.log" || { wrong=1; tail -n 60 "$RUNNER_TEMP/all.log"; }
for side in "new form" "old form"; do
  git checkout -q "$([ "$side" = "new form" ] && echo "$new" || echo "$old")" -- $file; sed -i "$break" $file; git diff --quiet HEAD -- $file && { echo "EVIDENCE #$pr: the break does not apply"; exit 2; }
  build "$side, broken"; one "$side, the fact never comes" "$([ "$side" = "new form" ] && echo fail || echo "no end")" $test $limit
done
git checkout -q "$new" -- $file
rc=0; cargo fmt -p omp-shell -- --check > "$RUNNER_TEMP/fmt.log" 2>&1 || rc=$?; echo "EVIDENCE #$pr cargo fmt --check: exit $rc"; head -30 "$RUNNER_TEMP/fmt.log"; [ $rc = 0 ] || wrong=1
rc=0; cargo clippy -p omp-shell "${target[@]}" --message-format short > "$RUNNER_TEMP/clippy.log" 2>&1 || rc=$?
echo "EVIDENCE #$pr clippy: exit $rc, $(grep -c "^$file:" "$RUNNER_TEMP/clippy.log") lines about the file"; grep "^$file:" "$RUNNER_TEMP/clippy.log" | head; exit $wrong
