/**
 * Result ownership of a subagent drive. The executor decides a task's result from session-wide
 * state, so each of its reads is bounded to the work this drive started: the route stop, the kept
 * retry failure and the transcript's last reply are each compared with what the session already
 * carried when the drive began (`routeStopAtStart`, `retryFailureAtStart`, `replyAtStart`), and
 * the reply is read with `runsOnly`, so one from outside the agent's runs is never the outcome.
 *
 * Each bound gets a pair: the drive must return its OWN result when the session carries an earlier
 * task's state, and it must still report a stop or a failure its own run recorded. The negative
 * half alone would accept the same wrong failure worded differently, so every row names the result
 * it requires, not only the text it refuses. The control for that is the three bounds dropped
 * together with generic text in their result branches: it reddens every row the executor decides.
 *
 * The positive half is doubled, because what these bounds compare is object identity rather than
 * equality of fields. One row per bound gives the drive's own stop and the earlier one the same
 * text, and the drive's own kept failure the same failed reply as the earlier one, so a comparison
 * refactored onto `routeStop.reason` or `failure.error` reads this drive's own state as the state
 * it started with and reports nothing.
 *
 * The drive's own result reads ask the session's reader for nothing: they read the monitor's own
 * replies. The reader has two callers left in `task/executor.ts`, both for the cancellation salvage,
 * which reads the session on purpose (it runs where the monitor saw no reply of its own): the
 * boundary it takes when the monitor is given its session, and the salvage read itself. Each is
 * bounded here. The session's own filter is bounded by the row that reads it both ways (and, across
 * the copies a rebuilt context hands back, by `test/session/run-only-reply-reader.test.ts`); the
 * salvage read's `runsOnly` argument by the row whose newest reply came from outside the agent's
 * runs; the boundary by the silent-drive rows, also once a rebuilt context hands the reply the drive
 * began with back as a copy, which the boundary refuses by the identity stored with the reply
 * (`sessionMessagePersistenceKey`), never by the object. The boundary refuses every reply the session held when the
 * drive began, not only that one: the rows whose prompt navigates the tree bound it for an earlier
 * task's reply on the drive's branch and on another branch, and the rows whose session could not list
 * its replies at the start (read from the newest compaction on, or switched to another session file)
 * bound what the salvage takes then: the reply the drive's own run ended with, and no other.
 *
 * Three of these bounds hold at this commit and had no row of their own, which is why the rows for
 * them exist: a mutation diagonal over the drive's result reads — dropping each bound in turn —
 * survived every row of `agent-session-retry-task-result`, `agent-session-retry-recovery`,
 * `executor-result-acceptance` and `tools/irc`, with sabotage controls proving those files reach
 * the mutated code and can fail on it. The fourth, the reply a drive may claim as its own, did not
 * hold: the last rows of this file were red before the commits that add them, where a drive whose
 * runs sent no request answered with the reply of a drive before it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { runSubprocess, SUBAGENT_WARNING_MISSING_YIELD } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const AGENT_ID = "result-ownership";

/** Text only an earlier task's state carries: it must never reach this drive's result. */
const EARLIER_ROUTE_STOP = "ROUTE STOP an earlier task left behind";
const EARLIER_RETRY_FAILURE = "RETRY FAILURE an earlier task left behind";
const EXTERNAL_REPLY = "REPLY from outside the agent's runs";
/** The external reply's own text, so a reader of its content leaks it as visibly as its error. */
const EXTERNAL_REPLY_TEXT = "TEXT of the reply from outside the agent's runs";
/** Text this drive's own run produces: it must reach this drive's result. */
const OWN_ROUTE_STOP = "ROUTE STOP this drive's own run recorded";
const OWN_RETRY_FAILURE = "RETRY FAILURE this drive's own run kept";
const OWN_REPLY_FAILURE = "FAILURE this drive's own run ended with";
const OWN_REPLY_TEXT = "TEXT of this drive's own run's reply";
/** Text an earlier task's state and this drive's own both carry: only identity tells them apart. */
const SAME_ROUTE_STOP = "ROUTE STOP whose wording says nothing about whose it is";
const SAME_RETRY_FAILURE = "RETRY FAILURE whose reply is the one the earlier task kept";
/** Text the reply an earlier drive ended with carries: a drive that sends nothing must not report it. */
const PREVIOUS_DRIVE_FAILURE = "FAILURE the drive before this one ended with";
const PREVIOUS_DRIVE_TEXT = "TEXT of the reply the drive before this one ended with";
/** A terminal refusal the session pruned and kept returning until this drive's first run started. */
const PRUNED_REFUSAL = "REFUSAL the session pruned and retained for post-settle readers";
/** The outcome maintenance synthesises when it gives up on a turn, retained with no reply of its own. */
const RECOVERY_GAVE_UP = "OUTCOME the session synthesised when recovery gave up on this drive's turn";
/** Text a run of this drive left half-written before it was cancelled: its own, and its to salvage. */
const OWN_PARTIAL_TEXT = "TEXT this drive's own run left unfinished when it was cancelled";
/** The replies two earlier tasks' runs ended with, the second the newest when the drive begins. */
const FIRST_TASK_TEXT = "TEXT of the reply the first of two earlier tasks ended with";
const SECOND_TASK_TEXT = "TEXT of the reply the second of two earlier tasks ended with";

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

