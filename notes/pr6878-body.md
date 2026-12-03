## What this changes

Sami's one rule for every model fallback (dispatch://LINUX-2296/comment/7ff463a6-225f-4e14-9e4b-3f213e7eff98; the decision: dispatch://LINUX-2296/comment/8017cbf9-9a61-4e3f-b572-eee92cdea7b2): a failed turn goes on in the same session on the next model of the chain, the failed model takes a fixed cooldown, and when the cooldown ends the next turn goes back to the session's own model. Nothing else ends a cooldown.

#6849's daemon commit (efc43013, "OpenAI's cyber_policy refusal clears and goes on the provider-error ladder") makes the daemon send a `cyber_policy` refusal's task again on the provider-error ladder, so it fails no claim for it any more. The older daemon code that held a claim a `cyber_policy` refusal failed is dead since that commit. This pull request removes it and releases the claims held today.

Removed:
- `claims.held_for` is no longer read or written (the claim store's `storedCause`/`heldFor`, `supervise.DecodeCause`, record's `RoleClaim.FailureCause`).
- The machine no longer refuses the daemon's own retry of a held claim (`ErrHeldForCyberPolicy`, `Claim.RetryHeld`, `Claim.CyberPolicyRefusal`), and no retry of such a claim forces a new session (`freshSession`).
- The `decided` start: `record.SuperviseRequest.Decided`, `supervise.RequestRetry.Decided`, `workflow.Engine.StartPromotedArchitect`, the `decided` start mark.
- The outbox's `heldStartRefused` and `retryRefused`, admission's pass over a held claim (`owedOf`), and the owner-acceptance repair's pass over one.
- The controller keeper's exception (`Claim.KeeperRetries`, `RetryCommand`, the keeper's and the liveness sweep's "held" lines, the compaction refusal's `startsAgainOf`). The keeper retries every failed controller, and the operator's retry of the controller is refused as for every controller.
- The notice clause "it does not start again by itself" (`noStartOfItsOwn`).
- Comments and docs that promised the hold: the cyber-policy contract entry's text, `docs/kubernetes.md`, the troubleshooting page.

