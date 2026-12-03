/**
 * A client prompt sent without `streamingBehavior` asks for a turn of its own. A run the agent started by itself (here
 * the run an extension message with `triggerTurn` starts) does not make it fail busy, whenever that run begins: the
 * prompt takes the next turn once the run ends. Another client prompt in flight still makes it fail busy, and an
 * abort that lands while it waits drops it with the run it was waiting for. The runs the agent starts after the
 * prompt's first wait are waited out within the busy retry's 30 s: a prompt they hold past that fails with its timeout,
 * unless a branch dropped it meanwhile, and a branch that replaces its transcript ends the wait at once. A direct
 * custom turn the agent sends itself (no attribution and no outside origin, as a goal continuation's) is one of its own
 * runs, and it does not wait: only a user's (a skill) or one sent from outside the session is a client prompt. An RPC
 * prompt's result reports its own run, not the run it waited out.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent, AgentBusyError } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Message, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { PromptIdleWaitTimeoutError } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

type CustomPrompt = Pick<CustomMessage, "customType" | "content" | "display" | "details" | "attribution">;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const IMAGE: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };

const NOTICE_TEXT = "Build finished.";
/** The extension's message: it starts the agent's own run. */
const NOTICE: CustomPrompt = {
	customType: "test-notice",
	content: NOTICE_TEXT,
	display: true,
	attribution: "agent",
};
/** The same message with a screenshot: its run start normalizes the image, as a prompt's does. */
const SCREENSHOT_NOTICE: CustomPrompt = { ...NOTICE, content: [{ type: "text", text: NOTICE_TEXT }, IMAGE] };
const PROMPT_TEXT = "Submit your result.";
const CONTINUATION_TEXT = "Continue with the next step.";
const CONTINUATION: CustomPrompt = { customType: "test-continuation", content: CONTINUATION_TEXT, display: false };
/** The same continuation from a client: a user's, so it waits for the agent's own runs. */
const CLIENT_CONTINUATION: CustomPrompt = { ...CONTINUATION, attribution: "user" };
const SKILL_TEXT = "Expanded skill: describe the screenshot.";
/** A user-invoked skill with a pasted image, as `/skill:` sends it. */
const SKILL: CustomPrompt = {
	customType: SKILL_PROMPT_MESSAGE_TYPE,
	content: [{ type: "text", text: SKILL_TEXT }, IMAGE],
	display: true,
	attribution: "user",
	details: { name: "describe", args: "" },
};
const COMPACTION_SETTINGS = {
	"compaction.methodOrder": ["soft"],
	"compaction.enabled": true,
	"compaction.autoContinue": true,
	"compaction.keepRecentTokens": 1,
};

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
/** Every session a row created, disposed after the row. */
const sessions: AgentSession[] = [];

beforeAll(() => {
	tempDir = TempDir.createSync("@pi-busy-after-agent-run-");
	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
});

afterEach(async () => {
	await Promise.all(sessions.splice(0).map(session => session.dispose()));
	vi.restoreAllMocks();
});

afterAll(async () => {
	authStorage.close();
	await tempDir.remove();
});

function sonnet(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	return model;
}

/** Text of each LLM message: text blocks joined by newlines, other content ignored. */
function messageTexts(messages: readonly Message[]): string[] {
	return messages.map(message =>
		typeof message.content === "string"
			? message.content
			: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
	);
}

function userMessage(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: Date.now() };
}

/**
 * A session whose model requests carry custom messages, as the app's do. `first` answers the first model call; later
 * calls answer "Done.". `requestsAtRunEnd` holds the number of model requests made by the end of each run.
 */
function createSession(
	first: MockHandler,
	options: { sessionManager?: SessionManager; settings?: Record<string, unknown>; skills?: Skill[] } = {},
) {
	const mock = createMockModel({ responses: [first], handler: { content: ["Done."] } });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: mock.stream,
		convertToLlm,
	});
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(tempDir.path()),
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...options.settings }),
		modelRegistry,
		...(options.skills && { skills: options.skills, skillsSettings: { enableSkillCommands: true } }),
	});
	sessions.push(session);
	const requestsAtRunEnd: number[] = [];
	agent.subscribe(event => {
		if (event.type === "agent_end") requestsAtRunEnd.push(mock.calls.length);
	});
	return { session, mock, requestsAtRunEnd };
}

