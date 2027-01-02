/**
 * The last activity a cancelled drive reports. When a drive is cancelled before it produced a result,
 * the executor salvages the session's newest reply as `[cancelled after N req, N tok — last activity:
 * "…"]`. It reads the session, not the monitor's own replies, because the half-written answer an abort
 * cuts off before its `message_end` reaches a reader through the session alone. So the read must refuse
 * work from before the drive took the session: a drive whose runs send no request adds no reply, and
 * the session still ends with the reply of the drive before it.
 *
 * Each refusal has a row, and so does the salvage it must keep: the partial text the drive's own run
 * left behind (also behind a retained failure), and the reply the monitor saw the drive's own run start
 * or end where the boundary could not list the session's replies. Neither emptying the salvage nor
 * leaving it unbounded passes every row. A follow-up whose first prompt an IRC wake's turn refused has
 * rows of its own: the wake's reply is no more the follow-up's than an earlier drive's is. So does one
 * whose prompt waits another run out with no refusal: the run its prompt claims is its own, and the one
 * before it is not. Nor are the wake's requests, yield, tokens and cost the follow-up's: the last block's
 * rows. The rows whose prompt moves the session's tree, or takes in another writer's reply, are in
 * `salvage-tree-navigation.test.ts`, on a real file-backed session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { usageContextTokens } from "@oh-my-pi/pi-coding-agent/session/messages";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { MAX_YIELD_TOOL_ERRORS } from "@oh-my-pi/pi-coding-agent/task/yield-driver";
import { TempDir } from "@oh-my-pi/pi-utils";
import { childSessionDefaults, executorOptions, mockCreateAgentSession, sessionEvents } from "../helpers/Ucodingagen10";
import { type FakeSession, fakeSession, taskAgent } from "../helpers/ucodingagen9";

/** Text the reply an earlier drive ended with carries: a drive that sends nothing must not report it. */
const PREVIOUS_DRIVE_TEXT = "TEXT of the reply the drive before this one ended with";
/** A terminal refusal the session pruned and kept returning until this drive's first run started. */
const PRUNED_REFUSAL = "REFUSAL the session pruned and retained for post-settle readers";
/** Text a run of this drive left half-written before it was cancelled: its own, and its to salvage. */
const OWN_PARTIAL_TEXT = "TEXT this drive's own run left unfinished when it was cancelled";
/** Text of a reply the monitor saw this drive's own run end with. */
const OWN_REPLY_TEXT = "TEXT of this drive's own run's reply";
/** Text of the reply an IRC wake's turn left while a follow-up waited it out: the wake's, not the follow-up's. */
const WAKE_TEXT = "TEXT of the reply the IRC wake that won the prompt race left";

/** Each reply its own millisecond: no two replies share the provenance a copy keeps (timestamp, provider, model). */
let replyClock = Date.now();

function assistantMessage(fields: Partial<AssistantMessage> & Pick<AssistantMessage, "stopReason">): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "reply" }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: ++replyClock,
		...fields,
	} as AssistantMessage;
}

/**
 * The reply the drive before this one ended with, as the session holds it when this drive begins. It ends
 * on `length`, which the drive's own result reads take for neither a failure nor an answer, so the rows
 * read only what the salvage makes of it.
 */
const previousDriveReply = (): AssistantMessage =>
	assistantMessage({ stopReason: "length", content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }] });

interface HarnessOptions {
	/** Cancelled from inside this drive's first run, as a caller's cancel cuts a drive off mid-work. */
	cancel: AbortController;
	/** The replies the transcript already held when this drive began: an earlier drive's answers. */
	began?: AssistantMessage[];
	/** The reply this drive's first run ends with, carried to the monitor by its `message_end`. */
	ownReply?: AssistantMessage;
	/**
	 * A reply this drive's own first run leaves in the transcript that the monitor never sees: the
	 * half-written answer an abort cuts off before its `message_end`.
	 */
	partialReply?: AssistantMessage;
	/** The monitor saw the drive's run start {@link partialReply} (its `message_start`), as a streamed reply starts. */
	partialStarted?: boolean;
	/**
	 * The monitor saw the drive's run start {@link partialReply} as an earlier snapshot with no content and no
	 * response id (its `message_start`), then stream it as the object the transcript gets (its last
	 * `message_update`): the agent appends its last update's message when an abort ends the stream before
	 * `message_end`.
	 */
	partialStreamed?: boolean;
	/**
	 * A reply from before this drive that its first run makes the transcript's newest with no
	 * `message_end`: what a switch to another session file or a reload brings back.
	 */
	broughtBack?: AssistantMessage;
	/** The run makes {@link broughtBack} the newest after {@link ownReply}, not before it. */
	bringsBackLast?: boolean;
	/**
	 * A reply the session's reader answers with until this drive's first run starts, and not after it:
	 * a terminal refusal pruned from the transcript and retained for post-settle readers, which the
	 * next run's start clears.
	 */
	retainedUntilFirstPrompt?: AssistantMessage;
	/** The session manager could not list its entries when the drive began. */
	entriesUnlisted?: boolean;
	/** This drive's first run moves the session to another session, as a switch does. */
	switchesSession?: boolean;
	/**
	 * This drive's first run moves the session to another session file under the same session id: a copy
	 * of the session that went its own way.
	 */
	switchesFile?: boolean;
	/** This drive's first run reads the session file in again, as a reload does: the manager's load revision moves. */
	reloadsSession?: boolean;
	/**
	 * This drive's first run takes in entries another writer added to the session file, as an ordinary append does
	 * when the file grew past what the manager wrote: the manager then holds its entries in a new list.
	 */
	adoptsEntries?: boolean;
}

