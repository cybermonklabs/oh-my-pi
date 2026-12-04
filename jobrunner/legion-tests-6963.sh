set -u
rc=0
run() { echo "=== RUN $*"; "$@"; local c=$?; echo "=== END $* : exit $c"; [ "$c" -eq 0 ] || rc=1; }
if [ -n "${CONTROL_TESTS_FROM:-}" ]; then
  echo "=== CONTROL: head's test files from $CONTROL_TESTS_FROM"
  git fetch -q --filter=blob:none origin "$CONTROL_TESTS_FROM"
  git checkout "$CONTROL_TESTS_FROM" -- \
    packages/pi-shared/src/provider-refusal.test.ts packages/pi-shared/src/stall-watchdog.test.ts \
    packages/pi-legion/src/model-fallback.test.ts packages/pi-legion/extensions/legion.test.ts packages/pi-legion/src/turn-outcome.test.ts \
    packages/pi-legion/src/stall-abort.test.ts packages/pi-legion/src/stall-evidence.test.ts packages/pi-legion/src/stall-exits.test.ts \
    packages/pi-envoy/extensions/envoy.test.ts packages/pi-envoy/src/card-wake.test.ts \
    packages/daemon/internal/supervise/cyberpolicy_test.go packages/daemon/internal/supervise/providererror_test.go \
    packages/daemon/internal/api/turn_outcome_test.go
  git status --short
fi
(cd packages/pi-shared && run bun test src/provider-refusal.test.ts src/stall-watchdog.test.ts)
(cd packages/pi-legion && run bun test src/model-fallback.test.ts extensions/legion.test.ts src/turn-outcome.test.ts src/stall-abort.test.ts src/stall-evidence.test.ts src/stall-exits.test.ts)
(cd packages/pi-envoy && run bun test extensions/envoy.test.ts -t "a person's direct message")
(cd packages/pi-envoy && run bun test src/card-wake.test.ts)
for p in pi-shared pi-legion pi-envoy; do (cd packages/$p && run bunx tsc --noEmit) || rc=1; done
(cd packages/daemon && run go build ./... && run go test -run '^$' ./...) || rc=1
(cd packages/daemon && run go test -count=1 -v ./internal/supervise/ -run '^(TestAPluginTurnRefusedForCyberPolicyFailsNothingAndTheQueuedTaskGoes|TestALateCyberPolicyReportLeavesTheLadderOfTheRacingPromptAsItIs|TestOnlyADecidedRetryLaunchesTheAgentOfAHeldClaimAgain|TestTheOperatorsRetryStartsAHeldControllerInANewSession|TestARefusedAdmissionLeavesTheSessionARetryInANewSessionWouldLeaveBehind|TestOneClassificationNamesAProviderErrorAndDecidesItsFailure|TestACyberPolicyRefusalIsSentAgainOnTheLadderWhateverItsStatus)$') || rc=1
(cd packages/daemon && run go test -count=1 -v ./internal/api/ -run '^(TestAnUnpromptedTurnsCyberPolicyCodeFailsNothingWhateverItsStatus)$') || rc=1
echo "=== LEGION TESTS rc=$rc"
exit $rc