/** A model call that resolves `started`, then answers only once `release()` is called. */
function heldTurn() {
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const respond = async (): Promise<MockResponse> => {
		started.resolve();
		await reply.promise;
		return { content: ["Noted."] };
	};
	return { started: started.promise, release: () => reply.resolve(), respond };
}

/** Two long turns for an idle compaction to summarize, its summarizer held until `release()`. */
function compactableHistory() {
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const usage = { ...createAssistantMessage("").usage, input: 60_000, totalTokens: 60_100 };
	for (const turn of ["first", "second"]) {
		sessionManager.appendMessage(userMessage(`${turn} user turn`));
		const answer: AssistantMessage = { ...createAssistantMessage(`${turn} assistant turn `.repeat(200)), usage };
		sessionManager.appendMessage(answer);
	}
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
		reached.resolve();
		await release.promise;
		return {
			summary: "compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		};
	});
	return { sessionManager, reached: reached.promise, release: () => release.resolve() };
}

/** Holds image normalization for image-bearing calls until `release()`. */
function holdImageNormalization() {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		if (images?.length) {
			reached.resolve();
			await gate.promise;
		}
		return images;
	});
	return { reached: reached.promise, release: () => gate.resolve() };
}

/** "accepted" once `call` resolves, else its rejection as text, so a busy refusal shows by name. */
function outcome(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "accepted",
		(error: unknown) => String(error),
	);
}

/** What `call` resolves to, or its rejection reason, so a row can read a refusal by its class. */
function settled(call: Promise<unknown>): Promise<unknown> {
	return call.then(
		value => value,
		(error: unknown) => error,
	);
}

/** An in-memory session holding two user turns, with the entry id of the second, which a branch replaces. */
function branchableHistory() {
	const sessionManager = SessionManager.inMemory(tempDir.path());
	sessionManager.appendMessage(userMessage("Retained"));
	const abandoned = sessionManager.appendMessage(userMessage("Abandoned"));
	return { sessionManager, abandoned };
}

let persistedSessions = 0;

/** {@link branchableHistory} in a session file, as `/btw` and a local plan file need. */
async function persistedHistory() {
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.join(`sessions-${++persistedSessions}`));
	sessionManager.appendMessage(userMessage("Retained"));
	const abandoned = sessionManager.appendMessage(userMessage("Abandoned"));
	await sessionManager.ensureOnDisk();
	return { sessionManager, abandoned };
}

/** Writes an approved plan at the `local://` url of `manager`'s session. */
async function writeLocalPlan(manager: SessionManager, url: string, text: string): Promise<void> {
	const file = resolveLocalUrlToPath(url, {
		getArtifactsDir: () => manager.getArtifactsDir(),
		getSessionId: () => manager.getSessionId(),
	});
	await Bun.write(file, `# Approved Plan\n\n${text}\n`);
}

/** An RPC prompt-result tracker fed every event of `session`, as RPC mode feeds it; its frames land in `frames`. */
function resultsObserver(session: AgentSession) {
	const frames: RpcPromptResultFrame[] = [];
	const reported = Promise.withResolvers<void>();
	const results = new RpcPromptResults(
		session,
		frame => {
			frames.push(frame);
			reported.resolve();
		},
		undefined,
		{ costCapRefusal: () => session.costCapRefusal },
	);
	session.subscribe(event => results.observe(event));
	return { frames, reported: reported.promise, results };
}

/** Sends `text` as RPC mode sends a client prompt: under a ticket `req`, with the same callbacks. */
function rpcPrompt(
	session: AgentSession,
	observer: { results: RpcPromptResults },
	text: string,
	images?: ImageContent[],
): Promise<void> {
	return watchAndReportPromptResult({
		ticket: observer.results.begin("req"),
		startPrompt: (onPromptAdmitted, onPromptClaimed) =>
			session.prompt(text, { images, onPromptAdmitted, onPromptClaimed, throwOnDrop: true }),
		results: observer.results,
		onError: () => {},
		extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
	});
}

/**
 * A session whose agent starts two runs of its own around a client call's wait for such runs. With
 * `holdBehindAgentRun()`, a row starts the call, with an image, first: the image holds the call past its first wait,
 * then run A starts, run B is registered on A's end ahead of the call's next wait, and it resolves once the call waits
 * for A. With `startBehindAgentRun(call)`, A and B come first and the call then waits for A at its first wait.
 * `endAgentRun()` ends A, so the call resumes with B holding the agent and its 30 s barely drawn on; `spend()` first
 * moves the clock those 30 s are read from (`Date.now`) past them. `endNextRun()` ends B; `finish()` ends both runs and
 * waits for them.
 */
