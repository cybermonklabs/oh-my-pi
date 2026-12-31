/**
 * A prompt change on a prefix-bound GPT-6.2 session goes as ONE `developer` item at the end of `input`, ahead of the
 * new user turn, and later requests keep it there. Opus and GPT-6.1 are the control rows.
 */
import { expect } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { heldOpen, answer as messagesAnswer, textOf } from "../../helpers/anthropic-gateway";
import { responsesTextAnswer } from "../../helpers/openai-gateway";
import {
	APPEND_ONLY_TARGETS,
	CHANGED_GUIDE,
	changePersonality,
	defaultSettings,
	expectPromptChange,
	GUIDE,
	inventory,
	leadingDeveloperTexts,
	logical,
	PRAGMATIC,
	tail,
	wireNotices,
} from "./harness";

const CHANGED_TEXT = "Check the renderer before editing.";

/** A `before_agent_start` hook that adds the guide `current()` gives to the turn's system prompt. */
function guideHook(current: () => string): ExtensionFactory {
	return pi => {
		pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, current()] }));
	};
}

for (const kind of ["a", "b", "b2", "c", "d"] as const) {
	inventory(`extension-prompt (${kind})`, () => {
		let guide: string | undefined = GUIDE;
		let starts = 0;
		// Resolved by the next request. A turn an idle delivery (an IRC message, a job result) wakes starts once the
		// delivery window closes, and runs before_agent_start with reason `wake` before its request, so `starts` counts
		// it; its request shows that the turn was sent.
		let nextRequest: PromiseWithResolvers<void> | undefined;
		const firstSent = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				starts++;
				if (guide !== undefined) return { systemPrompt: [...event.systemPrompt, guide] };
			});
		};
		return {
			count: kind === "b2" ? 3 : 2,
			options: { extensions: [extension] },
			reply(_request, turn, messages) {
				nextRequest?.resolve();
				if (kind !== "b" || turn !== 1) return undefined;
				firstSent.resolve();
				return heldOpen(
					messages ? messagesAnswer(turn, { cacheWriteTokens: 100 }) : responsesTextAnswer(turn, "seen 1"),
					releaseFirst.promise,
				);
			},
			async drive({ session }) {
				if (kind === "b") {
					const run = session.prompt("First turn.");
					try {
						await firstSent.promise;
						await session.followUp("Continue this run.", undefined, { synthetic: true });
					} finally {
						releaseFirst.resolve();
						await run;
					}
					await session.waitForIdle();
					return;
				}
				await session.prompt("First turn.");
				if (kind === "a") guide = CHANGED_GUIDE;
				if (kind === "c") guide = undefined;
				if (kind === "b2") {
					await session.proposeHeadRefresh();
					// An idle delivery starts its turn once the session's delivery window closes
					// (`IDLE_DELIVERY_WINDOW_MS` in src/session/agent-session.ts), so wait for that turn's request.
					const woken = (nextRequest = Promise.withResolvers<void>());
					await session.deliverIrcMessage({
						id: "wake-1",
						from: "Peer",
						to: MAIN_AGENT_ID,
						body: "Check the run.",
						ts: Date.now(),
					});
					await withTimeout(woken.promise, 8_000, "The IRC message started no turn");
					await session.waitForRunEnd();
					const jobs = session.asyncJobManager;
					if (!jobs) throw new Error("Expected the session job manager");
					await session.proposeHeadRefresh();
					const resumed = (nextRequest = Promise.withResolvers<void>());
					jobs.register("bash", "build", async () => "build passed", { id: "job-1", ownerId: MAIN_AGENT_ID });
					// Settle the owned job and deliver its result, which starts the result's turn.
					await jobs.waitForOwnerJobs(MAIN_AGENT_ID, { excludeSuppressed: true });
					await jobs.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
					await withTimeout(resumed.promise, 8_000, "The job result started no turn");
					await session.waitForRunEnd();
					return;
				}
				await session.prompt("Second turn.");
			},
			assert(requests) {
				const [first, second, third] = logical(requests);
				expect(textOf(first!.input), "the first request lacks the hook's guide").toContain(GUIDE);
				expect(starts, "before_agent_start ran the wrong number of times").toBe(
					kind === "b" ? 1 : kind === "b2" ? 3 : 2,
				);
				if (kind === "a") expectPromptChange(first!, second!, "Check the renderer before editing.");
				else if (kind === "c") expectPromptChange(first!, second!, "guide", "removed");
				else {
					expect(wireNotices(first!, second!), "unexpected developer item for the same hook output").toEqual([]);
					if (third) expect(wireNotices(second!, third), "background delivery added a developer item").toEqual([]);
				}
			},
		};
	});
}

