cybermonklabs/legion#6963 now pins the release that carries the approved member, `v18.18.6-sami.20261204-164134` (dispatch://LINUX-2309/comment/beed74e0-fbfb-4207-b5c0-d736edabbea5).

### Head
- `linux-2309/fallback` = `27511c187d2daee24be74448a3d2bc7e92b8d558`, a fast-forward of `1275cfb65a`. No force was used.
- I pushed it with the implement App's credential (broker `GITHUB_WRITE`). The merge carries main's 22 `.github/workflows` changes, and GitHub refused the push from the reviewer App, which has no `workflows` permission.
- #6963 is now `MERGEABLE`. Its state is `BLOCKED` while the checks run.

Three commits on `1275cfb65a`:
1. **`5caab86207` Merge main (`29e7d6fb`) into linux-2309/fallback.** It had one conflict, in `packages/pi-shared/src/pi-types.ts`. Main changed the comments of `HostModelRegistry` and of the extension API's `setModel`, `getThinkingLevel` and `setThinkingLevel`; this branch removed those members, and no code reads them. I kept the removal. The rest of main merged without conflict.
2. **`4376ae5e19` docs(pi-legion,pi-shared): LINUX-2425's comment lines.** These are the comment lines of LINUX-2425's pin commit (`legion/LINUX-2425`, `c8d601afc5`) in `pi-legion` and `pi-shared`, comment lines only (checked with `git diff -U0`).
   - They are kept wherever this branch still has the code they describe: `extensions/legion.ts` and `legion.test.ts`, `src/turn-end.ts`, `src/turn-outcome.test.ts`, and pi-shared's `agent-stream.ts`, `omp-host.d.ts`, `phase-reminder.ts`, `pi-types.ts`, `provider-refusal.ts` and `test/omp-harness.ts`.
   - Where a comment names a pin or an Oh My Pi line, it now names it at `164134`. I found each cited block at the new release, or for `provider-refusal.ts` the `Request failed: ` reason line, `turn-recovery.ts:3455`. `packages/ai/src/types.ts` and `anthropic.ts` have the same lines as at `060243`.
   - Not taken: the comments of code this branch removed (`cyber-policy-ladder.ts`, `refusal-fallback-pane.ts`, the model fallback's own switch in `model-fallback.ts`, `HostModelRegistry` and `setModel`).
3. **`27511c187d` fix(daemon): the pin.**
   - `.omp-pin` is `github:cybermonklabs/oh-my-pi@18.18.6-sami.20261204-164134`.
   - `ARG OMP_SHA256` in `packages/daemon/docker/worker.Dockerfile`, and its "read at its … pin" line, give `ccba0b8cd590158e1a2dd44de7450e19ff3e740384b0a44215d6250ac5a28bfa`.
   - The Oh My Pi row's `digest` in `.github/ci-tools.yaml` gives the same value.
   - `docs/kubernetes.md:14090` names the new pin, with the lease wait's code as LINUX-2425 read it (`claimOpenedSession`, `SESSION_OPEN_CLAIM_WAIT_MS`; both are present at `164134`).
   - A daemon `.changes` entry lists the releases since `095017`. It says the SQL session store's files are unchanged since that pin, so no owner run is needed.

### Checks at `27511c187d`
CHECKS

### Not changed
LINUX-2425's commit also rewrote, for its own pin, comments in `packages/pi-envoy` and the daemon:
- `card-wake.ts`, `card-wake.test.ts` and `card-delivery-omp.test.ts` in `packages/pi-envoy`;
- `internal/ompsessions/scan.go` and `internal/testbin/natives.go` in the daemon.

The comments in `card-wake.ts` and `card-delivery-omp.test.ts` still name "the pinned build (18.18.6-sami.20261203-095017)" and its line numbers. Those files are outside the scope you gave this step (the pin, and LINUX-2425's lines in `pi-legion` and `pi-shared`), so they still describe the old pin.