Store migration `20261202200423_release_cyber_policy_holds` clears `held_for` on every claim and takes the `decided` key off every queued supervise row (this release's decoder refuses a key it has no field for). Each held claim then reads as failed under `provider_error`, with its session and its failure sentence, and every start retries it on that session: a role's next phase start, a re-admission, a production check's look, the architect's retry of the held phase, the operator's `legion claims retry`, and the controller keeper. The refused model's cooldown in the session decides when the session goes back to that model.

## Order

This branch builds on cybermonklabs/legion#6849 and merges it: it carries #6849's daemon commit (`3a5bec1f` here, the same change as #6849's `80f324ec`), merges #6849's branch at its head (`109ca7928`, where pi-legion records a refusal Oh My Pi left where it is with `ctx.models.recordFailure` and makes no switch), and merges `main` at `e6bc1bf8`. It should merge after #6849. Each conflict of those merges keeps this branch's removal of the hold, and #6849's text where only #6849 changed it; in the store tests it keeps `main`'s way of naming the migrations above an older one. The merge of `109ca7928` had one conflict, in the daemon's changelog fragment `LINUX-2309-Fixed-20261202-181000.yaml`: it keeps this branch's removal of the sentence on the hold an earlier daemon's claim keeps, and #6849's new sentence on the router.

Since `main`'s `e6bc1bf8` (#6838), the store tests that roll a database back to an older release run the way back of every migration above it. This migration now carries one, as the others do: it deletes its version row alone (`runTheReleaseHoldsWayBack` runs it in those chains, after the way back of `20261203030000_merged_into_issue_base`).

Issue: dispatch://LINUX-2309.

## Test files

The test files of packages/pi-shared, packages/pi-legion and packages/pi-envoy that this pull request adds or changes, all of them #6849's, which this branch merges:
- `packages/pi-shared/src/provider-refusal.test.ts`
- `packages/pi-legion/src/model-fallback.test.ts`
- `packages/pi-legion/extensions/legion.test.ts`
- `packages/pi-legion/extensions/legion-model-fallback-omp.test.ts`
- `packages/pi-envoy/extensions/envoy.test.ts`

Go test files of this branch's own change, under `packages/daemon/internal/`: `supervise/cyberpolicy_test.go`, `daemon/cyber_policy_retry_test.go`, `daemon/left_session_claims_test.go`, `daemon/outbox_start_left_test.go`, `store/migration_20261202200423_test.go` (new), `store/migration_20261125223008_test.go`, `store/migration_20261201223437_test.go`, `store/migration_20261201223438_test.go`, `store/migration_20261202072600_test.go`, `store/migration_20261202160500_test.go`, `admit/cyber_policy_hold_test.go`, `admit/admit_test.go`, `admit/label_test.go`, `api/compact_test.go`, `api/freshsession_test.go`, `api/left_session_claims_test.go`, `workflow/cyber_policy_notice_test.go`, `workflow/merge_forward_owed_test.go`, `textcheck/role_for_readers_test.go`, `textcheck/running_steps_readers_test.go`; and #6849's.

## How it was tested

Every run is a Kubernetes Job of `builds-linux` (`run-legion-tests.sh <sha> <label> <command>`), as in #6849, at the head `d6fea3042`. The control is `main` `e6bc1bf8` with this head's test files (`81575f1d`, scratch branch `linux-2309/legion6849-control-6878`). The real-binary rows of `legion-model-fallback-omp.test.ts` skip while `.omp-pin` names the release before the router, as #6849's body says.

| Job | Commit | pi-shared bun | pi-legion bun | pi-envoy bun | typecheck (pi-shared, pi-legion, pi-envoy) | Go (top-level) |
| --- | --- | --- | --- | --- | --- | --- |
| `legion6849-h6-bun` | head `249d5aa2d` | 31 pass, 0 fail | 266 pass, 0 fail | 1060 pass, 8 skip, 1 fail¹ | 0, 0, 0 | |
| `legion6849-c6-bun` | control `59f1b43f` | 22 pass, 9 fail | 234 pass, 32 fail | 1047 pass, 8 skip, 14 fail | 2, 2, 0 | |
| `legion6849-h6-gosup` | head | | | | | supervise 920 pass; api 790 pass, 2 skip; store/... 551 pass |
| `legion6849-c6-gosup` | control | | | | | supervise 6 fail; api 3 fail; store/... 6 fail |
| `legion6849-h6-godaemon` | head | | | | | daemon 1876 pass, 255 fail², 3 skip |
| `legion6849-c6-godaemon` | control | | | | | daemon 259 fail |
| `legion6849-h6-goextra` | head | | | | | admit, workflow, textcheck, record: 1967 pass, 4 fail² |
| `legion6849-c6-goextra` | control | | | | | 17 fail |

¹ "envoy OMP extension > AskGate > a record that cannot be written after a switch reaches the user as a notice", which fails at the control too.
² Each fails at the control with the same name: the 255 daemon rows are the same as at #6849's head, and the 4 are admit `TestCapturedDispatchTodoEventAdmitsAndProjectsActiveSlot` and workflow `TestAPullRequestHeadRepositoryControlsIssueAttribution`, `TestCapturedApprovedReviewFlowsThroughConsumeToAccepting`, `TestCapturedArtifactVersionAndApprovalFlowThroughConsume`. No row fails at the head and passes at the control in any Job.

This branch's own rows that fail at `main` with its test files: store `TestTheReleaseOfTheCyberPolicyHoldsLeavesFailedClaimsAndStartsThatDecode` (the migration releases a claim held for `cyber_policy`, and its way back and roll-forward); daemon `TestAHeldClaimAndADecidedStartTheReleaseBeforeWroteRunOnceTheMigrationRuns`, `TestAStartRowRetriesAClaimAnEarlierDaemonHeldForCyberPolicy`, `TestTheKeeperRetriesAControllerAnEarlierDaemonHeldForCyberPolicy`; supervise `TestEveryRetryResumesAClaimAnEarlierDaemonHeldForCyberPolicy`, `TestTheKeeperRetriesAControllerAnEarlierDaemonHeldForCyberPolicy`; api `TestACompactionOfAControllerFailedForCyberPolicyNamesItsKeeper`, `TestTheOperatorsRetryOfAControllerFailedForCyberPolicyIsRefused`; admit `TestTheRepairStartsAWorkerAnEarlierDaemonHeldForCyberPolicy`; workflow `TestAWorkerDiedForCyberPolicyPromisesWhatAnyFailuresPromises`, `TestAProductionCheckRoleFailedForCyberPolicyNamesTheLookThatRetriesIt`, `TestTheWorkerDiedOfARoleTheMergeIsOwedToNamesTheMergeLast`; and the store way-back chains that now run this migration's way back. #6849's rows fail there too.

At the earlier head `87eaac36` four store way-back tests failed, since this migration had no way back for the chains `main`'s `e6bc1bf8` runs; that result is recorded as a fail, and this head fixes it.


## Rollback

Safe. The column `claims.held_for` stays, empty on every row, so the release before runs on this database as it stands: it reads each released claim as failed under `provider_error` and holds none, and reads a start with no `decided` as one nobody decided. The migration's way back deletes its version row alone (`docs/rollbacks/20261202200423_release_cyber_policy_holds.md`); stop every daemon of the database before you run it. The roll-forward then runs the migration again, and clears a `held_for` and takes off a `decided` that the release before wrote meanwhile.

## Check results

- Check c-legion-tests (before_merge): pass at 249d5aa2d033fdb12f60d9259cc9aff973c77547, recorded with no role of the issue. Head 249d5aa2d: - pi-shared 31 pass, 0 fail; pi-legion 266 pass, 0 fail;…

