# Existing tests changed or removed on legion/LINUX-2309-v6-tests (TestsV6)

| File | Test | Change | Design reason |
|---|---|---|---|
| agent-session-cyber-policy-refusal | 12 tests: an extension's delivery, a typed extension command, a custom relay message, sendUserInput of a prompt/skill/built-in's prompt, sendUserInput of a built-in, a person's compact/handoff/navigateTree, a loop iteration, an RPC client's steer/follow-up | removed | the hold ending on outside input is deleted |
| same | "no input ends the hold…", "a queued follow-up and a client's steer leave the hold…", "ends the hold by its time alone…" | added | the hold ends by its time only; guards the route-stop run loop (bug 10) |
| same | all-OpenAI chain, walk, automatic turn, keeps-the-hold, in-flight run, subagent shares closure | rewritten | turns end on the model_cooldown stop; no input ends the hold; triggerTurn rejects ModelCooldownError |
| agent-session-retry-fallback-alias-restore | the one test | rewritten | initialRetryFallback gone; requested vs serving, return after cooldown |
| sdk-model-selection | ~33 startup-walk tests | rewritten | startup writes only the requested model; tests read requestedModel and the first run's route |
| same | refresh-adds-absent-model x4 -> 1; revived level x2 -> 1 | merged | an absent model reads as its chain (SrcV6 ruling) |
| agent-session-retry-fallback | "continues a startup-owned role fallback chain…", "keeps a startup fallback instead of restoring a primary…" | removed | initialRetryFallback |
| same | classifier-refusal pin; new-session notice; 4 effort tests | rewritten | return after cooldown; requested effort kept, route effort read from the request |
| same | "terminates a refusal walk across chains…", "starts a fresh refusal walk… after an abort…" | rewritten | a classifier refusal cools nothing; next turn starts on the requested model (SrcV6 q22) |
| same | "walks a refusal on an Anthropic fallback…" | rewritten (model_change check) | model_change records only the requested model |
| same | "normalizes suppression by base selector, and a model refresh keeps it…" | rewritten | a cooldown ends at its deadline only |
| same | "keeps attribution on a served fallback while the next candidate is unproven" | fixture: retry.maxDelayMs 1000 | the turn would wait 5 min for the soonest cooldown |
| agent-session-retry-fallback-usage-walk | first 3 tests | rewritten | model_change only requested; return after cooldown; requested effort on the next fallback |
| same | "keeps the walk's chain after a switch…", "makes no switch, and pins the fallback in use…" | removed | pinned fallback / recorded walk chain deleted |
| agent-session-retry-cap | cyber test; advisor hold test | rewritten | the stop; no input ends the hold |
| same | OpenCode Go long usage limit | rewritten | candidates are the requested model's own chain (SrcV6 q23): requested = role primary |
| agent-session-prewalk | /new restore | rewritten | on the fallback the session's level is the requested one |
| advisor-auto-thinking | the :auto fallback rows (3 -> 2) | rewritten | revert policy gone; return at fixed effort once the cooldown ends; cooldowns cleared between cases |
| advisor-fallback-alias-cooldown | the one test | fixture: retry.maxRetries 0 | sami's same-model retry first; the test is about the walk past the alias |
| task/subagent-revive-startup-fallback | whole file | rewritten | startup fallback gone; absent model reads as its chain |
| task/subagent-unavailable-model | startup-fallback follow-up test | removed | startupModelFallback gone |
| task/subagent-unavailable-model-session | 9 tests | rewritten | spawn fails on its key under an empty chain; startup reason text gone |
| task/subagent-spawn-spec | absent-parts check | rewritten | spec has no startupFallback part |
| task/persisted-revive | 3 registry fakes; 2 exit-code asserts carry the error | fixture | router and model-call guard read cooldowns |
| task/subagent-revive-behaviour | warm/cold comparison | fixture: cooldowns cleared between wakes | registry keeps cooldowns for the process |
| cyber-policy-closure | session-trees script | rewritten | no end(); a hold ends by its clock |
| agent-session-wire-retry-requests | beforeEach | fixture: cooldowns cleared | registry keeps cooldowns |
| sdk-late-usage-minimal | budget test | rewritten | a switch goes through session.setModel (requested), not agent.setModel |
| advisor/closed-route-hold (by MemberV6 before me) | whole file | removed | advisor pre-batch hold deleted |
| turn-recovery-replay-unsafe (by MemberV6) | 3 applyRetryFallbackCandidate tests; 4 spies | removed / moved | method gone |
| task/result-summary | "names the fallback model that served the run and the model it requested"; "keeps a selector in the fallback reason from closing the model line early" | rewritten; removed | resolvedModelFallbackReason removed (SrcV6) |
| task/subagent-unavailable-model | "reports the route a runtime hop moved the run to as a fallback" | rewritten | resolvedModelFallbackReason removed |
| agent-session-retry-fallback-usage-walk | "wraps around the chain in the step past a spent fallback after a long usage limit" | removed | a model inside another model's chain is not continued by it (SrcV6 q23/32) |
| sdk-model-selection | "serves a pooled subagent model whose own chain is empty on the parent's model"; "serves a subagent model without working credentials whose own chain is empty on the parent's model" | rewritten | SrcV6 ruling 15: an empty own chain does not suppress the parent, the last candidate |
| task/subagent-unavailable-model-session | the 3 empty-own-chain tests with a parent (keyed, keyless provider, pool shut out) | rewritten | same ruling |
| prewalk, retry-cap, usage-walk, retry-fallback, session/infra-6974-append-only | `retry.fallbackRevertPolicy` settings | removed | the setting is gone (SrcV6 89d3a4c9) |
| compaction-speculation | fake SessionMaintenanceHost | adds chooseSideRoute (route = the named model) | side requests choose their route first (SrcV6 89d3a4c9) |
| sdk-model-selection | "runs a revived subagent's requested model at its own level, not the level a fallback run left in the transcript" | removed | SrcV6 ruling 19: old transcripts' fallback-marked thinking entries are a deleted mechanism |
| agent-session-retry-fallback | 6 usage-count tests ("honors a live fail-closed policy…", "defers usage fallback for a queued steer…", "does not degrade Fireworks Fast…", "rechecks fail-closed usage health…" ×3) and "skips usage fallbacks whose effort floor…" | counts raised by the route hook's read | SrcV6 ruling 8: the hook reads usage once more per run (a preflight "allowed" is not "not spent") |
| agent-session-retry-fallback | "keeps a steer queued during an active stream on the running run's route…" (was "defers usage fallback for a queued steer…") | rewritten | SrcV6 ruling 42: the route is fixed for the run |
| same | "sends no over-window request when a run returns to a smaller-window requested model…" (was "re-checks context before a cooldown-expiry revert…") | rewritten | SrcV6 ruling 43: compaction-to-fit at the run boundary; assert no over-window request |
| same | "hops an advisor to the chain owned by the fallback it landed on" | `from` is the plain route | SrcV6 ruling 26: route strings carry no level |
| same | "rechecks fail-closed usage health when prompt setup changes the model", "skips usage fallbacks whose effort floor…" | usage-read lists include the hook's read | ruling 8 |
| retry-fallback-usage-walk | "passes over a model that refused in the turn and a fallback at its reserve…" ×3 | rewritten | ruling 30: a reserve/short-block candidate is passed over in the route choice |
| same | credit rows: "steps a refusal past its spent fallback-credit target… (the other model first, another provider last)"; "lets the other Claude model serve when no credit target is in the chain" (was "keeps holding…"); "holds the other Claude model back for the next credit target after a spent first target" (was "answers on the model after a spent first target…") | rewritten | ruling 31: a credit holds Claude models only while one of its targets can serve |
| sdk-model-selection | "serves a deferred singleton modelPattern on its inherited default chain while it cools" (was "installs an inherited fallback chain…") | rewritten | SrcV6 ruling 44: the default chain is a tail, not the installed role chain; assert the run's route |
| retry-fallback-usage-walk | "passes over a reserve model and the provider of a long usage limit after a spent fallback, to the model after it" (was "keeps the provider of a long usage limit out of the check…"); "takes the provider of a long usage limit again in a later turn's route choice" (was "lets the check before a later call switch…") | rewritten | ruling 30: no move onto a reserve model while a later candidate serves |
| agent-session-retry-fallback | "hops an advisor to the chain owned by the fallback it landed on" | `from` keeps `:high` again | SrcV6 a2045e0f: the advisor's route change names the level it left |
| retry-fallback-usage-walk | "serves on Fable while the primary cools after a refusal finds no other route, and returns to the primary once its cooldown ends" (was "leaves the fallback in use unpinned when…") | rewritten | no pins/revert policy; a run waits for a cooling route only within retry.maxDelayMs (set 1 s, the clock stands still) |
| task/subagent-revive-behaviour | "retry fallback: the models of the attempts are the same after a warm and after a cold revive" | waits for the warm wake to settle before clearing cooldowns | the warm turn records its failure after its first request; the clear raced it (diag testsv6-diag-rv) |
| retry-fallback-usage-walk | "ends the turn with no move onto a fallback at the reserve after a spent fallback under the fail-closed reserve policy" (was "switches to a fallback at the reserve … whose check then refuses it") | rewritten | fail-closed: the route choice admits no reserve candidate (626cc25a); the pre-call check error is gone |
| agent-session-retry-fallback | "sends no over-window request …" | `compact` stubbed (`vi.spyOn(compactionModule, "compact")`), keepRecentTokens 1, sideStreamFn dropped | compaction reads the whole chain, so the fallback turn triggers a compaction at the primary's 4000-token window; that auto compaction calls compact() directly, and unstubbed it reached the real provider and timed out (diags testsv6-diag-ow5/6) |
| packages/agent compaction-pause-hold, dispatch-site-probe | the 4 remote compaction calls (generic endpoint) | model passed | IntegratorV6: requestRemoteCompaction requires opts.model so every remote compaction POST passes the pi-ai guard |
| turn-recovery-replay-unsafe | host fixture | `setModelWithProviderSessionReset` dropped | removed from TurnRecoveryHost (IntegratorV6 2b6aec7c) |
| retry-fallback-usage-walk | "asks again about the primary's reserve after a walk passed over a spent fallback" | clock moved 1 h before turn 3 | a person's switch ends no cooldown; the primary serves again once its denial cooldown has ended |
| sdk-model-selection | afterEach | clears the shared fixture registry's cooldowns | a usage cooldown an earlier test recorded routed "sends nothing to a depleted fallback…" (IntegratorV6 diag) |
| agent-session-retry-fallback | "sends no over-window request …" | the test clock runs (offset), not frozen | a 200 ms route cooldown must be able to end while the run waits for it |
| advisor-auto-thinking | "a fixed-effort advisor on an :auto fallback follows the primary's level…" / "…leaves unverified thinking unset" | the advisor runs on claude-haiku-4-5, not the primary's model | a cooldown is the whole tree's: the advisor's failure on the shared model moved the primary onto the advisor chain (IntegratorV6 diag-4, bug 47 is test-side) |
| task/result-summary | "names the fallback model that served the run and the model it requested" | regex matches the self-closed `<model … />` too | the template self-closes an element with no text (IntegratorV6) |
| agent-session-snapcompact-budget | "sizes a forced 2576px shape on OpenAI by the price the tokenizer will charge each frame" | the requested model is set too (`setModelTemporary`, with an openai-codex runtime key) | compaction sizes to the smallest window the chain reads, the requested model's included |
