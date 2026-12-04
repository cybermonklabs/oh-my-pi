`sami` is merged into the member, as dispatch://LINUX-2309/comment/64823043-88da-47ea-9133-fdb7661d413a asks. No release was cut.

### Head
- `legion/LINUX-2309-v6` = `d40fa4e172ead771c759194e19ed9a21edf27e4d`, a plain push over `ba27aa1d` (it descends from it). The same commit is on `legion/LINUX-2309-v11-merge`.
- Merge commit `078ddc69848ddb5a84c969451c8d79838c3655f8`, parents `ba27aa1d` (the approved member) and `0a63f7b903a863a6d2bbdeeddb71c04026e3e8a7` (`sami`'s tip when I fetched it, `v18.18.6-sami.20261204-094212`, which holds `8eeb88bcd9`). No rebase and no squash.
- Three commits after the merge change tests only: `3e43e338ed`, `d5f297ab49`, `d40fa4e172` (below).

### The merge, with each conflict and its resolution
The whole remerge diff is dispatch://LINUX-2309/artifact/remerge-diff-078ddc6984-txt (`git show --remerge-diff 078ddc6984`, 1,664 lines). The merge found 31 conflict blocks in 7 files. Each resolution keeps both sides and keeps R3 of spec v16: a session's requested model stays apart from the route that serves it, only the router writes the route, the route is fixed for a run, and no input ends a cooldown.

| File | Block | Resolution |
|---|---|---|
| `packages/agent/src/agent-loop.ts` | 1, the ending before a model call | The member's `resumeTail`, which the loop reads again, and `owesModelCall`, with `sami`'s `lastMessage` and staged-input parameters. `lastMessage` is read again after a route installs rebuilt history. |
| | 2, the first steering dequeue | The member's `if (!routeStop)` kept around `sami`'s record-only failure path. A route stop now records its input through `sami`'s `emitRecordOnly` too. |
| `packages/agent/src/agent.ts` | 1, `syncContextBeforeModelCall` | The tools follow the run's route (`run.model`). The prompt record moved into the loop, as `sami` did. |
| `packages/coding-agent/src/session/agent-session.ts` | 1, imports | The member's route types kept. `AgentPreModelCallStop` dropped, because nothing uses it, as at `sami`. |
| | 2, `PromptDispatchOutcome` | `sami`'s setup fields plus the member's `routeStop`. `sami`'s admission and aside types kept. |
| | 3, hook registration | The member's cooldown guard and route hook kept, and `sami`'s `providerFallbacks.sync` hook added. The hook that left a closed route stays removed: the router serves the turn. |
| | 4, `#handleAgentEvent` | The member's run count and route-stop record kept. `sami`'s clear of a drained aside moved into the `agent_end` branch. |
| | 5-7, image description notice | Both kept. The signature is (images, signal, model, deferSave). |
| | 8, `#dispatchPrompt` admission | `sami`'s `#onQueuedPromptAdmitted` kept, without its end of the `cyber_policy` hold: under R3 no input ends a cooldown. `releaseClosureOnAdmission` was removed on every path. |
| | 9-10, prompt images | The member's image route (the run's likely route) kept, with `sami`'s withdrawal checks, admission signal and `deferSave`. |
| | 11, `promptCustomMessage` | `sami`'s outcome and run-setup tracking kept, without the end of the hold. |
| | 12, prompt setup | `sami`'s wait for the prewalk rollback kept. `maybeRestoreRetryFallbackPrimary` stays removed: the router returns to the requested model. |
| | 13, @mention images | The member's likely route kept. |
| | 14-16, model switch | The member's `#followModelSwitch` split, so that `#publishModelSwitch` runs synchronously. `sami`'s `#setModelWithProviderSessionReset` and `#selectModelWithProviderSessionReset` now write only the requested model, and keep `sami`'s revision and callbacks. The route follows between runs through `#serveRequestedRoute`. |
| `packages/coding-agent/src/session/model-controls.ts` | 1, host interface | `sami`'s selection callbacks plus the member's `applyThinkingLevel`. `clearActiveRetryFallback` stays removed. |
| | 2, `restoreThinkingLevel` | `sami`'s `#resolvePinnedThinkingLevel`, with the member's `host.applyThinkingLevel`. |
| | 3, `setPreparedTemporaryModel` | `sami`'s split kept, without clearing the cooldown or the retry fallback (the member's rule). |
| | 4, helpers | `sami`'s `#resolvePinnedThinkingLevel` kept. `#applyThinkingLevelToAgent` stays removed. |
| `packages/coding-agent/src/session/session-provider-boundary.ts` | 1, `buildImageDescriptionNotice` | Both sides' parameters: (images, signal, model, deferSave, discardSignal). |
| `packages/coding-agent/src/session/session-tools.ts` | 1, `syncAfterModelChange` | The member's mutation queue and append-only check, with `sami`'s `isCurrent` and `preserveHeldSettings`. |
| | 2, `#prepareBaseSystemPrompt` | The member's re-render loop, with `sami`'s held settings set back. |
| `packages/coding-agent/src/session/turn-recovery.ts` | 1-5, usage fallback, `applyRetryFallbackCandidate`, `#tryRetryModelFallback` | The member's sides. The usage preflight cools the spent route and switches no model, so `sami`'s queued fallback selection has nothing to decide. |