const unlistable = (): never => {
	throw new Error("The session's entries cannot be listed");
};

/** The executor's run surface, with the session's transcript and reader under the test's control. */
function createHarness(options: HarnessOptions): AgentSession {
	const events = sessionEvents();
	const transcript: AssistantMessage[] = [...(options.began ?? [])];
	// The manager's own entry list, which an append grows in place.
	let entryList = transcript.map(message => ({ type: "message", message }));
	let prompts = 0;
	const session = {
		...childSessionDefaults(),
		state: { messages: transcript },
		sessionManager: {
			appendSessionInit: () => {},
			get loadRevision() {
				return options.reloadsSession && prompts > 0 ? 2 : 1;
			},
			...(options.switchesSession
				? { getSessionId: () => (prompts === 0 ? "the session the drive began on" : "the session it switched to") }
				: {}),
			...(options.switchesFile
				? {
						getSessionId: () => "the session the drive began on",
						getSessionFile: () =>
							prompts === 0 ? "/sessions/the-session.jsonl" : "/sessions/a-copy-of-the-session.jsonl",
					}
				: {}),
			...(options.adoptsEntries ? { getEntriesView: () => entryList } : {}),
			...(options.entriesUnlisted
				? {
						getEntries: unlistable,
						getEntriesView: unlistable,
					}
				: {}),
		},
		subscribe: events.subscribe,
		sendUserMessage: async () => {},
		prompt: async () => {
			prompts += 1;
			if (prompts === 1) {
				// Replies the monitor never receives: appended to the transcript with no `message_end`.
				if (options.partialReply) {
					if (options.partialStarted) {
						events.emit({ type: "message_start", message: options.partialReply } as AgentSessionEvent);
					}
					if (options.partialStreamed) {
						const started = { ...options.partialReply, content: [], responseId: undefined };
						events.emit({ type: "message_start", message: started } as AgentSessionEvent);
						events.emit({
							type: "message_update",
							message: options.partialReply,
							assistantMessageEvent: {
								type: "text_delta",
								contentIndex: 0,
								delta: "…",
								partial: options.partialReply,
							},
						} as AgentSessionEvent);
					}
					transcript.push(options.partialReply);
				}
				if (options.broughtBack && !options.bringsBackLast) transcript.push(options.broughtBack);
				if (options.ownReply) {
					transcript.push(options.ownReply);
					events.emit({ type: "message_end", message: options.ownReply } as AgentSessionEvent);
				}
				if (options.broughtBack && options.bringsBackLast) transcript.push(options.broughtBack);
				if (options.adoptsEntries) {
					entryList = [
						...entryList,
						...transcript.slice(entryList.length).map(message => ({ type: "message", message })),
					];
				}
				options.cancel.abort();
			}
			return true;
		},
		// What the session's own reader answers: a retained failure first, as the real reader does while
		// it holds one, else the transcript's newest reply.
		getLastAssistantMessage: () =>
			(prompts === 0 ? options.retainedUntilFirstPrompt : undefined) ?? transcript[transcript.length - 1],
	};
	return session as unknown as AgentSession;
}