type RouteStop = { code: string; reason: string; route: string; retryable: boolean };
type RetryFailure = { error: AssistantMessage; order: { run: number; ordinal: number } };

function routeStop(reason: string): RouteStop {
	return { code: "model_cooldown", reason, route: "openai/mock", retryable: false };
}

function retryFailure(errorMessage: string): RetryFailure {
	return { error: assistantMessage({ stopReason: "error", errorMessage }), order: { run: 1, ordinal: 1 } };
}

/** Each reply's own millisecond: no two replies share the key a reply's identity is read from (`sessionMessagePersistenceKey`). */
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

/** The text blocks of `message`, joined: what a reader of a reply's content would surface. */
function textOf(message: AssistantMessage | undefined): string {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content
		.map(block => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
		.filter(Boolean)
		.join("\n");
}

interface HarnessOptions {
	/** State the session already carried when the drive began, as an earlier task left it. */
	carried?: { routeStop?: RouteStop; retryFailure?: RetryFailure };
	/** State this drive's own first run records, replacing what the session carried. */
	records?: { routeStop?: RouteStop; retryFailure?: RetryFailure };
	/** The reply each of this drive's runs ends with; a `stop` reply by default. */
	ownReply?: AssistantMessage;
	/** A reply from outside the agent's runs, newer in the transcript than every run reply. */
	externalReply?: AssistantMessage;
	/** The replies the transcript already held when this drive began: an earlier drive's answers. */
	began?: AssistantMessage[];
	/** This drive's runs send no request, so they end the drive leaving no reply of their own. */
	silentRuns?: boolean;
	/**
	 * A reply this drive's own first run leaves in the transcript that the monitor never sees: the
	 * half-written answer an abort cuts off before its `message_end`, which reaches a reader through
	 * the session and through nothing else. The runs send no request otherwise, as `silentRuns` does.
	 */
	partialReply?: AssistantMessage;
	/** Cancelled from inside this drive's first run, as a caller's cancel cuts a drive off mid-work. */
	cancelOnFirstRun?: AbortController;
	/**
	 * A reply the session's reader keeps returning until this drive's first run starts, and stops
	 * returning after it: a terminal refusal pruned from the transcript and retained for post-settle
	 * readers, which the next run's start clears. Its going changes the reader's answer mid-drive.
	 */
	retainedUntilFirstPrompt?: AssistantMessage;
	/**
	 * A terminal outcome the session synthesises for this drive and retains once its first run has
	 * started, without emitting a reply for it: what maintenance records when it gives up on a turn.
	 */
	retainsAfterFirstPrompt?: AssistantMessage;
	/**
	 * A terminal failure the session retained before this drive began that nothing during the drive
	 * clears: the session's reader answers with it all along, as the real reader does while it holds one.
	 */
	retainedThroughout?: AssistantMessage;
	/**
	 * The session manager read its session from the newest compaction on, as a resume does: it refuses
	 * to list its entries, so the replies before the cut are not known when the drive begins.
	 */
	historyFromCut?: boolean;
	/** This drive's first run moves the session to another session file, as a switch does. */
	switchesSession?: boolean;
	/**
	 * A reply from before this drive that its first run makes the transcript's newest with no
	 * `message_end`: what a load of the entries before the cut and a tree navigation to one of them
	 * bring back, or a switch to another session file.
	 */
	broughtBack?: AssistantMessage;
}

/**
 * The executor's run surface, with the session-wide result state under the test's control. What
 * `carried` names is there before the drive starts and stays; what `records` names replaces it
 * while the drive's own first run is in flight, which is what makes it this drive's.
 */
function createHarness(options: HarnessOptions): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const runReplies: AssistantMessage[] = [...(options.began ?? [])];
	const disposers: Array<() => void> = [];
	let liveRouteStop = options.carried?.routeStop;
	let liveRetryFailure = options.carried?.retryFailure;
	let prompts = 0;
	const emit = (event: AgentSessionEvent) => {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const listener of [...listeners]) listener(event);
	};
	const session = {
		applyPendingPrompt: async (_reason: string) => {},
		state: { messages: runReplies },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: {
			appendSessionInit: () => {},
			getSessionFile: () => undefined,
			...(options.switchesSession
				? { getSessionId: () => (prompts === 0 ? "the session the drive began on" : "the session it switched to") }
				: {}),
			...(options.historyFromCut
				? {
						isHistoryLoaded: () => false,
						getEntries: () => {
							throw new Error("The entries before the newest compaction's cut are not loaded");
						},
					}
				: {}),
		},
		settings: Settings.isolated(),
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		getMountedXdevToolNames: () => [],
		getToolByName: () => undefined,
		setActiveToolsByName: async () => {},
		setWorkPoolYieldItems: () => {},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (_text: string) => {
			prompts += 1;
			if (prompts === 1 && options.records) {
				if (options.records.routeStop) liveRouteStop = options.records.routeStop;
				if (options.records.retryFailure) liveRetryFailure = options.records.retryFailure;
			}
			// A reply the monitor never receives: appended to the transcript with no `message_end`.
			if (prompts === 1 && options.partialReply) runReplies.push(options.partialReply);
			if (prompts === 1 && options.broughtBack) runReplies.push(options.broughtBack);
			if (prompts === 1) options.cancelOnFirstRun?.abort();
			if (options.silentRuns || options.partialReply) return true;
			const message = options.ownReply ?? assistantMessage({ stopReason: "stop" });
			runReplies.push(message);
			emit({ type: "message_end", message } as AgentSessionEvent);
			return true;
		},
		waitForIdle: async () => {},
		isAdvisorActive: () => false,
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		// What the session's own reader answers. It is deliberately not the drive's own work: a reader
		// that returns a reply no run of this drive produced, and that changes its answer while the
		// drive runs, is what the executor must not decide a result from.
		getLastAssistantMessage: (readerOptions?: { runsOnly?: boolean }) => {
			const retained = (prompts === 0 ? options.retainedUntilFirstPrompt : undefined) ?? options.retainedThroughout;
			const newest = runReplies[runReplies.length - 1];
			if (readerOptions?.runsOnly === true) return retained ?? newest;
			return retained ?? options.externalReply ?? newest;
		},
		get retainedTerminalFailure(): AssistantMessage | undefined {
			if (options.retainedThroughout) return options.retainedThroughout;
			return prompts === 0 ? options.retainedUntilFirstPrompt : options.retainsAfterFirstPrompt;
		},
		get lastRouteStop(): RouteStop | undefined {
			return liveRouteStop;
		},
		get unresolvedRetryFailure(): RetryFailure | undefined {
			return liveRetryFailure;
		},
		// The kept failure is the session's newest reply on every read, so only the drive-start
		// comparison can tell an earlier task's from this drive's.
		retryFailureOutranks: () => true,
		isNewestReplyOf: () => false,
		hasPendingAsyncWork: () => false,
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		settleAsyncWork: async () => {},
		abort: async () => {},
		addDisposer: (dispose: () => void) => {
			disposers.push(dispose);
		},
		dispose: async () => {
			for (const dispose of disposers.splice(0)) dispose();
		},
		setIrcWakeTurnObserver: () => {},
		trackIrcReply: () => {},
		holdIrcWakes: () => () => {},
		subscribeRunState: () => () => {},
		isParentIrcSteer: () => false,
		asyncJobManager: undefined,
	};
	return session as unknown as AgentSession;
}