**Merged code that the merge commit also changed, for R3.** These lines merged without a conflict, but each wrote a model outside the router or ended a hold:
- `agent-session.ts`: `sami`'s `#applyQueuedUsageFallback` is removed, with its queue state and its settle and adoption paths (`#explicitThinkingSelectionRevision`, `preservesInputSelection`, `QueuedUsageFallbackSelection`). It was a provisional switch of the model when a queued input's usage preflight found the model spent. The queued preflight keeps its abort on withdrawal. Under R3 the preflight cools the spent route, the call guard holds a request to it, and the next run's route hook serves the fallback.
- `agent-session.ts`: the switch of a tagged prewalk writes and restores the requested model, and its delivery reads the route it left.
- `agent-loop.ts`: after the run's hook installs a route, the run reads its prompt cache key again. Before this, the old route's key went out with the new route's requests.
- `model-controls.ts`: the `setThinkingLevel` option that only the removed switch used is removed.
- `docs/extensions.md`: the withdrawal notes follow R3: no input ends a hold, and there is no tentative usage fallback.

**Tests changed after the merge.** No source changed after the merge. Each test below kept its scenario; it had pinned a model switch outside the router, or an input ending the hold, so it now asserts the R3 outcome of the same scenario:
- `3e43e338ed`, `extension-send-user-input.test.ts` W10d: an outside input no longer ends the `cyber_policy` hold.
- `d5f297ab49`, `agent-session-retry-fallback.test.ts` (20 tests: the queued and queue-only usage fallback, "cancels a usage fallback owned only by …", the SDK-fitted queue-only fallback, "tagged opening credential preflight uses the configured fallback"): the preflight cools the spent primary and switches nothing. A withdrawal during the usage read cools nothing and leaves nothing to roll back. A delivered input is held by the guard, the next run serves the fallback, and the session still requests the primary, with no `model_change` entry.
- `d5f297ab49`, `agent-session-prewalk-auto.test.ts` (7 tests: the P2 cache-key tests and the withdrawal and delivery tests): the tagged follow-up's prewalk switch writes only the requested model. The run in flight keeps its route and effort, and the route follows in the next run.
- `d5f297ab49`, `agent-session-withdraw-queued.test.ts` H1: no input, withdrawn or not, ends the hold or releases the advisor's held batch. The assertion that the advisor's held backlog is above 0 was dropped: the advisor's route stop keeps the batch outside `backlog`.
- `d40fa4e172`, `agent-session-retry-fallback.test.ts`, "accepted held settings": the render number of the fallback's prompt is matched as `/^edit:replace:\d+$/`. The route's switch renders that prompt twice more than `sami`'s provisional switch did.

### The member's files that the merge changes
`git diff ba27aa1d d40fa4e172` changes 117 files, 29 of them among the member's 175 (5,664 lines added and 872 removed in those 29). They are the 29 files that `sami`'s 72 commits touch:

`docs/extensions.md`, `packages/agent/src/agent-loop.ts`, `packages/agent/src/agent.ts`, `packages/agent/src/types.ts`, `packages/coding-agent/CHANGELOG.md`, `packages/coding-agent/src/extensibility/extensions/runner.ts`, `packages/coding-agent/src/extensibility/extensions/types.ts`, `packages/coding-agent/src/modes/acp/acp-agent.ts`, `packages/coding-agent/src/modes/controllers/extension-ui-controller.ts`, `packages/coding-agent/src/modes/interactive-mode.ts`, `packages/coding-agent/src/modes/rpc/rpc-mode.ts`, `packages/coding-agent/src/modes/rpc/rpc-prompt-results.ts`, `packages/coding-agent/src/modes/runtime-init.ts`, `packages/coding-agent/src/sdk.ts`, `packages/coding-agent/src/session/agent-session-types.ts`, `packages/coding-agent/src/session/agent-session.ts`, `packages/coding-agent/src/session/model-controls.ts`, `packages/coding-agent/src/session/prewalk.ts`, `packages/coding-agent/src/session/session-maintenance.ts`, `packages/coding-agent/src/session/session-provider-boundary.ts`, `packages/coding-agent/src/session/session-tools.ts`, `packages/coding-agent/src/session/turn-recovery.ts`, `packages/coding-agent/src/task/index.ts`, `packages/coding-agent/src/task/structured-subagent.ts`, `packages/coding-agent/src/tools/index.ts`, `packages/coding-agent/test/agent-session-queued-policy.test.ts`, `packages/coding-agent/test/agent-session-retry-fallback.test.ts`, `packages/coding-agent/test/agent-session-tool-rebuild-skip.test.ts`, `packages/coding-agent/test/prefix-binding-tool-roster.test.ts`.

The other 88 files are `sami`'s own and are outside the member's 175.

### Who wrote it
A Claude Opus 5.5 subagent made the merge and its resolutions. A second subagent, asked on Claude Opus 5.5, changed the tests after the merge. The harness's record says that the gateway served the second one on `anthropic/claude-sonnet-5-5`. Neither of them is an OpenAI or Kimi model.

### Tests at `d40fa4e172`
The Jobs use the native addon of `v18.18.6-sami.20261204-094212`, built from `sami`'s tip.

| Job | Files | Pass | Fail | Skip | check:types |
|---|---|---|---|---|---|
| `r17fix-8` (`linux-2309-omp-test-n2xrx`) | the 30 row files | 191 | 0 | 0 | not run |
| `r17fix-4` (`btv2x`) | list, 73 files | 1,325 | 0 | 6 | not run |
| `r17fix-5` (`2gtmp`) | list, 62 files | 1,179 | 1 | 0 | not run |
| `r17fix-6` (`lr7lg`) | list, 68 files | 767 | 0 | 13 | not run |
| `r17fix-7` (`jfzjh`) | list, 68 files | 1,347 | 0 | 298 | no errors in 5,608 files |

All 301 files of the list at the merge, the 30 row files among them: 4,809 pass, 1 fail, 317 skip. The list is `make-list.sh` at the merge, which now also takes `sami`'s new test files of those areas.

The one failure is the 5 s timeout of `agent-session-snapcompact-trigger-room.test.ts`, "re-renders toward 60% of the trigger, dropping the oldest frames when a render overshoots". Its file ran alone four times at each of three commits, with all 12 Jobs at the same time:

| Commit | Run 1 | Run 2 | Run 3 | Run 4 |
|---|---|---|---|---|
| merge head `d40fa4e172` (`nlg6t`, `7gbbx`, `qfrnm`, `jt8nd`) | fail, 5,362 ms | fail, 5,952 ms (and "lands a real archive …", 5,062 ms) | pass | fail, 5,205 ms |
| `sami`'s tip `0a63f7b903` (`mfskl`, `djl9l`, `v4jn8`, `khjc2`) | fail, 5,004 ms (and two more of its tests, 7,739 and 5,930 ms) | pass | pass | pass |
| member `ba27aa1d` (`6bk9c`, `w8src`, `hgpwk`, `5v4hx`) | pass | fail, 6,025 ms | fail, 5,933 ms | pass |

It fails at `sami`'s tip and at the member too, and no change of the merge touches it. Before the fixes after the merge, the first run at the merge commit also showed the 28 failures that those test commits fix. Each of those tests passed at `sami`'s tip (`r16merge-sami-2`, 343 pass, 0 fail), and none of them fails now.
