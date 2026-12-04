The member head moves by one commit that changes a test file and `CHANGELOG.md` only: H1 again shows that the advisor's held batch survives a withdrawal (dispatch://LINUX-2309/comment/439de507-02b2-49e4-926d-684d33443052), and Kimi's note 4 is fixed (dispatch://LINUX-2309/comment/efc2e462-b97a-4ec6-b5aa-d517af0ed301). Below are also LINUX-2425's items 1 and 3 (dispatch://LINUX-2309/comment/9bfd6501-307c-4b75-80ef-9dbe1dd7868c), the read of P2, and the Verification v17 control at `0a63f7b903`. No release was cut.

### Head
- `legion/LINUX-2309-v6` = `3465ba014ee0c1c487f57a92123e5e1b854b7cdf`, a plain push over `d40fa4e1`. It has one commit on top of `d40fa4e1`: "test(session): H1 shows the advisor's held batch survives a withdrawal; CHANGELOG follows R3".
- The diff since `d40fa4e1` touches 2 files, with 25 lines added and 4 removed: `packages/coding-agent/test/agent-session-withdraw-queued.test.ts` and `packages/coding-agent/CHANGELOG.md`. The whole diff is dispatch://LINUX-2309/artifact/diff-d40fa4e1-3465ba01-txt. The test file's part is below; the CHANGELOG's part is in the CHANGELOG section.
- I wrote both changes (Claude Opus 5.5).

```diff
diff --git a/packages/coding-agent/test/agent-session-withdraw-queued.test.ts b/packages/coding-agent/test/agent-session-withdraw-queued.test.ts
index d5f6b355a0..4830e02abc 100644
--- a/packages/coding-agent/test/agent-session-withdraw-queued.test.ts
+++ b/packages/coding-agent/test/agent-session-withdraw-queued.test.ts
@@ -1,3 +1,3 @@
-import { afterEach, describe, expect, it, spyOn } from "bun:test";
+import { afterEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
 import { type } from "@oh-my-pi/omptype";
 import {
@@ -1425,5 +1425,5 @@ describe("AgentSession tagged queue withdrawal", () => {
 	);
 
-	it("H1: no input admitted to the queue, withdrawn or deliberate, ends the cyber_policy hold or sends the advisor's batch it holds", async () => {
+	it("H1: no input admitted to the queue, withdrawn or deliberate, ends the cyber_policy hold; the advisor's held batch, review text intact, is its first request once the hold ends", async () => {
 		const live = Promise.withResolvers<void>();
 		const finish = Promise.withResolvers<void>();
@@ -1462,4 +1462,5 @@ describe("AgentSession tagged queue withdrawal", () => {
 		const running = session.agent.prompt("continue on the current route while review is held");
 		let sending: Promise<SendUserInputResult> | undefined;
+		let clock: Mock<() => number> | undefined;
 		const normalizeImages = imageLoading.normalizeModelContextImages;
 		const imageBoundary = spyOn(imageLoading, "normalizeModelContextImages");
@@ -1502,4 +1503,22 @@ describe("AgentSession tagged queue withdrawal", () => {
 			expect(persistedTranscript(manager).map(item => item.tag)).not.toContain(TAG);
 			expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(TARGET);
+
+			// The hold ends at its deadline, and only there. The advisor's held batch survived the withdrawal and the
+			// deliberate input: the first advisor request after the hold carries the review the hold stopped, and
+			// nothing of the withdrawn input.
+			const endsAt = session.cyberPolicyClosure.endsAt;
+			expect(endsAt).toBeDefined();
+			const base = performance.now();
+			setSystemTime(new Date(endsAt! + 1));
+			clock = spyOn(Date, "now").mockImplementation(() => endsAt! + 1 + Math.floor(performance.now() - base));
+			expect(session.cyberPolicyClosure.active).toBe(false);
+			await session.prompt("the first turn after the hold ends");
+			await session.waitForIdle();
+			await withTimeout(advisorStarted.promise, 2_000, "the advisor's held batch did not go out after the hold");
+			const firstReview = JSON.stringify(advisor.calls[0]?.context.messages);
+			expect(firstReview).toContain(firstInput);
+			expect(firstReview).toContain("first reply held for review");
+			expect(firstReview).not.toContain(TARGET);
+			expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain(TARGET);
 		} finally {
 			normalized.resolve();
@@ -1507,4 +1526,6 @@ describe("AgentSession tagged queue withdrawal", () => {
 			await Promise.allSettled([running, sending]);
 			imageBoundary.mockRestore();
+			clock?.mockRestore();
+			setSystemTime();
 		}
 	});
```

### H1
**What H1 asserts now.** The first part is unchanged from `d40fa4e1`:
- A refusal sets the cyber_policy hold. The advisor's first batch is stopped by its route hook and sends nothing.
- A tagged outside input is withdrawn while it is being prepared for the queue. The hold stays, the advisor's backlog is unchanged, and the advisor sends nothing.
- A deliberate outside input follows. Again the hold stays, the advisor's backlog is unchanged, and the advisor sends nothing.
- The run ends while the hold is still active, so the advisor still sends nothing. The withdrawn tag is in neither the transcript nor any primary request.

The new part:
- The clock moves past the hold's `endsAt` (`setSystemTime`, as `clockAt` in `test/helpers/model-route-rows.ts` does), and the hold is no longer active.
- The next prompt's turn is the first eligible advisor update. The advisor's first request carries the review the hold stopped: the first prompt and its reply "first reply held for review".
- That request holds no text of the withdrawn input, and no primary request does either.

So the withdrawal and the deliberate input leave the hold and the held batch where they were. The batch goes out, with its review text, at the first advisor request after the hold ends.

**Results:**

| Commit | Test file | Job | Result |
|---|---|---|---|
| new head `3465ba01` | the head's | `r18new-h1` (`linux-2309-omp-test-lfx7r`) | H1 alone: 1 pass, 0 fail |
| new head `3465ba01`, whole file and check:types | the head's | `r18new-files` (`linux-2309-omp-test-qwz7c`) | the file: 67 pass, 0 fail; check:types: no errors in 5,608 files |
| `d40fa4e1` with the new test file (patch applied in the Job, tree `441eac4d`) | the head's | `r18h1-pre-head` (`linux-2309-omp-test-snlq9`), and H1 alone twice (`klcvh`, `f7qns`) | whole file 67 pass, 0 fail; check:types no errors; H1 alone: pass both times |
| `0a63f7b903` with the head's test file (patch applied in the Job, tree `d00a5683`) | the head's | `r18h1-sami` (`linux-2309-omp-test-7cdf7`) | H1 fails |

**At `0a63f7b903`:** H1 fails at line 1493, `expect(session.cyberPolicyClosure.active).toBe(true)` (expected `true`, received `false`), the first assertion after the deliberate input. The assertions before it pass there: the withdrawn input keeps the hold and leaves the advisor's backlog unchanged. `sami`'s tip has no route stop. There, the deliberate outside input still ends the hold (`releaseClosureOnAdmission`, which the merge removed for R3), so the test stops before it reaches the new part.

### CHANGELOG (Kimi's note 4)
Kimi's line 45 is line 48 at `d40fa4e1`. The line numbers differ, but it is the entry Kimi describes. Both entries now state R3:

```diff
diff --git a/packages/coding-agent/CHANGELOG.md b/packages/coding-agent/CHANGELOG.md
index 5d567907fb..1af5474f7d 100644
--- a/packages/coding-agent/CHANGELOG.md
+++ b/packages/coding-agent/CHANGELOG.md
@@ -48 +48 @@
-- `origin: "outside"` on `pi.sendUserInput`: a bridge that relays a person's typed Send to the root session sets it, and the prompt or skill the text submits, a relayed `/compact` or `/handoff`, and the prompt a built-in submits then end the session's cyber-policy hold, as typed input does (other built-ins read no origin); the extension's own `sendUserInput` leaves it unset and keeps the hold
+- `origin: "outside"` on `pi.sendUserInput`: a bridge that relays a person's typed Send to the root session sets it, as on the other send calls; the extension's own `sendUserInput` leaves it unset. No input of either origin ends the session's cyber-policy hold: the hold ends at its deadline (`retry.cyberPolicyCooldownMs`)
@@ -116 +116 @@
-- Withdrawing the last queued input that needed a usage fallback rolls it back only while the queue still owns the tentative fallback. Rollback restores the previous model and context window without recording the fallback. It does not affect independent work or newer model selections.
+- A queued input whose usage preflight finds its model's usage spent switches no model: the preflight cools the spent route, and the router serves the fallback at the next run, so withdrawing that input leaves nothing to roll back. A withdrawal during the usage read cancels it and cools nothing; a withdrawal after it leaves the route cooling. The requested model, its context window and independent work stay as they were.
```

**Found, not changed:** these source comments (paths under `packages/coding-agent/`) still say that an outside input ends the cyber-policy hold. They describe behaviour that the code no longer has:
- `src/extensibility/extensions/types.ts:564`, `:2275` and `:2567`
- `src/modes/controllers/command-controller.ts:2275`
- `src/modes/interactive-mode.ts:6963`
- `src/modes/rpc/rpc-skill-invocation.ts:63`
- `src/modes/types.ts:108`
- `src/slash-commands/types.ts:85`

They were already in the member at `ba27aa1d`, before the merge, and this commit may touch only the test file and `CHANGELOG.md`.

### P2: the inherited cache key after a reopen
At `0a63f7b903`, P2 ("P2: the next request uses the owned cache key", `test/agent-session-prewalk-auto.test.ts:813-950`) reads the inherited cache key only on the next request before the reopen (`:923`, `promptCacheKey` is the inherited key, or the newer selection's key).

Its reopen block (`:927-937`, the "none" case only) checks four things: the model, the effort, the session-local `model_change` entry and the prewalk state. It checks no cache key after the reopen.

The merge left that block unchanged: `git diff 0a63f7b903 d40fa4e1` of the file has no hunk there. So the merge weakened nothing in P2, and I changed nothing. The gap is P2's own and stays a note on LINUX-2425's tests.

### LINUX-2425 item 1: its member's rows, at `d40fa4e1` and at `0a63f7b903`
One Job per commit, with all 9 files and `task/task-spawn.test.ts` (T1's file): `r18rows-head` (`linux-2309-omp-test-g6v9l`) at `d40fa4e1`, and `r18rows-sami` (`linux-2309-omp-test-tnk7c`) at `0a63f7b903`. Both used the native addon of `v18.18.6-sami.20261204-094212`, `sami`'s tip release. No file has a failure or a skip at either commit, so no failure needs a comparison.

| File | `d40fa4e1`: pass / fail / skip | `0a63f7b903`: pass / fail / skip |
|---|---|---|
| `packages/coding-agent/test/agent-session-withdraw-queued.test.ts` | 67 / 0 / 0 | 67 / 0 / 0 |
| `packages/coding-agent/test/extension-send-user-input.test.ts` | 76 / 0 / 0 | 76 / 0 / 0 |
| `packages/coding-agent/test/agent-session-retry-fallback.test.ts` | 206 / 0 / 0 | 208 / 0 / 0 |
| `packages/coding-agent/test/agent-session-prewalk-auto.test.ts` | 48 / 0 / 0 | 48 / 0 / 0 |
| `packages/coding-agent/test/agent-session-queued-policy.test.ts` | 72 / 0 / 0 | 72 / 0 / 0 |
| `packages/coding-agent/test/agent-session-interrupt-queued-messages.test.ts` | 9 / 0 / 0 | 9 / 0 / 0 |
| `packages/coding-agent/test/issue-2372-repro.test.ts` | 9 / 0 / 0 | 9 / 0 / 0 |
| `packages/agent/test/queued-message-preparation.test.ts` | 37 / 0 / 0 | 37 / 0 / 0 |
| `packages/agent/test/live-steering.test.ts` | 12 / 0 / 0 | 12 / 0 / 0 |
| `packages/coding-agent/test/task/task-spawn.test.ts` (T1's file) | 28 / 0 / 0 | 28 / 0 / 0 |

`agent-session-retry-fallback` has 2 rows fewer at the head than at `0a63f7b903`. Neither row is one of LINUX-2425's.
- The member had already removed 2 of `sami`'s rows: "continues a startup-owned role fallback chain from the active fallback" and "keeps a startup fallback instead of restoring a primary that cannot honor the session effort ceiling".
- LINUX-2425's withdrawal rows are all present at the head, under the names that `d5f297ab49` gave them: "settles a held queued usage fallback after withdrawal" (10 cases), "settles a queue-only fallback after provider credential resolution" (5 cases), "restores the previous model after withdrawing an SDK-fitted queue-only fallback", and "cancels a usage fallback owned only by" (3 cases).
- Whether those rows still assert what a withdrawal leaves is for the readers to judge (item 2).

At the new head `3465ba01`, the same 10 files give the same counts as at `d40fa4e1`, file by file: `r18new-files` (`linux-2309-omp-test-qwz7c`), 564 pass, 0 fail, 0 skip, and check:types has no errors.

### LINUX-2425 item 3: controls W1, W5 and T1 at `d40fa4e1`
I ran each control as LINUX-2425's plan defines it ("Fork negative control" and row T1), with the same edit and the same `-t` filter that its evidence log `fork-member-a1afd133-evidence-log` records at `a1afd133`. The edit is applied to `d40fa4e1` inside the Job and nothing is pushed; the log prints the diff and the tree it gives. Each control fails at its assertion, not with a timeout:

| Control | Edit at `d40fa4e1` | Command | Job | Fails at |
|---|---|---|---|---|
| W1: the change returns the entries but leaves them queued | `src/session/agent-session.ts:15340`, the `this.agent.removePendingQueuedMessages(pending);` line removed (tree `feae0155`) | `bun test packages/coding-agent/test/agent-session-withdraw-queued.test.ts -t 'W1:'` | `r18ctl-W1` (`linux-2309-omp-test-wgfqm`): 0 pass, 1 fail | `assertTagGone`, `test/fixtures/queued-withdrawal.ts:40`, called from `agent-session-withdraw-queued.test.ts:350`: `expect(pending.map(tagOf)).not.toContain(TAG)`, received `[ undefined, "bridge-msg-1", undefined, "bridge-msg-2" ]` |
| W5: the change skips the aside queue | `src/session/irc-bridge.ts:189-190`, `withdrawAsides` takes from copies (`this.#asides.slice()`, `this.#deferredWakes.slice()`) (tree `56dd9dd5`) | `-t 'W5:.*survivors: steer'` | `r18ctl-W5` (`linux-2309-omp-test-55hk8`): 0 pass, 1 fail | `agent-session-withdraw-queued.test.ts:355`: `expect(session.agent.hasQueuedAsides?.()).toBe(false)`, received `true` |
| T1: the model-alias authorization callback omitted for a delayed task | `src/sdk.ts:2901`, the `authorizeModelAliasForToolCall` line removed (tree `cb1b6481`) | `bun test packages/coding-agent/test/task/task-spawn.test.ts -t 'launches a delayed task with the exact live-accepted selector before recording it'` | `r18ctl-T1` (`linux-2309-omp-test-qdssr`): 0 pass, 1 fail, in 682 ms | the spawn assertion, `task/task-spawn.test.ts:985`: `expect(delayed?.queued).toBe(true)`, received `undefined` |

Each failure is at the same assertion as in LINUX-2425's record at `a1afd133`. Without the edits, all three rows pass at `d40fa4e1`: W1 and W5 in `r18rows-head` (`agent-session-withdraw-queued`, 67 pass), and T1 there too (`task-spawn`, 28 pass).

### Verification v17 control at `0a63f7b903`
`c-member-tests` asks that, after the member takes in a newer `sami` by a merge, the rows also run at that `sami` commit, and that rows (a) to (g) and (j) fail there while (i) passes.
- **Control:** `legion/LINUX-2309-v11-ctl-0a63f7b903` = `e3c69753b4d3057235e68dc166a392bea6c316d3`. It is `0a63f7b903`'s tree plus the head's 30 row files and their helpers (`make-ctl.sh`, 33 files). The row files are the same at `d40fa4e1` and at the new head.
- **Job:** `r18ctl-0a63` (`linux-2309-omp-test-7hfg8`): 50 pass, 141 fail, of the 191 rows.

| Row | At `0a63f7b903` | Assertion it fails |
|---|---|---|
| (a), both cases | fail | `model-route-rows.test.ts`: the Anthropic requests expected `["anthropic/claude-opus-5-5", …]`, received `[]` (no request on the Anthropic route) |
| (b) case 1 | fail | `:172`: no request to `anthropic/claude-opus-5-5` |
| (b) case 2 | fail | `:194`: the turn's stop code expected `model_cooldown`, received `undefined` |
| (c) | fail | `:243`: no request to `anthropic/claude-opus-5-5` |
| (d) | fail | `:274`: expected `openai/gpt-6.2-sol`, received `undefined` |
| (e) | fail | `:274`: expected `anthropic/claude-opus-5-5`, received `undefined` |
| (f) | fail | `:321`: expected `true`, received `false` |
| (g), both cases | fail | `:345` and `:358`: the turn does not wait for, or start on, `anthropic/claude-opus-5-5` (`:358` receives `openai/gpt-6.2-sol`) |
| (i) | pass | |
| (j) | fail | `:403`: expected `anthropic/claude-opus-5-5`, received `openai/gpt-6.2-sol` |

At the new head the same 30 files give 191 pass, 0 fail (`r18new-rows`, `linux-2309-omp-test-q52rz`).

### Writers
- The H1 change, the two CHANGELOG entries, the control edits and this reply: Claude Opus 5.5.
- No other model wrote any part of this commit.