/** Session creation standing in for the SDK's, registering the agent's ref as the SDK does. */
function useRegisteredSession(session: AgentSession, artifactsDir: string): void {
	session.sessionManager.getArtifactsDir = () => artifactsDir;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
		AgentRegistry.global().register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			session,
			status: "running",
		});
		return {
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} as CreateAgentSessionResult;
	});
}

describe("subagent drive result ownership", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-result-ownership-");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		tempDir.removeSync();
	});

	const drive = (session: AgentSession, signal?: AbortSignal, structured?: boolean) => {
		useRegisteredSession(session, tempDir.path());
		return runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: baseAgent,
			task: "do the work",
			index: 0,
			id: AGENT_ID,
			...(signal ? { signal } : {}),
			...(structured === undefined ? {} : { structured }),
		});
	};

	/**
	 * The result a drive whose runs answered and never yielded returns on its own: the ordinary
	 * missing-yield outcome, and nothing else. Every row that must not inherit an earlier task's
	 * state requires exactly this, so a wrong failure under any wording fails the row.
	 */
	const ownMissingYieldResult = {
		exitCode: 0,
		error: undefined,
		stderr: SUBAGENT_WARNING_MISSING_YIELD,
		outputStartsWithWarning: true,
	};
	const outcomeOf = (result: { exitCode: number; error?: string; stderr: string; output?: string }) => ({
		exitCode: result.exitCode,
		error: result.error,
		stderr: result.stderr,
		outputStartsWithWarning: String(result.output ?? "").startsWith(SUBAGENT_WARNING_MISSING_YIELD),
	});

	it("returns its own result when the session carried a route stop from before the drive", async () => {
		const result = await drive(createHarness({ carried: { routeStop: routeStop(EARLIER_ROUTE_STOP) } }));

		expect(outcomeOf(result)).toEqual(ownMissingYieldResult);
		expect(`${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`).not.toContain(EARLIER_ROUTE_STOP);
	}, 30_000);

	it("reports a route stop its own run recorded", async () => {
		// The positive half of the same bound: the drive-start comparison must not blind the drive
		// to a stop of its own, which is the whole reason a route stop reaches the result.
		const result = await drive(
			createHarness({
				carried: { routeStop: routeStop(EARLIER_ROUTE_STOP) },
				records: { routeStop: routeStop(OWN_ROUTE_STOP) },
			}),
		);

		expect({ exitCode: result.exitCode, reports: result.stderr.includes(OWN_ROUTE_STOP) }).toEqual({
			exitCode: 1,
			reports: true,
		});
		expect(result.stderr).not.toContain(EARLIER_ROUTE_STOP);
	}, 30_000);

	it("reports a route stop of its own that reads exactly like the one the session carried", async () => {
		// The bound is the stop object, not its wording: both stops here carry the same code, route
		// and reason. A comparison on `reason` would read this drive's own stop as the one it began
		// with and report nothing, and the row above could not tell the difference.
		const result = await drive(
			createHarness({
				carried: { routeStop: routeStop(SAME_ROUTE_STOP) },
				records: { routeStop: routeStop(SAME_ROUTE_STOP) },
			}),
		);

		expect({ exitCode: result.exitCode, reports: result.stderr.includes(SAME_ROUTE_STOP) }).toEqual({
			exitCode: 1,
			reports: true,
		});
	}, 30_000);

	it("returns its own result when the session carried a kept retry failure from before the drive", async () => {
		const result = await drive(createHarness({ carried: { retryFailure: retryFailure(EARLIER_RETRY_FAILURE) } }));

		expect(outcomeOf(result)).toEqual(ownMissingYieldResult);
		expect(`${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`).not.toContain(EARLIER_RETRY_FAILURE);
	}, 30_000);

	it("reports a kept retry failure its own run kept", async () => {
		// The positive half: a failure this drive's run could not retry past is its result, even
		// though the session was already carrying one when the drive began.
		const result = await drive(
			createHarness({
				carried: { retryFailure: retryFailure(EARLIER_RETRY_FAILURE) },
				records: { retryFailure: retryFailure(OWN_RETRY_FAILURE) },
			}),
		);

		expect({ exitCode: result.exitCode, reports: result.stderr.includes(OWN_RETRY_FAILURE) }).toEqual({
			exitCode: 1,
			reports: true,
		});
		expect(result.stderr).not.toContain(EARLIER_RETRY_FAILURE);
	}, 30_000);

	it("reports a kept retry failure of its own that wraps the reply the earlier one wrapped", async () => {
		// The bound is the kept-failure record, not the reply inside it: a retry of this drive's own
		// can keep the same failed reply an earlier task kept. A comparison on `failure.error` would
		// report nothing here.
		const sharedReply = assistantMessage({ stopReason: "error", errorMessage: SAME_RETRY_FAILURE });
		const result = await drive(
			createHarness({
				carried: { retryFailure: { error: sharedReply, order: { run: 1, ordinal: 1 } } },
				records: { retryFailure: { error: sharedReply, order: { run: 2, ordinal: 1 } } },
			}),
		);

		expect({ exitCode: result.exitCode, reports: result.stderr.includes(SAME_RETRY_FAILURE) }).toEqual({
			exitCode: 1,
			reports: true,
		});
	}, 30_000);

	it("takes its own run's reply as the outcome, not a newer reply from outside the agent's runs", async () => {
		// The drive's own run ended on a failure of its own, and a different failed reply from
		// outside the agent's runs is the transcript's newest. The task's result is its run's. The
		// two replies differ in their text as well as their error, so a reader of either field that
		// stopped asking for `runsOnly` surfaces the outside reply here.
		const result = await drive(
			createHarness({
				ownReply: assistantMessage({
					stopReason: "error",
					errorMessage: OWN_REPLY_FAILURE,
					content: [{ type: "text", text: OWN_REPLY_TEXT }],
				}),
				externalReply: assistantMessage({
					stopReason: "error",
					errorMessage: EXTERNAL_REPLY,
					content: [{ type: "text", text: EXTERNAL_REPLY_TEXT }],
				}),
			}),
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, reports: result.stderr.includes(OWN_REPLY_FAILURE) }).toEqual({
			exitCode: 1,
			reports: true,
		});
		expect(everything).not.toContain(EXTERNAL_REPLY);
		expect(everything).not.toContain(EXTERNAL_REPLY_TEXT);
	}, 30_000);

	it("skips a reply from outside the agent's runs when the session's own reader is asked for runs only", async () => {
		// The rows above assert that the executor ASKS for `runsOnly`; this asserts that the session
		// HONOURS it. Without both, a filter that stopped filtering would leave every caller of the
		// option looking right and reading the reply it was written to skip.
		const live = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["system prompt"], messages: [], tools: [] } }),
			sessionManager: SessionManager.inMemory("/tmp"),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: { find: () => undefined } as never,
		});
		try {
			live.agent.appendMessage(
				assistantMessage({ stopReason: "stop", content: [{ type: "text", text: OWN_REPLY_TEXT }] }),
			);
			live.agent.emitExternalEvent({
				type: "message_end",
				message: assistantMessage({
					stopReason: "error",
					errorMessage: EXTERNAL_REPLY,
					content: [{ type: "text", text: EXTERNAL_REPLY_TEXT }],
				}),
			});
			for (let turn = 0; turn < 50 && live.getLastAssistantMessage()?.stopReason !== "error"; turn++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}

			expect({
				anyReply: textOf(live.getLastAssistantMessage()),
				runsOnly: textOf(live.getLastAssistantMessage({ runsOnly: true })),
			}).toEqual({ anyReply: EXTERNAL_REPLY_TEXT, runsOnly: OWN_REPLY_TEXT });
		} finally {
			await live.dispose();
		}
	}, 30_000);

	it("does not report the reply this drive began with when its own runs send no request", async () => {
		// A kept-alive follow-up whose route is blocked sends nothing, so the transcript still ends with
		// the reply the drive before it produced. Every other row here gives the drive a reply of its
		// own and so asks which reply wins; this one asks whether a drive with no reply of its own
		// answers with somebody else's. The failure it guards is a follow-up returning the previous
		// drive's provider error as though a run of its own had produced it.
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				silentRuns: true,
			}),
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			exitCode: 1,
			stderr: SUBAGENT_WARNING_MISSING_YIELD,
		});
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
	}, 30_000);

	it("does not claim a reply the session's reader starts returning only after this drive's first run", async () => {
		// The drive before this one ended in a terminal refusal; the session pruned it from the
		// transcript and kept returning it to post-settle readers, and the first run of this drive
		// clears that retention, so the reader's answer changes mid-drive from the refusal to the
		// reply of the drive before THAT one. Excluding the one reply a drive began with cannot see
		// this; owning the replies can, since this drive's runs produced neither.
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				retainedUntilFirstPrompt: assistantMessage({ stopReason: "error", errorMessage: PRUNED_REFUSAL }),
				silentRuns: true,
			}),
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			exitCode: 1,
			stderr: SUBAGENT_WARNING_MISSING_YIELD,
		});
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
		expect(everything).not.toContain(PRUNED_REFUSAL);
	}, 30_000);

	it("reports its own blocked route when its runs send no request", async () => {
		// The other half of the same path, and the half the changelog claims: a run whose route hook
		// let no request go out records the session's route stop as it ends. The drive answers with
		// that stop of its own, not with the reply of the drive before it.
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				records: { routeStop: routeStop(OWN_ROUTE_STOP) },
				silentRuns: true,
			}),
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, reports: result.stderr.includes(OWN_ROUTE_STOP) }).toEqual({
			exitCode: 1,
			reports: true,
		});
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
	}, 30_000);

	it("claims neither an earlier drive's reply nor a newer one from outside the agent's runs", async () => {
		// The session's reader can answer with either: the run reply the drive began with, or a newer
		// reply from outside the agent's runs. A drive whose runs send no request owns neither.
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				externalReply: assistantMessage({
					stopReason: "error",
					errorMessage: EXTERNAL_REPLY,
					content: [{ type: "text", text: EXTERNAL_REPLY_TEXT }],
				}),
				silentRuns: true,
			}),
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			exitCode: 1,
			stderr: SUBAGENT_WARNING_MISSING_YIELD,
		});
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
		expect(everything).not.toContain(EXTERNAL_REPLY);
		expect(everything).not.toContain(EXTERNAL_REPLY_TEXT);
	}, 30_000);

	it("reports a terminal outcome the session retained for this drive with no reply of its own", async () => {
		// Recovery that gives up on a turn records the outcome on the session and emits no reply for it,
		// so the drive's own runs leave the turn it gave up on as their last reply. The diagnostic is
		// still this drive's: a record the drive began with belongs to the drive before it, and a run's
		// start clears it, so one that differs was retained here.
		const result = await drive(
			createHarness({
				ownReply: assistantMessage({ stopReason: "length", content: [{ type: "text", text: OWN_REPLY_TEXT }] }),
				retainsAfterFirstPrompt: assistantMessage({ stopReason: "error", errorMessage: RECOVERY_GAVE_UP }),
			}),
		);

		expect({ exitCode: result.exitCode, reports: result.stderr.includes(RECOVERY_GAVE_UP) }).toEqual({
			exitCode: 1,
			reports: true,
		});
	}, 30_000);
	it("salvages the partial text its own cancelled run left behind", async () => {
		// Salvage is why a cancelled child reports its last activity instead of "(no output)". The
		// text it recovers is one the monitor never saw: an abort cuts the turn off before its
		// `message_end`, so the half-written reply reaches a reader through the session alone. This is
		// the half that a repair reading the monitor here loses, and the reason the site cannot simply
		// stop reading the session.
		const cancel = new AbortController();
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				partialReply: assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
				}),
				cancelOnFirstRun: cancel,
			}),
			cancel.signal,
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, salvaged: String(result.output ?? "").includes(OWN_PARTIAL_TEXT) }).toEqual({
			exitCode: 1,
			salvaged: true,
		});
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
	}, 30_000);

	it("salvages nothing from the drive before it when a cancelled drive's runs send no request", async () => {
		// The other half, and the defect: a kept-alive follow-up whose route is blocked adds no reply,
		// so the transcript still ends with the reply the drive before it produced. Cancelled, the
		// drive takes its last activity from the session, and that reply is not its activity. The row
		// above keeps the salvage this one refuses, so neither emptying the salvage nor leaving it
		// unbounded passes both.
		const cancel = new AbortController();
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				silentRuns: true,
				cancelOnFirstRun: cancel,
			}),
			cancel.signal,
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect(result.exitCode).toBe(1);
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
	}, 30_000);

	it("salvages nothing when a retained failure hid the reply the drive began with", async () => {
		// The reply a drive begins with is not always the one its reader answers: while the session
		// holds a terminal failure it pruned, that failure stands in front of the transcript's own
		// last reply, and the first run clears it. A cancelled silent drive then reads a reply the
		// boundary never saw, which identity alone cannot refuse — the retained record can, and it is
		// the session's own, as the route stop and the kept failure beside it are.
		const cancel = new AbortController();
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				retainedUntilFirstPrompt: assistantMessage({ stopReason: "error", errorMessage: PRUNED_REFUSAL }),
				silentRuns: true,
				cancelOnFirstRun: cancel,
			}),
			cancel.signal,
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect(result.exitCode).toBe(1);
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
		expect(everything).not.toContain(PREVIOUS_DRIVE_TEXT);
	}, 30_000);

	/** An agent session of its own: the real reader, a transcript in memory. */
	const liveSession = () =>
		new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["system prompt"], messages: [], tools: [] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: { find: () => undefined } as never,
		});

	for (const rebuild of ["a tree navigation to that reply", "a model-context rebuild"] as const) {
		it(`salvages nothing from the drive before it when ${rebuild} hands that reply back as a copy`, async () => {
			// The silent-drive row above, through the real session's reader and transcript. The drive
			// before this one was cut off (a `length` stop), and a context rebuilt from the session hands
			// a cut-off reply out as a copy of the stored one. This drive's run rebuilds the context and is
			// cancelled before it sends anything: the transcript's newest reply is still the earlier
			// drive's, now as a copy. The boundary refused that reply by its object, so it salvaged the
			// copy as this drive's last activity; the identity stored with the reply is in the copy too.
			const live = liveSession();
			try {
				live.sessionManager.appendMessage({ role: "user", content: "the earlier drive", timestamp: Date.now() });
				const earlier = live.sessionManager.appendMessage(
					assistantMessage({ stopReason: "length", content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }] }),
				);
				// An entry after the earlier reply, so the navigation moves the leaf and rebuilds.
				live.sessionManager.appendCustomEntry("after-the-earlier-drive", {});
				live.replaceMessagesFromSessionContext(live.buildDisplaySessionContext().messages);
				const began = live.getLastAssistantMessage({ runsOnly: true });
				const cancel = new AbortController();
				let copied = false;
				vi.spyOn(live, "prompt").mockImplementation(async () => {
					if (rebuild === "a tree navigation to that reply") {
						const navigation = await live.navigateTree(earlier);
						if (navigation.cancelled) throw new Error("Expected the navigation to the earlier reply");
					} else {
						live.replaceMessagesFromSessionContext(live.buildDisplaySessionContext().messages);
					}
					const now = live.getLastAssistantMessage({ runsOnly: true });
					copied = now !== began && textOf(now) === PREVIOUS_DRIVE_TEXT;
					cancel.abort();
					return true;
				});

				const result = await drive(live, cancel.signal);

				const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
				expect({
					began: textOf(began),
					copied,
					exitCode: result.exitCode,
					salvaged: everything.includes(PREVIOUS_DRIVE_TEXT),
				}).toEqual({ began: PREVIOUS_DRIVE_TEXT, copied: true, exitCode: 1, salvaged: false });
			} finally {
				await live.dispose();
			}
		}, 30_000);
	}

	for (const target of [
		{ name: "the reply it began with", branch: "the drive's", to: "second" },
		{ name: "an earlier task's reply on its branch", branch: "the drive's", to: "first" },
		{ name: "an earlier task's reply on another branch", branch: "another", to: "first" },
	] as const) {
		it(`salvages nothing when a tree navigation in its prompt brings back ${target.name}`, async () => {
			// The drive begins on the second of two earlier tasks, so the reply its session's reader answers
			// with then is the second task's. Its run navigates the tree and is cancelled before it sends
			// anything, so it has no activity of its own to report. The navigation makes another reply the
			// newest: the second task's again as a copy, or the first task's, an ancestor of the second's or
			// on a branch of its own. Refused only by the reply it began with, the salvage reported the first
			// task's reply as this drive's last activity.
			const live = liveSession();
			try {
				live.sessionManager.appendMessage({ role: "user", content: "the first task", timestamp: Date.now() });
				const first = live.sessionManager.appendMessage(
					assistantMessage({ stopReason: "stop", content: [{ type: "text", text: FIRST_TASK_TEXT }] }),
				);
				if (target.branch === "another") (live.sessionManager as SessionManager).resetLeaf();
				live.sessionManager.appendMessage({ role: "user", content: "the second task", timestamp: Date.now() });
				const second = live.sessionManager.appendMessage(
					assistantMessage({ stopReason: "length", content: [{ type: "text", text: SECOND_TASK_TEXT }] }),
				);
				// An entry after both replies, so a navigation to either moves the leaf and rebuilds.
				live.sessionManager.appendCustomEntry("after-both-tasks", {});
				live.replaceMessagesFromSessionContext(live.buildDisplaySessionContext().messages);
				const began = textOf(live.getLastAssistantMessage({ runsOnly: true }));
				const cancel = new AbortController();
				let seen = "";
				vi.spyOn(live, "prompt").mockImplementation(async () => {
					const navigation = await live.navigateTree(target.to === "first" ? first : second);
					if (navigation.cancelled) throw new Error("Expected the navigation to complete");
					seen = textOf(live.getLastAssistantMessage({ runsOnly: true }));
					cancel.abort();
					return true;
				});

				const result = await drive(live, cancel.signal);

				const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
				expect({
					began,
					seen,
					exitCode: result.exitCode,
					lastActivity: String(result.output ?? "").includes("last activity:"),
					first: everything.includes(FIRST_TASK_TEXT),
					second: everything.includes(SECOND_TASK_TEXT),
				}).toEqual({
					began: SECOND_TASK_TEXT,
					seen: target.to === "first" ? FIRST_TASK_TEXT : SECOND_TASK_TEXT,
					exitCode: 1,
					lastActivity: false,
					first: false,
					second: false,
				});
			} finally {
				await live.dispose();
			}
		}, 30_000);
	}

	for (const { name, ...unlisted } of [
		{ name: "its session manager read the session from the newest compaction on", historyFromCut: true },
		{ name: "its run switched the session to another session file", switchesSession: true },
	]) {
		it(`salvages nothing it cannot tell from an earlier reply when ${name}`, async () => {
			// The boundary lists every reply the session held when the drive began, and refuses each. Here it
			// cannot list them all: a session manager that read its session from the newest compaction on
			// refuses to list its entries, and a switch brings in another session file's replies, which it
			// never listed. The drive's run brings an earlier reply back and sends no request, so the reply
			// the salvage reads is not known to be new, and it reports no last activity.
			const cancel = new AbortController();
			const result = await drive(
				createHarness({
					...unlisted,
					broughtBack: assistantMessage({
						stopReason: "stop",
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
					silentRuns: true,
					cancelOnFirstRun: cancel,
				}),
				cancel.signal,
			);

			const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
			expect({
				exitCode: result.exitCode,
				lastActivity: String(result.output ?? "").includes("last activity:"),
				earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
			}).toEqual({ exitCode: 1, lastActivity: false, earlier: false });
		}, 30_000);
	}

	it("salvages the reply its own run ended with when its session manager could not list the replies", async () => {
		// The positive half of the rows above: where the boundary could not list every reply, the one the
		// monitor saw this drive's own run end with is still this drive's. A message-result drive whose
		// last reply started more work has no report turn, so that reply's text reaches the result
		// through the salvage alone.
		const cancel = new AbortController();
		const result = await drive(
			createHarness({
				historyFromCut: true,
				ownReply: assistantMessage({
					stopReason: "aborted",
					content: [
						{ type: "text", text: OWN_REPLY_TEXT },
						{ type: "toolCall", id: "call-own-run", name: "read", arguments: { path: "notes.txt" } },
					],
				}),
				cancelOnFirstRun: cancel,
			}),
			cancel.signal,
			false,
		);

		expect({
			exitCode: result.exitCode,
			lastActivity: String(result.output ?? "").includes("last activity:"),
			own: String(result.output ?? "").includes(OWN_REPLY_TEXT),
		}).toEqual({ exitCode: 1, lastActivity: true, own: true });
	}, 30_000);

	it("salvages nothing from a newer reply from outside the runs when its runs send no request", async () => {
		// The salvage reads the session for runs only. A reply from outside the agent's runs, newer than
		// the reply the drive began with, is neither: it is no activity of this drive, and as the
		// transcript's newest it stands in front of the reply the boundary refuses. Read without the
		// option, the salvage took its text as this drive's last activity.
		const live = liveSession();
		try {
			live.agent.appendMessage(
				assistantMessage({ stopReason: "stop", content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }] }),
			);
			live.agent.emitExternalEvent({
				type: "message_end",
				message: assistantMessage({ stopReason: "stop", content: [{ type: "text", text: EXTERNAL_REPLY_TEXT }] }),
			});
			for (let turn = 0; turn < 50 && textOf(live.getLastAssistantMessage()) !== EXTERNAL_REPLY_TEXT; turn++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			const cancel = new AbortController();
			vi.spyOn(live, "prompt").mockImplementation(async () => {
				cancel.abort();
				return true;
			});

			const result = await drive(live, cancel.signal);

			const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
			expect({
				newest: textOf(live.getLastAssistantMessage()),
				exitCode: result.exitCode,
				outside: everything.includes(EXTERNAL_REPLY_TEXT),
				earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
			}).toEqual({ newest: EXTERNAL_REPLY_TEXT, exitCode: 1, outside: false, earlier: false });
		} finally {
			await live.dispose();
		}
	}, 30_000);

	for (const keys of ["share", "do not share"] as const) {
		it(`salvages ${keys === "share" ? "neither of two replies from different drives that share" : "its own cut-off reply when it does not share"} the persistence key of the reply it began with`, async () => {
			// The boundary tells the reply the drive began with from a later one by the persistence key stored
			// with each (`sessionMessagePersistenceKey`), because a rebuilt context hands the stored reply back as a copy. Two
			// different replies can share that key: one millisecond, one provider and model, one stop reason,
			// and no response id. Then nothing tells whose the newest one is, and the salvage takes neither:
			// the drive reports no last activity, as it does for a drive that left no reply. A collision must
			// never pick a run, and taking the newest as this drive's would pick one. The other case is the
			// control that the drive's own cut-off reply reaches the salvage at all on this path.
			const live = liveSession();
			try {
				const began = assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
				});
				const own = assistantMessage({
					stopReason: "aborted",
					content: [{ type: "text", text: OWN_PARTIAL_TEXT }],
					...(keys === "share" ? { timestamp: began.timestamp } : {}),
				});
				live.agent.appendMessage(began);
				const cancel = new AbortController();
				vi.spyOn(live, "prompt").mockImplementation(async () => {
					// The half-written reply an abort cuts off before its `message_end`: in the transcript, and
					// never seen by the drive's monitor.
					live.agent.appendMessage(own);
					cancel.abort();
					return true;
				});

				const result = await drive(live, cancel.signal);

				const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
				expect({
					sameKey: sessionMessagePersistenceKey(own) === sessionMessagePersistenceKey(began),
					newest: textOf(live.getLastAssistantMessage({ runsOnly: true })),
					exitCode: result.exitCode,
					lastActivity: String(result.output ?? "").includes("last activity:"),
					own: everything.includes(OWN_PARTIAL_TEXT),
					earlier: everything.includes(PREVIOUS_DRIVE_TEXT),
				}).toEqual({
					sameKey: keys === "share",
					newest: OWN_PARTIAL_TEXT,
					exitCode: 1,
					lastActivity: keys !== "share",
					own: keys !== "share",
					earlier: false,
				});
			} finally {
				await live.dispose();
			}
		}, 30_000);
	}

	it("does not report a terminal failure retained before it began that no run of its own cleared", async () => {
		// The retained-failure bound taken at drive start (`retainedFailureAtStart`): a record the session
		// already held when the drive began is the drive before it's. This row keeps that record through
		// the whole drive, which a hand-built session can do. No real AgentSession path to that state was
		// found, so the row stays at this level. A real session clears the record at every run's start
		// (`agent_start`) and sets it only when it prunes a run's terminal failure or maintenance gives up
		// on a turn, and the drive first reads it after its prompt resolved and the session went idle.
		// Under the executor's `throwOnDrop` that prompt either started a run, which cleared the record,
		// or threw (`PromptDroppedError`, `AgentBusyError`) and left the drive through its error path,
		// retries included, before any read. A prompt parked on a maintenance record joins the release's
		// run already in flight (`parkedOnRecord`) only while a terminal's release walk runs that turn,
		// and only interactive mode's own session takes a terminal's record: a drive's session holds
		// records its taker releases, so a drive parked on one starts its own run when the record settles,
		// or is refused as busy (test/task/length-stop-release-drive.test.ts).
		const result = await drive(
			createHarness({
				began: [
					assistantMessage({
						stopReason: "error",
						errorMessage: PREVIOUS_DRIVE_FAILURE,
						content: [{ type: "text", text: PREVIOUS_DRIVE_TEXT }],
					}),
				],
				retainedThroughout: assistantMessage({ stopReason: "error", errorMessage: PRUNED_REFUSAL }),
				silentRuns: true,
			}),
		);

		const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			exitCode: 1,
			stderr: SUBAGENT_WARNING_MISSING_YIELD,
		});
		expect(everything).not.toContain(PRUNED_REFUSAL);
		expect(everything).not.toContain(PREVIOUS_DRIVE_FAILURE);
	}, 30_000);
});