describe("a cancelled drive's last activity", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-salvage-boundary-");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		tempDir.removeSync();
	});

	const drive = async (options: HarnessOptions) => {
		mockCreateAgentSession(createHarness(options));
		const result = await runSubprocess(
			executorOptions("salvage-boundary", {
				cwd: tempDir.path(),
				artifactsDir: tempDir.path(),
				signal: options.cancel.signal,
				settings: Settings.isolated({ "task.maxRuntimeMs": 0 }),
			}),
		);
		const output = String(result.output ?? "");
		return {
			exitCode: result.exitCode,
			output,
			everything: `${result.error ?? ""}\n${result.stderr}\n${output}`,
		};
	};

	it("salvages the partial text its own cancelled run left behind", async () => {
		// Salvage is why a cancelled child reports its last activity instead of "(no output)". The text
		// it recovers here is one the monitor never saw: an abort cuts the turn off before its
		// `message_end`, so the half-written reply reaches a reader through the session alone.
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [previousDriveReply()],
			partialReply: assistantMessage({ stopReason: "aborted", content: [{ type: "text", text: OWN_PARTIAL_TEXT }] }),
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			own: output.includes(OWN_PARTIAL_TEXT),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: true, own: true, earlier: false });
	}, 30_000);

	it("salvages nothing from the drive before it when a cancelled drive's runs send no request", async () => {
		// The defect: a drive whose runs send no request adds no reply, so the transcript still ends with
		// the reply the drive before it produced. That reply is not this drive's activity.
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [previousDriveReply()],
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: false, earlier: false });
	}, 30_000);

	it("salvages nothing when a retained failure stood in front of the reply the drive began with", async () => {
		// While the session holds a terminal failure it pruned, its reader answers with that failure and
		// not with the transcript's own last reply, and the first run's start clears it. A silent drive
		// then reads the reply the transcript ended with, which the reader's answer at the boundary never
		// showed: the boundary holds it from the transcript, as the reader walks it.
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [previousDriveReply()],
			retainedUntilFirstPrompt: assistantMessage({ stopReason: "error", errorMessage: PRUNED_REFUSAL }),
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
			refusal: everything.includes(PRUNED_REFUSAL),
		}).toEqual({ exitCode: 1, lastActivity: false, earlier: false, refusal: false });
	}, 30_000);

	it("salvages the partial text its own run left behind a retained failure", async () => {
		// The positive half of the row above: the first run's start clears the retention, and the partial
		// reply that run leaves follows the transcript's last reply. It is this drive's own, so a failure
		// retained when the drive began does not keep it from the salvage.
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [previousDriveReply()],
			retainedUntilFirstPrompt: assistantMessage({ stopReason: "error", errorMessage: PRUNED_REFUSAL }),
			partialReply: assistantMessage({ stopReason: "aborted", content: [{ type: "text", text: OWN_PARTIAL_TEXT }] }),
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			own: output.includes(OWN_PARTIAL_TEXT),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
			refusal: everything.includes(PRUNED_REFUSAL),
		}).toEqual({ exitCode: 1, lastActivity: true, own: true, earlier: false, refusal: false });
	}, 30_000);

	for (const { name, ...unlisted } of [
		{ name: "its session manager could not list its entries", entriesUnlisted: true },
		{ name: "its run switched the session to another session file", switchesSession: true },
		{ name: "its run switched the session to a copy of it in another session file", switchesFile: true },
		{ name: "its run read the session file in again", reloadsSession: true },
		{ name: "its run took in entries another writer added to the session file", adoptsEntries: true },
	]) {
		it(`salvages nothing it cannot tell from an earlier reply when ${name}`, async () => {
			// The boundary lists every reply the session held when the drive began. Here it cannot list
			// them all: the entries could not be listed, a switch brings in another session file's replies
			// (another session's or a copy of this one's), a reload brings in what another writer added, and
			// so does an append that takes another writer's entries in from the file. The run brings such a
			// reply back and sends no request, so the reply the salvage reads is not known to be new.
			const { exitCode, output, everything } = await drive({
				cancel: new AbortController(),
				...unlisted,
				broughtBack: assistantMessage({
					stopReason: "stop",
					content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
				}),
			});

			expect({
				exitCode,
				lastActivity: output.includes("last activity:"),
				earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
			}).toEqual({ exitCode: 1, lastActivity: false, earlier: false });
		}, 30_000);
	}

	it("salvages nothing it cannot tell from its own reply of the same millisecond after it switched the session", async () => {
		// Without response ids, two replies of a model in one millisecond share a provenance. After a switch
		// the boundary's listing is behind, and a reply the run brings back that shares the provenance of
		// the run's own reply is not known to be this drive's.
		const timestamp = ++replyClock;
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			switchesSession: true,
			ownReply: assistantMessage({
				stopReason: "aborted",
				timestamp,
				content: [
					{ type: "text", text: OWN_REPLY_TEXT },
					{ type: "toolCall", id: "call-own-run", name: "read", arguments: { path: "notes.txt" } },
				],
			}),
			broughtBack: assistantMessage({
				stopReason: "stop",
				timestamp,
				content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
			}),
			bringsBackLast: true,
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: false, earlier: false });
	}, 30_000);

	it("salvages nothing from a copy of the reply it began with when that reply carries no timestamp", async () => {
		// A reply with no timestamp has no provenance: only its object tells it. A cut or a rebuild hands it
		// back as a new object, which the boundary cannot tell from a new reply.
		const began = { ...previousDriveReply(), timestamp: undefined } as unknown as AssistantMessage;
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [began],
			broughtBack: { ...began, stopReason: "stop" },
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: false, earlier: false });
	}, 30_000);

	it("salvages the reply its own run ended with when its session manager could not list its entries", async () => {
		// The positive half of the rows above: where the boundary could not list every reply, the one the
		// monitor saw this drive's own run end with is still this drive's. A reply that started more work
		// is no report, so its text reaches the result through the salvage alone.
		const { exitCode, output } = await drive({
			cancel: new AbortController(),
			entriesUnlisted: true,
			ownReply: assistantMessage({
				stopReason: "aborted",
				content: [
					{ type: "text", text: OWN_REPLY_TEXT },
					{ type: "toolCall", id: "call-own-run", name: "read", arguments: { path: "notes.txt" } },
				],
			}),
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			own: output.includes(OWN_REPLY_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: true, own: true });
	}, 30_000);

	it("salvages the partial text its own run started after it switched the session to another session file", async () => {
		// Where a switch leaves the boundary's listing behind, a reply the monitor saw this drive's own run
		// start is still this drive's, also one the abort cut off before its `message_end`.
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [previousDriveReply()],
			switchesSession: true,
			partialStarted: true,
			partialReply: assistantMessage({ stopReason: "aborted", content: [{ type: "text", text: OWN_PARTIAL_TEXT }] }),
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			own: output.includes(OWN_PARTIAL_TEXT),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: true, own: true, earlier: false });
	}, 30_000);

	it("salvages the partial text its own run streamed after it read the session file in again", async () => {
		// A reload leaves the boundary's listing behind, and the run's reply gains its response id only after
		// it started: the snapshot the monitor saw it stream as is still this drive's.
		const { exitCode, output, everything } = await drive({
			cancel: new AbortController(),
			began: [previousDriveReply()],
			reloadsSession: true,
			partialStreamed: true,
			partialReply: assistantMessage({
				stopReason: "aborted",
				content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
				responseId: "resp-own",
			}),
		});

		expect({
			exitCode,
			lastActivity: output.includes("last activity:"),
			own: output.includes(OWN_PARTIAL_TEXT),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: true, own: true, earlier: false });
	}, 30_000);

	for (const { name, responseIds, partialStreamed } of [
		{ name: "that the monitor saw it stream", responseIds: false, partialStreamed: true },
		{ name: "under another response id", responseIds: true, partialStreamed: false },
	]) {
		it(`salvages the partial text its own run left in the millisecond of the reply it began with, ${name}`, async () => {
			// Two replies of one model in one millisecond share a provenance unless response ids tell them
			// apart. The run's own reply is told from the earlier one by the object the monitor saw it stream
			// as, or by its response id.
			const timestamp = ++replyClock;
			const { exitCode, output, everything } = await drive({
				cancel: new AbortController(),
				began: [{ ...previousDriveReply(), timestamp, ...(responseIds ? { responseId: "resp-earlier" } : {}) }],
				partialStreamed,
				partialReply: assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
					timestamp,
					...(responseIds ? { responseId: "resp-own" } : {}),
				}),
			});

			expect({
				exitCode,
				lastActivity: output.includes("last activity:"),
				own: output.includes(OWN_PARTIAL_TEXT),
				earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
			}).toEqual({ exitCode: 1, lastActivity: true, own: true, earlier: false });
		}, 30_000);
	}
});