// A reopened session restores its prompt state when it is constructed. Reopen the same transcript within this
// process to exercise that without launching a new process.
for (const name of ["fx2-lapse-release", "fx2-released-notices", "fx2-one-message"] as const) {
	const lapse = name !== "fx2-one-message";
	inventory(name, () => ({
		count: lapse ? 3 : 2,
		options: { appendSystemPrompt: "# Rules\nRun the parser tests.\n\n# Review\nCheck output text." },
		async drive({ session }) {
			await session.prompt("Before changing sections.");
		},
		reopen: {
			options: { appendSystemPrompt: "# Rules\nRun the renderer tests.\n\n# Review\nCheck output images." },
			async drive({ session, setClock }) {
				await session.prompt("After changing two sections.");
				if (lapse) {
					setClock(70);
					await session.prompt("After the cache entry lapses.");
				}
			},
		},
		assert(requests) {
			const [first, told, later] = logical(requests);
			expectPromptChange(first!, told!, "Run the renderer tests.", "Check output images.");
			expect(textOf(told!.input), "old instruction section notices duplicated the change").not.toContain(
				'<system-notice id="instruction-section">',
			);
			if (later && name === "fx2-released-notices") {
				expect(textOf(later.input), "the earlier changed section was dropped").toContain("Run the renderer tests.");
			}
		},
	}));
}

// A hook's prompt change told just before a compaction reaches the model after it: the compaction drops the notice
// that told it. With `settle`, a later turn comes first and the fold after the compaction settles before the next turn.
for (const settle of [false, true] as const) {
	inventory(
		`extension-prompt after compaction${settle ? ", fold settled" : ""}`,
		() => {
			let guide = GUIDE;
			return {
				customPrefix: true,
				options: {
					extensions: [guideHook(() => guide)],
					settings: Settings.isolated({
						...defaultSettings,
						"compaction.keepRecentTokens": 1,
						"compaction.methodOrder": ["remote"],
						"compaction.remoteStreamingV2Enabled": false,
					}),
				},
				async drive({ session }) {
					await session.prompt("First turn.");
					guide = CHANGED_GUIDE;
					await session.prompt("Second turn.");
					if (settle) await session.prompt("Third turn.");
					await session.compact();
					if (settle) await session.runToolRegistryMutation(async () => undefined);
					await session.prompt("First turn after compaction.");
					await session.prompt("Second turn after compaction.");
				},
				assert(requests) {
					const all = logical(requests);
					const [after, later] = all.slice(-2);
					expect({
						compacted: requests.some(request => request.compact),
						toldBefore: textOf(all[1]!.input).includes(CHANGED_TEXT),
						afterHasChanged: textOf(after!.input).includes(CHANGED_TEXT),
						laterHasChanged: textOf(later!.input).includes(CHANGED_TEXT),
					}).toEqual({ compacted: true, toldBefore: true, afterHasChanged: true, laterHasChanged: true });
				},
			};
		},
		APPEND_ONLY_TARGETS,
	);
}

// A hook's prompt change on the first turns after a restart reaches the model.
inventory(
	"extension-prompt after a restart",
	() => {
		let guide = GUIDE;
		const extension = guideHook(() => guide);
		return {
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
			},
			reopen: {
				options: { extensions: [extension] },
				async drive({ session }) {
					guide = CHANGED_GUIDE;
					await session.prompt("Turn after resuming.");
					await session.prompt("Second turn after resuming.");
				},
			},
			assert(requests) {
				const [, second, third] = logical(requests);
				expect({
					secondHasChanged: textOf(second!.input).includes(CHANGED_TEXT),
					thirdHasChanged: textOf(third!.input).includes(CHANGED_TEXT),
				}).toEqual({ secondHasChanged: true, thirdHasChanged: true });
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A held settings change reaches the model on a turn whose hook changes its prompt too, and later turns keep it; the
// requests keep the leading items the first one sent.
inventory(
	"extension-prompt with a held prompt change",
	() => {
		let guide = GUIDE;
		return {
			customPrefix: true,
			options: { extensions: [guideHook(() => guide)] },
			async drive(fixture) {
				await fixture.session.prompt("First turn.");
				await changePersonality(fixture);
				guide = CHANGED_GUIDE;
				await fixture.session.prompt("Second turn.");
				guide = "<guide>Check the lexer before editing.</guide>";
				await fixture.session.prompt("Third turn.");
			},
			assert(requests) {
				const [first, second, third] = logical(requests);
				const lead = JSON.stringify(leadingDeveloperTexts(first!));
				expect({
					pragmaticToldIn2: textOf(tail(first!, second!)).includes(PRAGMATIC),
					pragmaticIn3: textOf(third!.input).includes(PRAGMATIC),
					changedToldIn2: textOf(tail(first!, second!)).includes(CHANGED_TEXT),
					lexerToldIn3: textOf(tail(second!, third!)).includes("Check the lexer before editing."),
					leadKept: [second!, third!].map(request => JSON.stringify(leadingDeveloperTexts(request)) === lead),
				}).toEqual({
					pragmaticToldIn2: true,
					pragmaticIn3: true,
					changedToldIn2: true,
					lexerToldIn3: true,
					leadKept: [true, true],
				});
			},
		};
	},
	APPEND_ONLY_TARGETS,
);