function agentRunsAfterWait(options: { sessionManager?: SessionManager } = {}) {
	const first = heldTurn();
	const second = heldTurn();
	const { session, mock } = createSession(first.respond, options);
	mock.push(second.respond);
	let elapsed = 0;
	const now = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
	const normalization = holdImageNormalization();
	const runs: Promise<void>[] = [];
	/** Starts A, registers B on A's end, and watches for the call's next wait for A. */
	const startAgentRuns = async (): Promise<{ waiting: Promise<void> }> => {
		runs.push(session.agent.prompt("The agent's own run."));
		await withTimeout(first.started, 5_000, "The agent's own run did not reach the model");
		runs.push(session.agent.waitForIdle().then(() => session.agent.prompt("The agent's next run.")));
		const waiting = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
			waiting.resolve();
			return waitForIdle();
		});
		return { waiting: waiting.promise };
	};
	return {
		session,
		nextRunStarted: second.started,
		async holdBehindAgentRun(): Promise<void> {
			await withTimeout(normalization.reached, 5_000, "The call did not reach its image normalization");
			const { waiting } = await startAgentRuns();
			normalization.release();
			await withTimeout(waiting, 5_000, "The call did not wait for the agent's own run");
		},
		async startBehindAgentRun<T>(call: () => T): Promise<{ started: T }> {
			const { waiting } = await startAgentRuns();
			const started = call();
			await withTimeout(waiting, 5_000, "The call did not wait for the agent's own run");
			return { started };
		},
		endAgentRun(): void {
			first.release();
		},
		spend(): void {
			elapsed = 31_000;
			first.release();
		},
		endNextRun(): void {
			second.release();
		},
		async finish(): Promise<void> {
			first.release();
			second.release();
			await withTimeout(Promise.all(runs), 5_000, "The agent's runs did not end");
			await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		},
		requests: () => mock.calls.map(call => messageTexts(call.context.messages).join("\n")),
	};
}

/**
 * The agent's own run made one model request, with its notice and without `text`, and ended; the caller's turn made
 * the next request, with `text`.
 */
function expectTurnAfterAgentRun(mock: MockModel, requestsAtRunEnd: readonly number[], text: string): void {
	const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
	expect(requests[0]).toContain(NOTICE_TEXT);
	expect(requests[0]).not.toContain(text);
	expect(requestsAtRunEnd[0]).toBe(1);
	expect(requests[1]).toContain(text);
}