describe("a cancelled follow-up's last activity after an IRC wake won its prompt race", () => {
	const FOLLOW_UP_ID = "salvage-boundary-follow-up";

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * A follow-up of a kept-alive child whose first prompt an IRC wake's turn refuses as busy. The wake
	 * answers while the follow-up waits it out with its monitor detached; then the follow-up is cancelled:
	 * in that wait, or once its retried prompt has run (leaving `ownPartial` if given).
	 *
	 * With `waitsOut`, no busy refusal comes: the follow-up's one prompt waits the other run out inside the
	 * session, with the monitor attached, as a real prompt does with a run the agent started on its own; then it
	 * claims the session and its own run starts. `observed`: a wake starts after the prompt went out, and the
	 * monitor sees its run start and its reply start and end. `unobserved`: the same, but the wake's reply
	 * reaches the transcript with no event the monitor sees. `held`: the run already held the session when the
	 * prompt went out, so the monitor never sees it start. With `dropsFirstPrompt`, the session drops the first
	 * attempt once it has waited the wake out, before it claims (a `PromptDroppedError`): the drive sends the
	 * prompt again to an idle session, and the cancel comes while that attempt waits, before any claim.
	 */
	const followUp = async (options: {
		cancelWhileWaiting?: boolean;
		ownPartial?: AssistantMessage;
		/**
		 * The wake's reply ends while the follow-up's monitor is attached, before its prompt is refused. It
		 * starts more work (a tool call), so it reads as no report: only the salvage could hand its text over.
		 */
		wakeAnswersBeforeRefusal?: boolean;
		waitsOut?: "observed" | "unobserved" | "held";
		dropsFirstPrompt?: boolean;
		/**
		 * With `waitsOut`, the wake's reply is a report (no tool call) and its run ends while the follow-up waits it
		 * out: the ordinary report path and the run's end see that text, not only the salvage.
		 */
		wakeFinishes?: boolean;
		/** The follow-up's output schema: a structured turn, whose output is the text its runs collected. */
		outputSchema?: unknown;
	}) => {
		const cancel = new AbortController();
		const transcript: AssistantMessage[] = [previousDriveReply()];
		const wakeReply =
			!options.wakeFinishes && (options.wakeAnswersBeforeRefusal || options.waitsOut)
				? assistantMessage({
						stopReason: "toolUse",
						content: [
							{ type: "text", text: WAKE_TEXT },
							{ type: "toolCall", id: "call-wake", name: "read", arguments: { path: "notes.txt" } },
						],
					})
				: assistantMessage({ stopReason: "stop", content: [{ type: "text", text: WAKE_TEXT }] });
		let wakeAnswered = false;
		// Whether a run holds the session: the `held` run, from before the prompt goes out until the cancel.
		let streaming = false;
		const fake = fakeSession({
			onPrompt: async (handle, index) => {
				if (options.waitsOut) {
					if (options.dropsFirstPrompt && index > 1) {
						cancel.abort();
						await new Promise<never>(() => {});
					}
					if (options.waitsOut !== "held") handle.emit({ type: "agent_start" });
					wakeAnswered = true;
					transcript.push(wakeReply);
					if (options.waitsOut !== "unobserved") {
						handle.emit({ type: "message_start", message: wakeReply });
						handle.emit({ type: "message_end", message: wakeReply });
						if (options.wakeFinishes) handle.emit({ type: "agent_end", messages: [wakeReply] });
					}
					if (options.dropsFirstPrompt) throw new PromptDroppedError();
					if (options.cancelWhileWaiting) {
						streaming = false;
						cancel.abort();
						await new Promise<never>(() => {});
					}
					streaming = false;
					// The other run has ended: the prompt claims the session, and its own run starts.
					handle.prompts[index - 1]?.options?.onRunClaim?.();
					handle.emit({ type: "agent_start" });
					if (options.ownPartial) transcript.push(options.ownPartial);
					cancel.abort();
					return;
				}
				// The wake that won the race owns the session: the follow-up's first prompt is refused.
				if (index === 1) {
					if (options.wakeAnswersBeforeRefusal) {
						wakeAnswered = true;
						transcript.push(wakeReply);
						handle.emit({ type: "message_end", message: wakeReply });
					}
					throw new AgentBusyError();
				}
				if (options.ownPartial) transcript.push(options.ownPartial);
				cancel.abort();
			},
			onWaitForIdle: async (handle, _index) => {
				if (options.waitsOut || handle.prompts.length !== 1 || wakeAnswered) return;
				wakeAnswered = true;
				transcript.push(wakeReply);
				handle.emit({ type: "message_end", message: wakeReply });
				if (options.cancelWhileWaiting) {
					cancel.abort();
					await new Promise<never>(() => {});
				}
			},
			extra: {
				state: { messages: transcript },
				getLastAssistantMessage: () => transcript[transcript.length - 1],
				// Installed once the follow-up owns the idle session, before its monitor attaches: the `held` run
				// starts after that.
				setWorkPoolYieldItems: () => {
					if (options.waitsOut === "held" && !wakeAnswered) streaming = true;
				},
				getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
				trackIrcReply: () => {},
				hasIrcInterrupts: () => false,
			},
		});
		Object.defineProperty(fake.session, "isStreaming", { configurable: true, get: () => streaming });
		AgentRegistry.global().register({
			id: FOLLOW_UP_ID,
			displayName: FOLLOW_UP_ID,
			kind: "sub",
			session: fake.session,
			status: "running",
		});
		const result = await runSubagentFollowUpTurn({
			id: FOLLOW_UP_ID,
			agent: taskAgent,
			message: "continue",
			signal: cancel.signal,
			outputSchema: options.outputSchema,
		});
		const output = String(result.output ?? "");
		const everything = `${result.error ?? ""}\n${result.stderr}\n${output}`;
		return {
			wakeAnswered,
			prompts: fake.prompts.length,
			exitCode: result.exitCode,
			lastActivity: output.includes("last activity:"),
			own: output.includes(OWN_PARTIAL_TEXT),
			wake: everything.includes(WAKE_TEXT),
			earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
		};
	};

	it("salvages nothing from the wake when its retried prompt is cancelled before it sends a request", async () => {
		// The wake's reply is the session's newest when the retried follow-up is cancelled, and the
		// boundary taken before the first prompt never saw it.
		expect(await followUp({})).toEqual({
			wakeAnswered: true,
			prompts: 2,
			exitCode: 1,
			lastActivity: false,
			own: false,
			wake: false,
			earlier: false,
		});
	}, 30_000);

	it("salvages nothing from the wake whose reply its monitor saw end before the prompt was refused", async () => {
		// The monitor attaches before the prompt dispatches, so it may see the wake's own reply end: that
		// reply is no run of this follow-up's either.
		expect(await followUp({ wakeAnswersBeforeRefusal: true })).toEqual({
			wakeAnswered: true,
			prompts: 2,
			exitCode: 1,
			lastActivity: false,
			own: false,
			wake: false,
			earlier: false,
		});
	}, 30_000);

	it("salvages nothing from the wake when it is cancelled while waiting the wake out", async () => {
		// The cancel ends the wait before the follow-up's prompt runs again: no run of it ever started.
		expect(await followUp({ cancelWhileWaiting: true })).toEqual({
			wakeAnswered: true,
			prompts: 1,
			exitCode: 1,
			lastActivity: false,
			own: false,
			wake: false,
			earlier: false,
		});
	}, 30_000);

	it("salvages the partial text its retried prompt's run left behind after the wake", async () => {
		// The positive half of the rows above: once the wake has ended, the retried prompt's own partial
		// reply is the follow-up's.
		expect(
			await followUp({
				ownPartial: assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
				}),
			}),
		).toEqual({
			wakeAnswered: true,
			prompts: 2,
			exitCode: 1,
			lastActivity: true,
			own: true,
			wake: false,
			earlier: false,
		});
	}, 30_000);

	/** A follow-up whose one prompt waited another run out: the outcome where none of the other run's text is salvaged. */
	const nothingFromTheOtherRun = {
		wakeAnswered: true,
		prompts: 1,
		exitCode: 1,
		lastActivity: false,
		own: false,
		wake: false,
		earlier: false,
	};

	for (const { name, waitsOut } of [
		{ name: "a wake its prompt waits out", waitsOut: "observed" },
		{ name: "a wake its prompt waits out, whose reply the monitor never saw", waitsOut: "unobserved" },
		{ name: "a run that held the session when its prompt went out", waitsOut: "held" },
	] as const) {
		it(`salvages nothing from ${name} when it is cancelled waiting`, async () => {
			// No busy refusal comes: the session's prompt waits the other run out with the monitor attached, and
			// no run of the follow-up's has started when the cancel comes. The other run's reply starts more work,
			// so only the salvage could hand its text over.
			expect(await followUp({ waitsOut, cancelWhileWaiting: true })).toEqual(nothingFromTheOtherRun);
		}, 30_000);
	}

	it("salvages nothing from a wake its dropped first attempt waited out when the retry is cancelled", async () => {
		// The session drops the first attempt after it waited the wake out and before it claimed. The retry goes
		// out to an idle session, and no claim has yet held what the wake left.
		expect(await followUp({ waitsOut: "observed", dropsFirstPrompt: true })).toEqual({
			...nothingFromTheOtherRun,
			prompts: 2,
		});
	}, 30_000);

	it("salvages nothing from a wake its prompt waited out when its own run is cancelled before it replies", async () => {
		// The wake's reply reached the transcript after the boundary. Once the prompt claims the session, what
		// the wake left joins what the follow-up found there.
		expect(await followUp({ waitsOut: "observed" })).toEqual(nothingFromTheOtherRun);
	}, 30_000);

	it("returns none of a competing wake's finished report as its own when it is cancelled waiting", async () => {
		// The wake's run ends on a report while the follow-up waits it out, with the monitor attached: neither its
		// report turn nor the messages its run ends with are the follow-up's.
		expect(await followUp({ waitsOut: "observed", cancelWhileWaiting: true, wakeFinishes: true })).toEqual(
			nothingFromTheOtherRun,
		);
	}, 30_000);

	it("returns none of a competing wake's finished report as a structured turn's output when it is cancelled waiting", async () => {
		// A structured turn's output is the text its runs collected, from their replies and from the messages a run
		// ends with; the wake's are neither.
		expect(
			await followUp({
				waitsOut: "observed",
				cancelWhileWaiting: true,
				wakeFinishes: true,
				outputSchema: { type: "object", properties: { summary: { type: "string" } } },
			}),
		).toEqual(nothingFromTheOtherRun);
	}, 30_000);

	it("salvages its own partial text, and none of a competing wake's finished report, after waiting the wake out", async () => {
		// The positive half of the rows above: once its own run starts, the follow-up's partial reply is its own.
		expect(
			await followUp({
				waitsOut: "observed",
				wakeFinishes: true,
				ownPartial: assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
				}),
			}),
		).toEqual({ ...nothingFromTheOtherRun, lastActivity: true, own: true });
	}, 30_000);

	it("salvages the partial text its own run left after its prompt waited a wake out", async () => {
		// The positive half of the rows above: the run the prompt claimed is the follow-up's, and so is the
		// partial reply it leaves.
		expect(
			await followUp({
				waitsOut: "observed",
				ownPartial: assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
				}),
			}),
		).toEqual({ ...nothingFromTheOtherRun, lastActivity: true, own: true });
	}, 30_000);
});

