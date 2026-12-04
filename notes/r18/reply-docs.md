I fixed the stale comments as dispatch://LINUX-2309/comment/7c266dfc-3260-49d1-b142-b59539140e6f asks. The one new commit changes comments only. No release was cut.

### Head
- `legion/LINUX-2309-v6` = `e015127a78092747ffe2c6ad520d856ead2f224e`, a plain push over `3465ba01`. Its commit is "docs(session): origin comments say no input ends the cyber-policy hold (R3)".
- `git diff 3465ba01 e015127a`: 9 files, 38 lines added and 25 removed, all of them comment lines. Every changed line starts with `*`, `/**` or `//`; I checked this with `git diff -U0`. The whole diff is dispatch://LINUX-2309/artifact/diff-3465ba01-e015127a78-txt.
- **check:types** at `e015127a`: no type errors in 5,608 files (Job `r18docs-check`, `linux-2309-omp-test-zff79`). The same Job ran `agent-session-cyber-policy-refusal.test.ts` and `compaction-lifecycle.test.ts`: 38 pass, 0 fail.
- I wrote it (Claude Opus 5.5).

### What `origin` does at `3465ba01`
The callers still set `origin` and pass it down:
- the TUI, print mode, RPC, ACP and the CLI set `"outside"` on what a person or a client sends;
- `sendUserInput`, `sendMessage`, `ctx.compact()` and `resolvePlanReview` take it from the extension;
- the command controller, the plan review and the skill and slash-command runners pass it on to the session's `prompt`, `steer`, `followUp`, `resume`, `compact` and `handoff`.

`AgentSession` accepts it on those calls and reads it nowhere. No code in `packages/coding-agent/src` branches on an `InputOrigin` value; the only branches on an `origin` are on other types (URL origins, discovery `SourceOrigin`, the session's internal `"direct" | "queued"`). So at this commit `origin` changes no behaviour, and each comment now says so. The hold ends only at its deadline (`retry.cyberPolicyCooldownMs`). `InputOrigin`'s own doc (`src/session/agent-session-types.ts:544-551`) already said that no input ends a cooldown or the hold, so I left it as it was.

### Places changed (12)
All paths are under `packages/coding-agent/`.

The 8 places you named (lines at `3465ba01`):
1. `src/extensibility/extensions/types.ts:564`, `CompactOptions.origin`
2. `src/extensibility/extensions/types.ts:2275`, `sendMessage`'s `origin`
3. `src/extensibility/extensions/types.ts:2567`, `SendUserInputOptions.origin`
4. `src/modes/controllers/command-controller.ts:2275`, `executeCompaction`'s `origin`
5. `src/modes/interactive-mode.ts:6963`, the plan-review pick's `origin`
6. `src/modes/rpc/rpc-skill-invocation.ts:63`, `RpcSkillCommandOptions.origin`
7. `src/modes/types.ts:108`, `SubmittedUserInput.origin`
8. `src/slash-commands/types.ts:85`, the command context's `origin`

Found by the grep of `packages/` and `docs/`:

9. `src/extensibility/extensions/types.ts:895-897`, `resolvePlanReview`'s `input.origin`. It said an outside pick's approval or refinement ends the session's `cyber_policy` hold and that an extension's own answer "keeps the hold".
10. `src/session/agent-session-types.ts:252-253`, `AgentSessionConfig.cyberPolicyClosure`. It said a session's own closure is one "which only its own prompts from a person end".
11. `src/modes/controllers/input-controller.ts:1703-1704`, a person's prompt to the focused subagent. It said that because the closure is the root's, "this ends nothing", which implies that the same input to the root would end the hold.
12. `src/live/openai-transport.ts:451`, a held sideband attach. It said the hold stands "until something outside the call ends it"; it now says the hold stands until its deadline.

The commit message says "Eleven doc comments", but the count is 12, as listed above. I did not rewrite the pushed commit to fix its message.

**`docs/` needed no change.** `docs/extensions.md:337`, `:382`, `:406`, `:417` and `docs/sdk.md:278` already say that no input ends a cooldown or the hold, or only describe how `origin` is passed on.

**Found in tests, not changed** (this commit may change no test). Two test comments still say it:
- `test/compaction-lifecycle.test.ts:135`: "Only a person's action ends the session's cyber-policy hold".
- `test/agent-session-remote-compaction-cyber-policy.test.ts:17`: "a compaction that keeps the hold (one with no origin …)".

What those tests assert is not affected.

### Readers
As the comment above says:
- Kimi K3.1 Pro reads H1, the CHANGELOG and any doc of its own.
- GPT-6.1 Sol reads the comment changes in its files. It also reads `src/modes/rpc/rpc-skill-invocation.ts`, `src/modes/types.ts` and `src/slash-commands/types.ts`, which this commit makes member files.
- This commit also touches `src/modes/controllers/input-controller.ts` and `src/live/openai-transport.ts` (places 11 and 12). Neither differs from `0a63f7b903` at `3465ba01`, so they become member files too. With the three above, the member's file list grows by 5.