describe("client prompts without streamingBehavior during agent-started runs", () => {
	it("prompt() takes the next turn when an agent-started run begins in the tick after its wait returns", async () => {
		const history = compactableHistory();
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond, {
			sessionManager: history.sessionManager,
			settings: COMPACTION_SETTINGS,
		});
		const compaction = session.runIdleCompaction();
		await history.reached;
		// Both wait for the compaction to end: the message to start the agent's run, the prompt to dispatch. The
		// prompt's wait for agent-started runs then finds nothing streaming, and the run begins after that wait
		// returns and before the prompt's busy check that follows it.
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		const next = outcome(session.prompt(PROMPT_TEXT));
		history.release();
		await turn.started;
		await setImmediate();
		turn.release();
		expect(await next).toBe("accepted");
		await compaction;
		await session.waitForIdle();
		expectTurnAfterAgentRun(mock, requestsAtRunEnd, PROMPT_TEXT);
	});

	it("an RPC prompt reports its own run's outcome, not that of the agent-started run it waited out", async () => {
		const history = compactableHistory();
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond, {
			sessionManager: history.sessionManager,
			settings: COMPACTION_SETTINGS,
		});
		// The agent's run answers; the prompt's own run then fails at the provider.
		mock.push({ stopReason: "error", errorMessage: "The provider failed the prompt's own run." });
		const observer = resultsObserver(session);
		const compaction = session.runIdleCompaction();
		await withTimeout(history.reached, 5_000, "The compaction did not start");
		// As in the first row, the agent's run begins after the prompt's first wait returns, so the prompt waits it out.
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		const acknowledged = rpcPrompt(session, observer, PROMPT_TEXT);
		history.release();
		await withTimeout(turn.started, 5_000, "The agent's run did not reach the model");
		await setImmediate();
		turn.release();
		await withTimeout(acknowledged, 5_000, "The prompt was not acknowledged");
		await withTimeout(observer.reported, 5_000, "The prompt reported no result");
		await withTimeout(compaction, 5_000, "The compaction did not end");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
		expect(requests[0]).toContain(NOTICE_TEXT);
		expect(requests[1]).toContain(PROMPT_TEXT);
		expect(observer.frames).toEqual([expect.objectContaining({ id: "req", agentInvoked: true, status: "error" })]);
	}, 20_000);

	it("prompt() takes the next turn when an agent-started run begins after its image normalization", async () => {
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond);
		const normalization = holdImageNormalization();
		const next = outcome(session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
		await normalization.reached;
		// The message's image parks its run start behind the same hold as the prompt's image, and one release resumes
		// both. The prompt goes on through its image description to its second wait for agent-started runs, which
		// finds nothing streaming; the run the message starts begins after that wait returns and before the prompt's
		// second busy check.
		void session.sendCustomMessage(SCREENSHOT_NOTICE, { triggerTurn: true });
		normalization.release();
		await turn.started;
		turn.release();
		expect(await next).toBe("accepted");
		await session.waitForIdle();
		expectTurnAfterAgentRun(mock, requestsAtRunEnd, PROMPT_TEXT);
	});

	it("prompt() fails with the busy retry's timeout when runs the agent starts after its wait hold the agent past 30 s", async () => {
		const runs = agentRunsAfterWait();
		const prompted = settled(runs.session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
		await runs.holdBehindAgentRun();
		runs.spend();
		try {
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBeInstanceOf(
				PromptIdleWaitTimeoutError,
			);
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
		} finally {
			await runs.finish();
		}
		expect(runs.requests().some(request => request.includes(PROMPT_TEXT))).toBe(false);
	}, 20_000);

	it("prompt() waits out a direct run started in the tick after its wait, and takes the next turn", async () => {
		const runs = agentRunsAfterWait();
		const prompted = outcome(runs.session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
		await runs.holdBehindAgentRun();
		// Run B takes the agent in the tick after run A ends, before the prompt looks again, with its 30 s left.
		runs.endAgentRun();
		try {
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
			// Let the prompt come back to its wait while B holds the agent, then end B well within the 30 s.
			await setImmediate();
			runs.endNextRun();
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe("accepted");
		} finally {
			await runs.finish();
		}
		const requests = runs.requests();
		expect(requests).toHaveLength(3);
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requests[1]).not.toContain(PROMPT_TEXT);
		expect(requests[2]).toContain(PROMPT_TEXT);
	}, 20_000);

	it("prompt() fails busy at once when the agent reports streaming with no run pending", async () => {
		// The model answers at once, so a prompt that wrongly claims the agent settles instead of holding the row.
		const { session, mock } = createSession({ content: ["Noted."] });
		// A streaming flag that no run holds: a wait for idle resolves at once, so the prompt gives up instead of
		// waiting again and again, and its busy check answers.
		session.agent.state.isStreaming = true;
		// A loop that kept waiting would spin on resolved promises, which starves every timer, the deadline below
		// included: the spy ends such a spin itself after `spinBound` waits, so the row fails in bounded time.
		const spinBound = 50;
		let waits = 0;
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		vi.spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			waits++;
			if (waits >= spinBound) session.agent.state.isStreaming = false;
			return waitForIdle();
		});
		try {
			const error = await withTimeout(
				rejectionOf(session.prompt(PROMPT_TEXT)),
				5_000,
				"The prompt kept waiting on a run that does not exist",
			);
			expect(error).toBeInstanceOf(AgentBusyError);
		} finally {
			session.agent.state.isStreaming = false;
		}
		expect(mock.calls).toHaveLength(0);
		expect(waits).toBeLessThanOrEqual(2);
	}, 20_000);

	it("prompt() is dropped and handed back, not timed out, when a branch replaced its transcript while the agent's runs spent its 30 s", async () => {
		const history = branchableHistory();
		const runs = agentRunsAfterWait({ sessionManager: history.sessionManager });
		const dropped: DroppedPrompt[] = [];
		runs.session.setPromptDropped(prompt => dropped.push(prompt));
		let dropCalls = 0;
		const prompted = settled(
			runs.session.prompt(PROMPT_TEXT, {
				images: [IMAGE],
				onPromptDropped: () => {
					dropCalls++;
				},
			}),
		);
		await runs.holdBehindAgentRun();
		// While the prompt waits for run A, a branch completes: the transcript the prompt was sent to is gone.
		const branched = await withTimeout(runs.session.branch(history.abandoned), 5_000, "The branch did not complete");
		expect(branched.cancelled).toBe(false);
		runs.spend();
		try {
			// Over RPC, `onPromptDropped` is what reports the prompt `aborted` rather than failed busy.
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
		} finally {
			await runs.finish();
		}
		expect(dropCalls).toBe(1);
		expect(dropped.map(prompt => prompt.text)).toEqual([PROMPT_TEXT]);
		expect(runs.requests().some(request => request.includes(PROMPT_TEXT))).toBe(false);
	}, 20_000);

	it("promptCustomMessage() is dropped with false, not timed out, when a branch replaced its transcript while the agent's runs spent its 30 s", async () => {
		const history = branchableHistory();
		const runs = agentRunsAfterWait({ sessionManager: history.sessionManager });
		let dropCalls = 0;
		// The skill's image holds the call past its first wait, as the plain prompt's does above.
		const prompted = settled(
			runs.session.promptCustomMessage(SKILL, {
				onPromptDropped: () => {
					dropCalls++;
				},
			}),
		);
		await runs.holdBehindAgentRun();
		const branched = await withTimeout(runs.session.branch(history.abandoned), 5_000, "The branch did not complete");
		expect(branched.cancelled).toBe(false);
		runs.spend();
		try {
			expect(await withTimeout(prompted, 5_000, "The custom prompt did not settle")).toBe(false);
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
		} finally {
			await runs.finish();
		}
		expect(dropCalls).toBe(1);
		expect(runs.requests().some(request => request.includes(SKILL_TEXT))).toBe(false);
	}, 20_000);

	it.each(["first wait", "wait after its image"] as const)(
		"an RPC prompt parked at its %s is handed back and reported aborted once a branch replaces its transcript",
		async position => {
			const history = branchableHistory();
			const runs = agentRunsAfterWait({ sessionManager: history.sessionManager });
			const dropped: DroppedPrompt[] = [];
			runs.session.setPromptDropped(prompt => dropped.push(prompt));
			const observer = resultsObserver(runs.session);
			let acknowledged: Promise<void>;
			if (position === "first wait") {
				const start = () => rpcPrompt(runs.session, observer, PROMPT_TEXT);
				acknowledged = (await runs.startBehindAgentRun(start)).started;
			} else {
				acknowledged = rpcPrompt(runs.session, observer, PROMPT_TEXT, [IMAGE]);
				await runs.holdBehindAgentRun();
			}
			try {
				const branch = runs.session.branch(history.abandoned);
				const branched = await withTimeout(branch, 5_000, "The branch did not complete");
				expect(branched.cancelled).toBe(false);
				// The agent's run is still held: the answers come from the branch, not from that run's end.
				const held = "while the agent's run was held";
				await withTimeout(acknowledged, 5_000, `The prompt was not acknowledged ${held}`);
				await withTimeout(observer.reported, 5_000, `The prompt reported no result ${held}`);
				expect(observer.frames).toEqual([
					// The drop before dispatch is reported for the prompt's own id, through `PromptDroppedError`.
					expect.objectContaining({ id: "req", agentInvoked: true, status: "aborted" }),
				]);
				expect(dropped.map(prompt => prompt.text)).toEqual([PROMPT_TEXT]);
			} finally {
				await runs.finish();
			}
			expect(runs.requests().some(request => request.includes(PROMPT_TEXT))).toBe(false);
		},
		20_000,
	);

	it("promptCustomMessage() parked behind the agent's run answers false once a branch replaces it", async () => {
		const history = branchableHistory();
		const runs = agentRunsAfterWait({ sessionManager: history.sessionManager });
		let dropCalls = 0;
		const prompted = settled(
			runs.session.promptCustomMessage(SKILL, {
				onPromptDropped: () => {
					dropCalls++;
				},
			}),
		);
		await runs.holdBehindAgentRun();
		try {
			const branch = runs.session.branch(history.abandoned);
			expect((await withTimeout(branch, 5_000, "The branch did not complete")).cancelled).toBe(false);
			const held = "The custom prompt did not settle while the agent's run was held";
			expect(await withTimeout(prompted, 5_000, held)).toBe(false);
			expect(dropCalls).toBe(1);
		} finally {
			await runs.finish();
		}
		expect(runs.requests().some(request => request.includes(SKILL_TEXT))).toBe(false);
	}, 20_000);

	it("a /btw branch refused at its leaf check moves nothing, and a parked prompt still runs", async () => {
		const history = await persistedHistory();
		const runs = agentRunsAfterWait({ sessionManager: history.sessionManager });
		const dropped: DroppedPrompt[] = [];
		runs.session.setPromptDropped(prompt => dropped.push(prompt));
		let dropCalls = 0;
		const prompted = outcome(
			runs.session.prompt(PROMPT_TEXT, {
				images: [IMAGE],
				onPromptDropped: () => {
					dropCalls++;
				},
			}),
		);
		await runs.holdBehindAgentRun();
		try {
			const refused = await withTimeout(
				rejectionOf(
					runs.session.branchFromBtw(
						"A side question",
						createAssistantMessage("A side answer"),
						"no-such-leaf",
						history.sessionManager.getSessionId(),
					),
				),
				5_000,
				"The /btw branch was not refused",
			);
			expect(String(refused)).toContain("session changed since /btw started");
			runs.endAgentRun();
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
			await setImmediate();
			runs.endNextRun();
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe("accepted");
		} finally {
			await runs.finish();
		}
		expect(dropCalls).toBe(0);
		expect(dropped).toEqual([]);
		expect(runs.requests().at(-1)).toContain(PROMPT_TEXT);
	}, 20_000);

	it("a prompt dropped while it waits for the agent's run leaves the plan reference that run sent", async () => {
		const turn = heldTurn();
		const history = await persistedHistory();
		const { session, mock } = createSession(turn.respond, { sessionManager: history.sessionManager });
		const planUrl = "local://approved-plan.md";
		const planText = "Approved plan body the agent's own run sends";
		await writeLocalPlan(history.sessionManager, planUrl, planText);
		session.setPlanReferencePath(planUrl);
		// The prompt reads the plan in its setup; that read is held until the agent's own run has sent the plan.
		const readHeld = Promise.withResolvers<void>();
		const readRelease = Promise.withResolvers<void>();
		const load = planHandoff.loadOverallPlanReference;
		vi.spyOn(planHandoff, "loadOverallPlanReference").mockImplementationOnce(async (...args) => {
			readHeld.resolve();
			await readRelease.promise;
			return load(...args);
		});
		const prompted = settled(session.prompt(PROMPT_TEXT));
		try {
			await withTimeout(readHeld.promise, 5_000, "The prompt did not read the plan in its setup");
			const agentRun = session.agent.prompt("The agent's own run.").catch(() => {});
			await withTimeout(turn.started, 5_000, "The agent's own run did not reach the model");
			const waiting = Promise.withResolvers<void>();
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
				waiting.resolve();
				return waitForIdle();
			});
			readRelease.resolve();
			await withTimeout(waiting.promise, 5_000, "The prompt did not wait for the agent's run at its claim");
			// The abort stops that run, and drops the prompt that waited for it.
			const aborted = session.abort();
			await setImmediate();
			turn.release();
			await withTimeout(aborted, 5_000, "The abort did not finish");
			await withTimeout(prompted, 5_000, "The dropped prompt did not settle");
			await withTimeout(agentRun, 5_000, "The agent's own run did not end");
		} finally {
			readRelease.resolve();
			turn.release();
		}
		const planCopies = (texts: readonly string[]) => texts.filter(text => text.includes(planText)).length;
		expect(planCopies(messageTexts(mock.calls[0]!.context.messages))).toBe(1);
		const carried = session.messages.filter(message => JSON.stringify(message).includes(planText)).length;
		await withTimeout(session.prompt("The next prompt."), 5_000, "The next prompt did not finish");
		// The next turn finds the plan the agent's run sent and sends no second copy of it.
		expect(planCopies(messageTexts(mock.calls.at(-1)!.context.messages))).toBe(carried);
	}, 20_000);

	it("promptCustomMessage() takes the next turn while an agent-started run streams", async () => {
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond);
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await turn.started;
		expect(session.isStreaming).toBe(true);
		const next = outcome(session.promptCustomMessage(CLIENT_CONTINUATION));
		// Let the call reach its busy check while the agent's run still streams.
		await setImmediate();
		turn.release();
		expect(await next).toBe("accepted");
		await session.waitForIdle();
		expectTurnAfterAgentRun(mock, requestsAtRunEnd, CONTINUATION_TEXT);
	});

	it("promptCustomMessage() the agent sends itself fails busy while an agent-started run streams", async () => {
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond);
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await withTimeout(turn.started, 5_000, "The agent's run did not reach the model");
		// No attribution and no outside origin, as a goal continuation sends it: not a client prompt, so no wait.
		const next = outcome(session.promptCustomMessage(CONTINUATION));
		try {
			expect(await withTimeout(next, 5_000, "The agent's custom prompt waited for the run")).toStartWith(
				"AgentBusyError",
			);
		} finally {
			turn.release();
		}
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		expect(mock.calls).toHaveLength(1);
	}, 20_000);

	it("prompt() takes the next turn while a direct custom turn the agent sent itself streams", async () => {
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond);
		// No attribution, as a goal continuation sends it: the agent's own turn, not another client prompt.
		const continuation = session.promptCustomMessage(CONTINUATION);
		await withTimeout(turn.started, 5_000, "The agent's custom turn did not reach the model");
		const next = outcome(session.prompt(PROMPT_TEXT));
		// Let the prompt reach its busy check while the agent's custom turn still streams.
		await setImmediate();
		turn.release();
		expect(await withTimeout(next, 5_000, "The prompt did not settle")).toBe("accepted");
		expect(await withTimeout(continuation, 5_000, "The agent's custom turn did not settle")).toBe(true);
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
		expect(requests[0]).toContain(CONTINUATION_TEXT);
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requestsAtRunEnd[0]).toBe(1);
		expect(requests[1]).toContain(PROMPT_TEXT);
	}, 20_000);

	it("promptCustomMessage() takes the next turn when an agent-started run begins as a compaction ends", async () => {
		const history = compactableHistory();
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond, {
			sessionManager: history.sessionManager,
			settings: COMPACTION_SETTINGS,
		});
		const normalization = holdImageNormalization();
		const compaction = session.runIdleCompaction();
		await history.reached;
		// Both wait for the compaction to end, as for prompt() above: the run the message starts begins one tick
		// after the call resumes, so it does not stream yet when the call is first checked. The skill's image is held
		// until that run streams: a call that went on to prepare the skill before the run began is still preparing
		// then, rather than having taken the turn ahead of the run.
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		const next = outcome(session.promptCustomMessage(SKILL));
		history.release();
		await turn.started;
		normalization.release();
		// Let the call reach its busy check while the agent's run still streams.
		await setImmediate();
		turn.release();
		expect(await next).toBe("accepted");
		await compaction;
		await session.waitForIdle();
		expectTurnAfterAgentRun(mock, requestsAtRunEnd, SKILL_TEXT);
	});

	it("promptCustomMessage() is dropped when an abort lands while it waits out an agent-started run", async () => {
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond);
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await turn.started;
		const next = outcome(session.promptCustomMessage(CLIENT_CONTINUATION));
		// Let the call park on the agent's run, then stop that run under it. The abort takes the waiting
		// prompt with the turn it waited for: it starts no turn of its own once that run is gone.
		await setImmediate();
		const aborted = session.abort();
		await setImmediate();
		turn.release();
		await aborted;
		expect(await next).toBe("accepted");
		await session.waitForIdle();
		const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
		expect(requests[0]).toContain(NOTICE_TEXT);
		expect(requests.some(request => request.includes(CONTINUATION_TEXT))).toBe(false);
	});

	it("prompt() and promptCustomMessage() fail busy while another client prompt is in flight", async () => {
		const first = heldTurn();
		const { session, mock } = createSession(first.respond);
		const running = session.prompt("Start the build.");
		await first.started;
		const prompted = rejectionOf(session.prompt(PROMPT_TEXT));
		// Each call reaches its busy check while the first prompt's model call is held. The prompt has given up its
		// claim on the session before the custom prompt, which claims none, is sent.
		await setImmediate();
		const customPrompted = rejectionOf(session.promptCustomMessage(CLIENT_CONTINUATION));
		await setImmediate();
		first.release();
		const [promptError, customError] = await Promise.all([prompted, customPrompted]);
		expect(promptError).toBeInstanceOf(AgentBusyError);
		expect(customError).toBeInstanceOf(AgentBusyError);
		expect(await running).toBe(true);
		await session.waitForIdle();
		const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("Start the build.");
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requests[0]).not.toContain(CONTINUATION_TEXT);
	});

	it.each(["plain prompt", "direct custom prompt"] as const)(
		"%s stays busy while a direct custom client prompt owns the session",
		async kind => {
			const first = heldTurn();
			const { session, mock } = createSession(first.respond);
			const running = session.promptCustomMessage(SKILL);
			await first.started;

			const next =
				kind === "plain prompt"
					? session.prompt(PROMPT_TEXT)
					: session.promptCustomMessage({ ...CONTINUATION, attribution: "user" });
			const result = next.then(
				() => undefined,
				(error: unknown) => error,
			);
			// Let the contender reach dispatch while the skill turn still holds the model response.
			await setImmediate();
			first.release();

			const error = await result;
			expect(await running).toBe(true);
			await session.waitForIdle();
			expect(error).toBeInstanceOf(AgentBusyError);
			const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain(SKILL_TEXT);
			expect(requests[0]).not.toContain(PROMPT_TEXT);
			expect(requests[0]).not.toContain(CONTINUATION_TEXT);
		},
	);

	it.each(["plain prompt", "custom prompt"] as const)(
		"%s stays busy while a custom turn sent from outside the session with no attribution owns it",
		async kind => {
			const first = heldTurn();
			const { session, mock } = createSession(first.respond);
			// A client sent it on a person's behalf: a client prompt, though it records no user attribution.
			const outsideText = "Continue with the report the user asked for.";
			const running = session.promptCustomMessage(
				{ customType: "test-outside", content: outsideText, display: true },
				{ origin: "outside" },
			);
			await withTimeout(first.started, 5_000, "The outside custom turn did not reach the model");
			const result = settled(
				kind === "plain prompt" ? session.prompt(PROMPT_TEXT) : session.promptCustomMessage(CLIENT_CONTINUATION),
			);
			// Let the contender reach dispatch while the outside turn still holds the model response.
			await setImmediate();
			first.release();

			expect(await withTimeout(result, 5_000, "The contender did not settle")).toBeInstanceOf(AgentBusyError);
			expect(await withTimeout(running, 5_000, "The outside custom turn did not settle")).toBe(true);
			await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
			const requests = mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain(outsideText);
			expect(requests[0]).not.toContain(PROMPT_TEXT);
			expect(requests[0]).not.toContain(CONTINUATION_TEXT);
		},
		20_000,
	);

	it("an idle skill requesting aside delivery owns the session against later client prompts", async () => {
		const filePath = tempDir.join("aside-owner.md");
		await Bun.write(filePath, `---\nname: aside-owner\n---\n${SKILL_TEXT}\n`);
		const skill: Skill = {
			name: "aside-owner",
			description: "",
			filePath,
			baseDir: tempDir.path(),
			source: "test",
		};
		const results: { kind: string; error: unknown; requests: number }[] = [];
		for (const kind of ["plain", "custom"] as const) {
			// A waiting plain contender must not make the custom contender look busy for the wrong reason.
			const first = heldTurn();
			const { session, mock } = createSession(first.respond, { skills: [skill] });
			const running = sendSessionUserInput(session, "/skill:aside-owner", { deliverAs: "aside" });
			let result: Promise<unknown>;
			try {
				const started = await Promise.race([first.started.then(() => true), running.then(() => false)]);
				expect(started).toBe(true);
				expect(session.agent.state.isStreaming).toBe(true);
				const next =
					kind === "plain"
						? session.prompt(PROMPT_TEXT)
						: session.promptCustomMessage({ ...CONTINUATION, attribution: "user" });
				result = next.then(
					() => undefined,
					(error: unknown) => error,
				);
				await setImmediate();
			} finally {
				first.release();
			}
			const error = await result;
			expect(await running).toEqual({ handled: "skill" });
			await session.waitForIdle();
			expect(messageTexts(mock.calls[0]?.context.messages ?? []).join("\n")).toContain(SKILL_TEXT);
			results.push({ kind, error, requests: mock.calls.length });
		}
		expect(results).toEqual([
			{ kind: "plain", error: expect.any(AgentBusyError), requests: 1 },
			{ kind: "custom", error: expect.any(AgentBusyError), requests: 1 },
		]);
	});
});