describe("a follow-up's requests and yield while its prompt waits an IRC wake out", () => {
	const FOLLOW_UP_ID = "salvage-boundary-wake-accounting";
	const SUMMARY_SCHEMA = { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] };

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** What one reply bills: `input` and `output` tokens, and `cost` in all. */
	const billed = (input: number, output: number, cost: number): AssistantMessage["usage"] => ({
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	});
	/** What each reply of the wake's run bills: its own drive's, none of it the follow-up's. */
	const WAKE_USAGE = billed(1_000, 200, 0.04);
	/** What each reply of the follow-up's own run bills. */
	const OWN_USAGE = billed(30, 7, 0.01);

	/** A reply whose one call is a `yield` of `summary`, billing `usage`. */
	const yieldReply = (id: string, summary: string, usage: AssistantMessage["usage"]): AssistantMessage =>
		assistantMessage({
			stopReason: "toolUse",
			content: [{ type: "toolCall", id, name: "yield", arguments: { data: { summary } } }],
			usage,
		});

	/** A run's reply as the monitor sees it: it starts, a `read` runs while it streams, and it ends. */
	const emitReply = (handle: FakeSession, transcript: AssistantMessage[], reply: AssistantMessage): void => {
		transcript.push(reply);
		handle.emit({ type: "message_start", message: reply });
		const readId = `read-${transcript.length}`;
		handle.emit({ type: "tool_execution_start", toolCallId: readId, toolName: "read", args: { path: "notes.txt" } });
		handle.emit({
			type: "tool_execution_end",
			toolCallId: readId,
			toolName: "read",
			isError: false,
			result: { content: [{ type: "text", text: "notes" }] },
		});
		handle.emit({ type: "message_end", message: reply });
	};

	/** A reply that calls `yield`, then that call running: the yield tool accepts `summary`, or rejects it. */
	const emitYield = (
		handle: FakeSession,
		transcript: AssistantMessage[],
		id: string,
		summary: string,
		accepted: boolean,
		usage: AssistantMessage["usage"],
	): void => {
		emitReply(handle, transcript, yieldReply(id, summary, usage));
		handle.emit({ type: "tool_execution_start", toolCallId: id, toolName: "yield", args: { data: { summary } } });
		handle.emit(
			accepted
				? {
						type: "tool_execution_end",
						toolCallId: id,
						toolName: "yield",
						isError: false,
						result: {
							content: [{ type: "text", text: "Result submitted." }],
							details: { status: "success", data: { summary } },
						},
					}
				: {
						type: "tool_execution_end",
						toolCallId: id,
						toolName: "yield",
						isError: true,
						result: { content: [{ type: "text", text: "data does not match the output schema" }] },
					},
		);
	};

	/**
	 * A follow-up whose one prompt waits an IRC wake's run out, with the monitor attached: the wake's run starts,
	 * replies as `wake` says, and ends. Then the follow-up is cancelled while it waits, or, with `own`, its prompt
	 * claims the session and its own run replies as `own` says and ends. Each reply runs a `read` while it
	 * streams. `wake`: `report` ends on prose; `yield` submits a yield the yield tool accepts; `rejectedYields`
	 * submits as many as the drive stops at, each rejected. `own`: `report` ends on prose; `yield` submits a yield.
	 * Each reply of the wake's run bills {@link WAKE_USAGE}, and each of the follow-up's own {@link OWN_USAGE}.
	 */
	const followUp = async (options: {
		wake: "report" | "yield" | "rejectedYields";
		own?: "report" | "yield";
		requestBudget?: number;
	}): Promise<SingleResult> => {
		const cancel = new AbortController();
		const transcript: AssistantMessage[] = [previousDriveReply()];
		const fake = fakeSession({
			onPrompt: async (handle, index) => {
				// A prompt after the first (a reminder) finds the session idle and sends nothing.
				if (index > 1) return;
				handle.emit({ type: "agent_start" });
				if (options.wake === "report") {
					emitReply(
						handle,
						transcript,
						assistantMessage({
							stopReason: "stop",
							content: [{ type: "text", text: WAKE_TEXT }],
							usage: WAKE_USAGE,
						}),
					);
				} else {
					const attempts = options.wake === "yield" ? 1 : MAX_YIELD_TOOL_ERRORS;
					for (let attempt = 1; attempt <= attempts; attempt++) {
						emitYield(
							handle,
							transcript,
							`wake-yield-${attempt}`,
							WAKE_TEXT,
							options.wake === "yield",
							WAKE_USAGE,
						);
					}
				}
				handle.emit({ type: "agent_end", messages: transcript.slice(1) });
				if (!options.own) {
					cancel.abort();
					await new Promise<never>(() => {});
				}
				// The wake's run has ended: the prompt claims the session, and its own run starts.
				handle.prompts[index - 1]?.options?.onRunClaim?.();
				handle.emit({ type: "agent_start" });
				const before = transcript.length;
				if (options.own === "yield") emitYield(handle, transcript, "own-yield", OWN_REPLY_TEXT, true, OWN_USAGE);
				else {
					emitReply(
						handle,
						transcript,
						assistantMessage({
							stopReason: "stop",
							content: [{ type: "text", text: OWN_REPLY_TEXT }],
							usage: OWN_USAGE,
						}),
					);
				}
				handle.emit({ type: "agent_end", messages: transcript.slice(before) });
			},
			extra: {
				state: { messages: transcript },
				getLastAssistantMessage: () => transcript[transcript.length - 1],
				setWorkPoolYieldItems: () => {},
				getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
				trackIrcReply: () => {},
				hasIrcInterrupts: () => false,
			},
		});
		AgentRegistry.global().register({
			id: FOLLOW_UP_ID,
			displayName: FOLLOW_UP_ID,
			kind: "sub",
			session: fake.session,
			status: "running",
		});
		return runSubagentFollowUpTurn({
			id: FOLLOW_UP_ID,
			agent: taskAgent,
			message: "continue",
			signal: cancel.signal,
			// A run that ends on prose answers without a yield: no schema asks it for one.
			outputSchema: options.own === "report" ? undefined : SUMMARY_SCHEMA,
			softRequestBudget: options.requestBudget,
		});
	};

	/** What a result spent and took: its requests, the budget it crossed, its structured data and its yields. */
	const accounting = (result: SingleResult) => ({
		requests: result.requests,
		crossedBudget: result.crossedBudget,
		data: result.structuredOutput?.data,
		yields: result.extractedToolData?.yield?.length,
		stoppedOnYields: `${result.error ?? ""}\n${result.stderr}`.includes("invalid yield results"),
	});

	const nothingTaken = {
		requests: 0,
		crossedBudget: undefined,
		data: undefined,
		yields: undefined,
		stoppedOnYields: false,
	};

	/** What a result billed: its tokens, its usage and cost, and the context size it reports. */
	const billing = (result: SingleResult) => ({
		tokens: result.tokens,
		usage: result.usage && { input: result.usage.input, output: result.usage.output, cost: result.usage.cost.total },
		contextTokens: result.contextTokens,
	});

	it("spends none of its requests or budget on the wake's replies when it is cancelled waiting", async () => {
		// The wake's reply and the call it runs while it streams are two requests at the budget, had they been the
		// follow-up's.
		expect(accounting(await followUp({ wake: "report", requestBudget: 2 }))).toEqual(nothingTaken);
	}, 30_000);

	it("returns none of the wake's yield as its structured result when it is cancelled waiting", async () => {
		expect(accounting(await followUp({ wake: "yield", requestBudget: 20 }))).toEqual(nothingTaken);
	}, 30_000);

	it("stops on none of the wake's rejected yields when it is cancelled waiting", async () => {
		expect(accounting(await followUp({ wake: "rejectedYields", requestBudget: 20 }))).toEqual(nothingTaken);
	}, 30_000);

	it("spends its own run's requests and reaches its budget after waiting out a wake that yielded", async () => {
		// The positive half of the rows above: its own reply and the call it runs are its two requests, at its
		// budget. The wake's yield started no check the follow-up's own run would defer to.
		expect(accounting(await followUp({ wake: "yield", own: "report", requestBudget: 2 }))).toEqual({
			...nothingTaken,
			requests: 2,
			crossedBudget: 2,
		});
	}, 30_000);

	it("takes the yield its own run submits, and none of the wake's, after waiting the wake out", async () => {
		expect(accounting(await followUp({ wake: "yield", own: "yield", requestBudget: 20 }))).toEqual({
			...nothingTaken,
			requests: 2,
			data: { summary: OWN_REPLY_TEXT },
			yields: 1,
		});
	}, 30_000);

	it("bills none of the wake's tokens or cost when cancelled waiting, and reports the context it left", async () => {
		// The wake's drive counts what its reply billed. The context the reply left is the session's, which the
		// follow-up goes on in, so the context size it reports is the wake's.
		expect(billing(await followUp({ wake: "report" }))).toEqual({
			tokens: 0,
			usage: undefined,
			contextTokens: usageContextTokens(WAKE_USAGE),
		});
	}, 30_000);

	it("bills its own run's tokens and cost, and none of the wake's, after waiting the wake out", async () => {
		// The positive half: once its prompt claims the session, what its own reply bills is its own.
		expect(billing(await followUp({ wake: "yield", own: "report" }))).toEqual({
			tokens: OWN_USAGE.input + OWN_USAGE.output,
			usage: { input: OWN_USAGE.input, output: OWN_USAGE.output, cost: OWN_USAGE.cost.total },
			contextTokens: usageContextTokens(OWN_USAGE),
		});
	}, 30_000);
});
