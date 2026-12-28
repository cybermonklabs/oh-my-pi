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
 * The drive asks the session's own reader for nothing. `getLastAssistantMessage` has exactly one
 * caller left in `task/executor.ts`, the cancellation salvage (`:2468`), so no `runsOnly` argument
 * of the drive's own result reads can be got wrong: there is no drive-start read to mutate. What
 * remains is one reader in each half. The session's own filter
 * (`session/agent-session.ts:9679`) is bounded by the row before last, so a filter that stopped
 * filtering cannot leave every caller of the option looking right and reading the wrong reply. The
 * salvage reads the session on purpose - it runs where the monitor saw no reply of its own - and no
 * row here bounds it; it can still surface an earlier drive's report as a cancelled drive's last
 * activity, which the commit body states.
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
		timestamp: Date.now(),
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
		sessionManager: { appendSessionInit: () => {}, getSessionFile: () => undefined },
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
			const retained = prompts === 0 ? options.retainedUntilFirstPrompt : undefined;
			const newest = runReplies[runReplies.length - 1];
			if (readerOptions?.runsOnly === true) return retained ?? newest;
			return retained ?? options.externalReply ?? newest;
		},
		get retainedTerminalFailure(): AssistantMessage | undefined {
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

	const drive = (session: AgentSession, signal?: AbortSignal) => {
		useRegisteredSession(session, tempDir.path());
		return runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: baseAgent,
			task: "do the work",
			index: 0,
			id: AGENT_ID,
			...(signal ? { signal } : {}),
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
});
