/**
 * A client prompt sent without `streamingBehavior` asks for a turn of its own. A run the agent started by itself does
 * not make it fail busy, whenever that run begins, the tick after the prompt's wait for such runs returns included:
 * the prompt takes the next turn once the run ends. Another client prompt in flight still makes it fail busy, and an
 * abort that lands while it waits drops it. The runs the agent starts after the prompt's first wait are waited out
 * within the busy retry's 30 s: a prompt they hold past that fails with the busy retry's timeout, unless an abort
 * dropped it meanwhile. A direct custom turn the agent sends itself (no attribution, as a goal continuation's) is one
 * of its own runs, and keeps the busy answer itself; only a user's (a skill) is another client prompt.
 *
 * What the wait must not change: an RPC prompt's result reports its own run, not the run it waited out; a branch that
 * replaces the transcript hands a waiting prompt back at once, not when the run the branch left live ends; and a prompt
 * dropped at its claim leaves the plan reference marked sent when it did not stage it, or another turn delivered it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent, AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { RpcGoalController, type RpcGoalSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { dispatchRpcSkillPrompt, tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as fileMentions from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { writeLocalUrl } from "./helpers/agent-session-8";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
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
const AGENT_RUN_TEXT = "The agent's own run.";
const NEXT_AGENT_RUN_TEXT = "The agent's next run.";
const PROMPT_TEXT = "Submit your result.";
const CONTINUATION_TEXT = "Continue with the next step.";
const CONTINUATION: CustomPrompt = { customType: "test-continuation", content: CONTINUATION_TEXT, display: false };
const SKILL_TEXT = "Expanded skill: describe the screenshot.";
/** A user-invoked skill with a pasted image, as `/skill:` sends it. */
const SKILL: CustomPrompt = {
	customType: SKILL_PROMPT_MESSAGE_TYPE,
	content: [{ type: "text", text: SKILL_TEXT }, IMAGE],
	display: true,
	attribution: "user",
	details: { name: "describe", args: "" },
};
/** What the busy retry at the claim ends a prompt with once it has waited its 30 s for another run. */
const BUSY_RETRY_TIMEOUT = "Timed out waiting for prior agent run to finish before prompting.";
/** The provider's failure of a prompt's own request, in rows where the run it waited out succeeded. */
const PROVIDER_ERROR = "The provider failed the prompt's own request.";
/** An approved plan: a turn's claim carries its plan reference until one has been sent. */
const PLAN_URL = "local://approved-plan.md";
/** A prompt whose @-mention read holds its turn's setup after it staged its plan reference. */
const MENTION_PROMPT_TEXT = "Review @notes.md, then submit your result.";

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

/** The text of each model request so far, its messages joined by newlines. */
function requestTexts(mock: MockModel): string[] {
	return mock.calls.map(call => messageTexts(call.context.messages).join("\n"));
}

/**
 * A session whose model requests carry custom messages, as the app's do. `first` answers the first model call; later
 * calls answer "Done.". `requestsAtRunEnd` holds the number of model requests made by the end of each run.
 */
function createSession(first: MockHandler, options: { skills?: Skill[]; sessionManager?: SessionManager } = {}) {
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
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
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

/**
 * "waiting" once `waited` resolves, or what `call` settles to if it settles first: a call that fails busy instead of
 * waiting shows its AgentBusyError.
 */
function waitsOrSettles(waited: Promise<void>, call: Promise<string>): Promise<string> {
	return Promise.race([waited.then(() => "waiting"), call]);
}

/**
 * A session where the agent runs by itself twice around a client call's wait for such runs. Run A holds the agent
 * while the call waits for it; run B, started directly on the agent as A ends, holds it next. `startRun()` starts A.
 * `nextWait()`, called before the call reaches its wait, resolves once the call waits for A. `startNextRunOnEnd()`
 * registers B's start on A's end: registered behind the call's wait, B begins in the tick after that wait returns,
 * before the call resumes; registered ahead of it, B streams when the wait resumes. `endRuns()` ends A, and B once it
 * reaches the model. `release()` ends both runs for a row that stopped early.
 */
function agentRunsAroundWait() {
	const first = heldTurn();
	const second = heldTurn();
	const { session, mock, requestsAtRunEnd } = createSession(first.respond);
	mock.push(second.respond);
	const waitForIdle = session.agent.waitForIdle.bind(session.agent);
	const runs: Promise<void>[] = [];
	return {
		session,
		async startRun(): Promise<void> {
			runs.push(session.agent.prompt(AGENT_RUN_TEXT));
			await withTimeout(first.started, 5_000, "The agent's own run did not reach the model");
		},
		nextWait(): Promise<void> {
			const waiting = Promise.withResolvers<void>();
			vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
				waiting.resolve();
				return waitForIdle();
			});
			return waiting.promise;
		},
		startNextRunOnEnd(): void {
			runs.push(waitForIdle().then(() => session.agent.prompt(NEXT_AGENT_RUN_TEXT)));
		},
		async endRuns(): Promise<void> {
			first.release();
			await withTimeout(second.started, 5_000, "The agent's next run did not reach the model");
			second.release();
			await withTimeout(Promise.all(runs), 5_000, "The agent's runs did not end");
		},
		release(): void {
			first.release();
			second.release();
		},
		/** The agent's two runs made the first two model requests and ended; the call's turn made the next, with `text`. */
		expectTurnAfterBothRuns(text: string): void {
			const requests = requestTexts(mock);
			expect(requests[0]).toContain(AGENT_RUN_TEXT);
			expect(requests[1]).toContain(NEXT_AGENT_RUN_TEXT);
			expect(requests.slice(0, 2).some(request => request.includes(text))).toBe(false);
			expect(requestsAtRunEnd.slice(0, 2)).toEqual([1, 2]);
			expect(requests[2]).toContain(text);
		},
	};
}

/**
 * A session whose agent starts two runs of its own after a client call's first wait for such runs, and holds itself
 * past the 30 s that the call's later waits draw on. A row starts the call, with an image, once this returns: the
 * image holds the call past its first wait. `holdBehindAgentRun()` then starts run A, registers run B on A's end ahead
 * of the call's next wait, and resolves once the call waits for A. `spend()` moves the clock the 30 s are read from
 * (`Date.now`) past them and ends A, so the call resumes with B holding the agent and its 30 s spent. `finish()` ends
 * both runs and waits for them.
 */
function agentRunsPastIdleBudget() {
	const first = heldTurn();
	const second = heldTurn();
	const { session, mock } = createSession(first.respond);
	mock.push(second.respond);
	let elapsed = 0;
	const now = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
	const normalization = holdImageNormalization();
	const runs: Promise<void>[] = [];
	return {
		session,
		nextRunStarted: second.started,
		async holdBehindAgentRun(): Promise<void> {
			await withTimeout(normalization.reached, 5_000, "The call did not reach its image normalization");
			runs.push(session.agent.prompt(AGENT_RUN_TEXT));
			await withTimeout(first.started, 5_000, "The agent's own run did not reach the model");
			runs.push(session.agent.waitForIdle().then(() => session.agent.prompt(NEXT_AGENT_RUN_TEXT)));
			const waiting = Promise.withResolvers<void>();
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
				waiting.resolve();
				return waitForIdle();
			});
			normalization.release();
			await withTimeout(waiting.promise, 5_000, "The call did not wait for the agent's own run");
		},
		spend(): void {
			elapsed = 31_000;
			first.release();
		},
		async finish(): Promise<void> {
			normalization.release();
			first.release();
			second.release();
			await withTimeout(Promise.all(runs), 5_000, "The agent's runs did not end");
			await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		},
		requests: () => requestTexts(mock),
	};
}

/**
 * The agent's own run made one model request, with its notice and without `text`, and ended; the caller's turn made
 * the next request, with `text`.
 */
function expectTurnAfterAgentRun(mock: MockModel, requestsAtRunEnd: readonly number[], text: string): void {
	const requests = requestTexts(mock);
	expect(requests[0]).toContain(NOTICE_TEXT);
	expect(requests[0]).not.toContain(text);
	expect(requestsAtRunEnd[0]).toBe(1);
	expect(requests[1]).toContain(text);
}

/** RPC prompt results for `session`, fed its events as RPC mode feeds them; `frame` is the first `prompt_result`. */
function rpcPromptResults(session: AgentSession) {
	const frame = Promise.withResolvers<RpcPromptResultFrame>();
	const results = new RpcPromptResults(session, reported => frame.resolve(reported));
	session.subscribe(event => results.observe(event));
	return { results, frame: frame.promise };
}

/**
 * A session with a history of two user turns to branch from (`retained`, then `abandoned`), whose agent runs by
 * itself, held at its model call, while a client call waits that run out. `startRun()` starts the run. `nextWait()`,
 * called before the call reaches its wait, resolves once the call waits for the run. `release()` lets the run answer;
 * `end()` lets it answer and waits for it and for the session.
 */
function agentRunToBranchPast() {
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const retained = sessionManager.appendMessage({ role: "user", content: "Retained", timestamp: Date.now() });
	const abandoned = sessionManager.appendMessage({ role: "user", content: "Abandoned", timestamp: Date.now() });
	const turn = heldTurn();
	const { session, mock } = createSession(turn.respond, { sessionManager });
	const waitForIdle = session.agent.waitForIdle.bind(session.agent);
	const runs: Promise<void>[] = [];
	return {
		session,
		mock,
		retained,
		abandoned,
		async startRun(): Promise<void> {
			runs.push(session.agent.prompt(AGENT_RUN_TEXT));
			await withTimeout(turn.started, 5_000, "The agent's own run did not reach the model");
		},
		nextWait(): Promise<void> {
			const waiting = Promise.withResolvers<void>();
			vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
				waiting.resolve();
				return waitForIdle();
			});
			return waiting.promise;
		},
		release: () => turn.release(),
		async end(): Promise<void> {
			turn.release();
			await withTimeout(Promise.all(runs), 5_000, "The agent's run did not end");
			await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		},
	};
}

/** Approves the plan at {@link PLAN_URL}, so the next turn that finds it unsent carries its reference. */
function approvePlan(session: AgentSession): void {
	writeLocalUrl(session.sessionManager, PLAN_URL, "# Approved Plan\n\nPLAN-MARKER\n");
	session.setPlanReferencePath(PLAN_URL);
}

/** How many plan references each model request so far carries, the copies already in its history included. */
function planCounts(mock: MockModel): number[] {
	return mock.calls.map(
		call =>
			messageTexts(call.context.messages).filter(
				text => text.includes("## Existing Plan") && text.includes(PLAN_URL),
			).length,
	);
}

/** An active goal, as the goal runtime reports it to the RPC goal controller. */
const ACTIVE_GOAL: GoalModeState = {
	enabled: true,
	mode: "active",
	goal: {
		id: "g1",
		objective: "Finish the task.",
		status: "active",
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
	},
};

describe("client prompts without streamingBehavior during agent-started runs", () => {
	it("prompt() takes the next turn when the agent starts a run in the tick after its wait returns, before its first busy check", async () => {
		const runs = agentRunsAroundWait();
		try {
			await runs.startRun();
			const waited = runs.nextWait();
			const next = outcome(runs.session.prompt(PROMPT_TEXT));
			// The prompt's first wait for the agent's runs parks on run A; run B begins in the tick after that wait
			// returns, before the prompt's first busy check.
			expect(await waitsOrSettles(waited, next)).toBe("waiting");
			runs.startNextRunOnEnd();
			await runs.endRuns();
			expect(await withTimeout(next, 5_000, "The prompt did not settle")).toBe("accepted");
		} finally {
			runs.release();
		}
		await withTimeout(runs.session.waitForIdle(), 5_000, "The session did not go idle");
		runs.expectTurnAfterBothRuns(PROMPT_TEXT);
	});

	it("prompt() takes the next turn when the agent starts a run in the tick after its wait returns, before its second busy check", async () => {
		const runs = agentRunsAroundWait();
		const normalization = holdImageNormalization();
		try {
			const next = outcome(runs.session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
			await withTimeout(normalization.reached, 5_000, "The prompt did not reach its image normalization");
			// Held at its image, the prompt is past its first wait when run A starts. Its second wait parks on A; run B
			// begins in the tick after that wait returns, before the prompt's second busy check.
			await runs.startRun();
			const waited = runs.nextWait();
			normalization.release();
			expect(await waitsOrSettles(waited, next)).toBe("waiting");
			runs.startNextRunOnEnd();
			await runs.endRuns();
			expect(await withTimeout(next, 5_000, "The prompt did not settle")).toBe("accepted");
		} finally {
			normalization.release();
			runs.release();
		}
		await withTimeout(runs.session.waitForIdle(), 5_000, "The session did not go idle");
		runs.expectTurnAfterBothRuns(PROMPT_TEXT);
	});

	it("a user's promptCustomMessage() takes the next turn while an agent-started run streams", async () => {
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond);
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await turn.started;
		expect(session.isStreaming).toBe(true);
		const next = outcome(session.promptCustomMessage({ ...CONTINUATION, attribution: "user" }));
		// Let the call reach its busy check while the agent's run still streams.
		await setImmediate();
		turn.release();
		expect(await next).toBe("accepted");
		await session.waitForIdle();
		expectTurnAfterAgentRun(mock, requestsAtRunEnd, CONTINUATION_TEXT);
	});

	it("promptCustomMessage() takes the next turn when the agent starts a run in the tick after its wait returns", async () => {
		const runs = agentRunsAroundWait();
		try {
			await runs.startRun();
			const waited = runs.nextWait();
			const next = outcome(runs.session.promptCustomMessage(SKILL));
			// The skill's wait for the agent's runs parks on run A; run B begins in the tick after that wait returns,
			// before the skill's busy check.
			expect(await waitsOrSettles(waited, next)).toBe("waiting");
			runs.startNextRunOnEnd();
			await runs.endRuns();
			expect(await withTimeout(next, 5_000, "The custom prompt did not settle")).toBe("accepted");
		} finally {
			runs.release();
		}
		await withTimeout(runs.session.waitForIdle(), 5_000, "The session did not go idle");
		runs.expectTurnAfterBothRuns(SKILL_TEXT);
	});

	it("prompt() waits out a run the agent starts directly as the run it waits for ends, with its 30 s not spent", async () => {
		const runs = agentRunsAroundWait();
		const normalization = holdImageNormalization();
		try {
			const next = outcome(runs.session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
			await withTimeout(normalization.reached, 5_000, "The prompt did not reach its image normalization");
			// Held at its image, the prompt is past its first wait when run A starts. Run B's start is registered on A's
			// end ahead of the prompt's second wait, which parks on A: B streams when that wait resumes, a run the
			// agent's loop holds, which the prompt waits out rather than give up on and fail busy.
			await runs.startRun();
			runs.startNextRunOnEnd();
			const waited = runs.nextWait();
			normalization.release();
			expect(await waitsOrSettles(waited, next)).toBe("waiting");
			await runs.endRuns();
			expect(await withTimeout(next, 5_000, "The prompt did not settle")).toBe("accepted");
		} finally {
			normalization.release();
			runs.release();
		}
		await withTimeout(runs.session.waitForIdle(), 5_000, "The session did not go idle");
		runs.expectTurnAfterBothRuns(PROMPT_TEXT);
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
		const customPrompted = rejectionOf(session.promptCustomMessage({ ...CONTINUATION, attribution: "user" }));
		await setImmediate();
		first.release();
		const [promptError, customError] = await Promise.all([prompted, customPrompted]);
		expect(promptError).toBeInstanceOf(AgentBusyError);
		expect(customError).toBeInstanceOf(AgentBusyError);
		expect(await running).toBe(true);
		await session.waitForIdle();
		const requests = requestTexts(mock);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("Start the build.");
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requests[0]).not.toContain(CONTINUATION_TEXT);
	});

	it("prompt() fails with the busy retry's timeout when runs the agent starts after its wait hold the agent past 30 s", async () => {
		const runs = agentRunsPastIdleBudget();
		const prompted = settled(runs.session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
		try {
			await runs.holdBehindAgentRun();
			runs.spend();
			const error = await withTimeout(prompted, 5_000, "The prompt did not settle");
			expect(error).not.toBeInstanceOf(AgentBusyError);
			expect(String(error)).toContain(BUSY_RETRY_TIMEOUT);
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
		} finally {
			await runs.finish();
		}
		expect(runs.requests().some(request => request.includes(PROMPT_TEXT))).toBe(false);
	}, 20_000);

	it("prompt() is dropped and handed back, not timed out, when an abort lands while the agent's runs spend its 30 s", async () => {
		const runs = agentRunsPastIdleBudget();
		const dropped: DroppedPrompt[] = [];
		runs.session.setPromptDropped(prompt => dropped.push(prompt));
		const prompted = settled(runs.session.prompt(PROMPT_TEXT, { images: [IMAGE] }));
		let aborted: Promise<void> = Promise.resolve();
		try {
			await runs.holdBehindAgentRun();
			// While the prompt waits for run A, an abort lands: it stops the turn the prompt waited for, and the prompt.
			aborted = runs.session.abort();
			runs.spend();
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
		} finally {
			await runs.finish();
		}
		await withTimeout(aborted, 5_000, "The abort did not settle");
		expect(dropped.map(prompt => prompt.text)).toEqual([PROMPT_TEXT]);
		expect(runs.requests().some(request => request.includes(PROMPT_TEXT))).toBe(false);
	}, 20_000);

	it("promptCustomMessage() is dropped, not timed out, when an abort lands while the agent's runs spend its 30 s", async () => {
		const runs = agentRunsPastIdleBudget();
		// The skill's image holds the call past its first wait, as the plain prompt's does above.
		const prompted = settled(runs.session.promptCustomMessage(SKILL));
		let aborted: Promise<void> = Promise.resolve();
		try {
			await runs.holdBehindAgentRun();
			aborted = runs.session.abort();
			runs.spend();
			// The drop after the skill's images answers, as it does for an abort during their preparation.
			expect(await withTimeout(prompted, 5_000, "The custom prompt did not settle")).toBe(true);
			await withTimeout(runs.nextRunStarted, 5_000, "The agent's next run did not reach the model");
		} finally {
			await runs.finish();
		}
		await withTimeout(aborted, 5_000, "The abort did not settle");
		expect(runs.requests().some(request => request.includes(SKILL_TEXT))).toBe(false);
	}, 20_000);

	it("prompt() is dropped and handed back, not timed out, when an abort lands while it waits at its claim behind the agent's runs", async () => {
		const first = heldTurn();
		const second = heldTurn();
		const { session, mock } = createSession(first.respond);
		mock.push(second.respond);
		let elapsed = 0;
		const now = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
		const dropped: DroppedPrompt[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt));
		const atClaim = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			atClaim.resolve();
			return claim.apply(this, args);
		});
		const runs: Promise<void>[] = [];
		// Past its dispatch, the prompt is in its turn's setup when the agent starts run A, and run B on A's end: A
		// holds the agent when the prompt claims it, so its busy retry waits.
		const prompted = settled(
			session.prompt(PROMPT_TEXT, {
				onPromptAdmitted: () => {
					runs.push(session.agent.prompt(AGENT_RUN_TEXT));
					runs.push(session.agent.waitForIdle().then(() => session.agent.prompt(NEXT_AGENT_RUN_TEXT)));
				},
			}),
		);
		let aborted: Promise<void> = Promise.resolve();
		try {
			await withTimeout(atClaim.promise, 5_000, "The prompt did not reach its claim");
			await withTimeout(first.started, 5_000, "The agent's own run did not reach the model");
			await setImmediate();
			// An abort lands while the claim waits for run A; when A ends, run B holds the agent and the 30 s are spent.
			aborted = session.abort();
			elapsed = 31_000;
			first.release();
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
			await withTimeout(second.started, 5_000, "The agent's next run did not reach the model");
		} finally {
			first.release();
			second.release();
		}
		await withTimeout(Promise.all(runs), 5_000, "The agent's runs did not end");
		await withTimeout(aborted, 5_000, "The abort did not settle");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		expect(dropped.map(prompt => prompt.text)).toEqual([PROMPT_TEXT]);
		expect(requestTexts(mock).some(request => request.includes(PROMPT_TEXT))).toBe(false);
	}, 20_000);

	it("prompt() at its claim keeps its claim through a fork that lands while it waits, and takes the turn", async () => {
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("fork-sessions"));
		sessionManager.appendMessage({ role: "user", content: "An earlier turn.", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const first = heldTurn();
		const { session, mock } = createSession(first.respond, { sessionManager });
		const atClaim = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			atClaim.resolve();
			return claim.apply(this, args);
		});
		const runs: Promise<void>[] = [];
		const prompted = settled(
			session.prompt(PROMPT_TEXT, { onPromptAdmitted: () => runs.push(session.agent.prompt(AGENT_RUN_TEXT)) }),
		);
		try {
			await withTimeout(atClaim.promise, 5_000, "The prompt did not reach its claim");
			await withTimeout(first.started, 5_000, "The agent's own run did not reach the model");
			await setImmediate();
			// The fork moves the prompt generation, as an abort does, but it is no abort: the prompt waiting at its
			// claim keeps it and claims once the agent's run ends.
			expect(await withTimeout(session.fork(), 5_000, "The fork did not complete")).toBe(true);
			first.release();
			expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
		} finally {
			first.release();
		}
		await withTimeout(Promise.all(runs), 5_000, "The agent's run did not end");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		const requests = requestTexts(mock);
		expect(requests).toHaveLength(2);
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requests[1]).toContain(PROMPT_TEXT);
	}, 20_000);

	it("prompt() fails busy at once when the agent reports streaming with no run pending", async () => {
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond);
		// A streaming flag that no run holds: a wait for idle resolves at once, so the prompt gives up instead of
		// waiting again and again, and its busy check answers. A prompt that waits again and again instead spins on
		// microtasks, which starves every timer, this row's timeout included: past SPIN_BOUND waits the spy clears
		// the flag, so such a prompt ends in bounded time and fails the assertions below instead of hanging the file.
		const SPIN_BOUND = 50;
		let waits = 0;
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		vi.spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			waits++;
			if (waits >= SPIN_BOUND) session.agent.state.isStreaming = false;
			return waitForIdle();
		});
		session.agent.state.isStreaming = true;
		let error: unknown;
		try {
			error = await withTimeout(
				settled(session.prompt(PROMPT_TEXT)),
				5_000,
				"The prompt kept waiting on a run that does not exist",
			);
		} finally {
			session.agent.state.isStreaming = false;
			turn.release();
		}
		expect(error).toBeInstanceOf(AgentBusyError);
		// One wait each at the prompt's waits for the agent's runs: the first, the one after it and the one after its
		// images.
		expect(waits).toBeLessThanOrEqual(3);
		expect(mock.calls).toHaveLength(0);
	}, 20_000);

	it("a user's promptCustomMessage() is dropped when an abort lands while it waits out an agent-started run", async () => {
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond);
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await turn.started;
		const next = settled(session.promptCustomMessage({ ...CONTINUATION, attribution: "user" }));
		// Let the call park on the agent's run, then stop that run under it. The abort takes the waiting prompt with
		// the turn it waited for: it starts no turn of its own once that run is gone, and answers false, as for an
		// abort that wins the race to its turn.
		await setImmediate();
		const aborted = session.abort();
		await setImmediate();
		turn.release();
		await aborted;
		expect(await next).toBe(false);
		await session.waitForIdle();
		const requests = requestTexts(mock);
		expect(requests[0]).toContain(NOTICE_TEXT);
		expect(requests.some(request => request.includes(CONTINUATION_TEXT))).toBe(false);
	});

	it("prompt() takes the next turn while a direct custom turn the agent sent itself streams", async () => {
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond);
		// No attribution, as the RPC goal continuation sends it: the agent's own turn, not another client prompt.
		const continuation = session.promptCustomMessage(CONTINUATION);
		await withTimeout(turn.started, 5_000, "The agent's custom turn did not reach the model");
		const next = outcome(session.prompt(PROMPT_TEXT));
		// Let the prompt reach its busy check while the agent's custom turn still streams.
		await setImmediate();
		turn.release();
		expect(await withTimeout(next, 5_000, "The prompt did not settle")).toBe("accepted");
		expect(await withTimeout(continuation, 5_000, "The agent's custom turn did not settle")).toBe(true);
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		const requests = requestTexts(mock);
		expect(requests[0]).toContain(CONTINUATION_TEXT);
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requestsAtRunEnd[0]).toBe(1);
		expect(requests[1]).toContain(PROMPT_TEXT);
	}, 20_000);

	it("a user's second custom prompt stays busy behind a user's direct custom turn and waits out an unattributed one", async () => {
		const followOnText = "Then summarize the result.";
		const results: { owner: string; outcome: string; requests: number; followOnLast: boolean }[] = [];
		for (const owner of ["user", "unattributed"] as const) {
			const turn = heldTurn();
			const { session, mock } = createSession(turn.respond);
			// The owner starts a turn of its own on the idle session: a user's counts as a client prompt in flight,
			// one without attribution (as a goal continuation's) is a run the agent started.
			const running = session.promptCustomMessage(
				owner === "user" ? { ...CONTINUATION, attribution: "user" } : CONTINUATION,
			);
			await withTimeout(turn.started, 5_000, "The owner's turn did not reach the model");
			const next = outcome(
				session.promptCustomMessage({
					customType: "test-follow-on",
					content: followOnText,
					display: false,
					attribution: "user",
				}),
			);
			// Let the second prompt reach its busy check while the owner's turn still streams.
			await setImmediate();
			turn.release();
			const settledAs = await withTimeout(next, 5_000, "The second custom prompt did not settle");
			expect(await withTimeout(running, 5_000, "The owner's turn did not settle")).toBe(true);
			await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
			const requests = requestTexts(mock);
			results.push({
				owner,
				outcome: settledAs,
				requests: requests.length,
				followOnLast: !requests[0]?.includes(followOnText) && (requests.at(-1)?.includes(followOnText) ?? false),
			});
		}
		expect(results).toEqual([
			{ owner: "user", outcome: expect.stringContaining("AgentBusyError"), requests: 1, followOnLast: false },
			{ owner: "unattributed", outcome: "accepted", requests: 2, followOnLast: true },
		]);
	}, 20_000);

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
			const result = settled(next);
			// Let the contender reach dispatch while the skill turn still holds the model response.
			await setImmediate();
			first.release();

			const error = await result;
			expect(await running).toBe(true);
			await session.waitForIdle();
			expect(error).toBeInstanceOf(AgentBusyError);
			const requests = requestTexts(mock);
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain(SKILL_TEXT);
			expect(requests[0]).not.toContain(PROMPT_TEXT);
			expect(requests[0]).not.toContain(CONTINUATION_TEXT);
		},
	);

	it("a skill run through the RPC skill command on an idle session owns it against later client prompts", async () => {
		const filePath = tempDir.join("rpc-owner.md");
		await Bun.write(filePath, `---\nname: rpc-owner\ndescription: Owns the session\n---\n${SKILL_TEXT}\n`);
		const skill: Skill = {
			name: "rpc-owner",
			description: "Owns the session",
			filePath,
			baseDir: tempDir.path(),
			source: "test",
		};
		const results: { kind: string; error: unknown; requests: number }[] = [];
		for (const kind of ["plain", "custom"] as const) {
			// The RPC skill command sends the skill with `streamingBehavior: "steer"`; on an idle session it starts a
			// turn of its own. A fresh session for each contender, so the plain one cannot make the custom one look
			// busy for the wrong reason.
			const first = heldTurn();
			const { session, mock } = createSession(first.respond, { skills: [skill] });
			const running = tryRunRpcSkillCommand(session, "/skill:rpc-owner");
			let result: Promise<unknown>;
			try {
				const started = await Promise.race([first.started.then(() => true), running.then(() => false)]);
				expect(started).toBe(true);
				expect(session.agent.state.isStreaming).toBe(true);
				result = settled(
					kind === "plain"
						? session.prompt(PROMPT_TEXT)
						: session.promptCustomMessage({ ...CONTINUATION, attribution: "user" }),
				);
				await setImmediate();
			} finally {
				first.release();
			}
			const error = await result;
			expect(await running).toEqual({ agentInvoked: true });
			await session.waitForIdle();
			expect(messageTexts(mock.calls[0]?.context.messages ?? []).join("\n")).toContain(SKILL_TEXT);
			results.push({ kind, error, requests: mock.calls.length });
		}
		expect(results).toEqual([
			{ kind: "plain", error: expect.any(AgentBusyError), requests: 1 },
			{ kind: "custom", error: expect.any(AgentBusyError), requests: 1 },
		]);
	});

	it("promptCustomMessage() the agent sends itself stays busy while an agent-started run streams", async () => {
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond);
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await withTimeout(turn.started, 5_000, "The agent's own run did not reach the model");
		// No attribution, as the RPC goal continuation sends it: a turn of the agent's own, which waits for no run.
		const next = settled(session.promptCustomMessage(CONTINUATION));
		// Let the call reach its busy check while the agent's run still streams.
		await setImmediate();
		turn.release();
		expect(await withTimeout(next, 5_000, "The custom prompt did not settle")).toBeInstanceOf(AgentBusyError);
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		const requests = requestTexts(mock);
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain(CONTINUATION_TEXT);
	});

	it("an RPC goal continuation that meets the agent's own run is refused busy and released, and the next one stops after its first turn without progress", async () => {
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond);
		const continued = Promise.withResolvers<void>();
		mock.push(() => {
			continued.resolve();
			return { content: ["Done."] };
		});
		const runs: Promise<void>[] = [];
		const dispatches: Promise<string>[] = [];
		// The live session as the RPC goal controller reads it, with an active goal whose continuation is opted in.
		const goalSession = {
			settings: Settings.isolated({ "goal.continuationModes": ["rpc"] }),
			sessionManager: session.sessionManager,
			goalRuntime: { buildContinuationPrompt: () => CONTINUATION_TEXT },
			getGoalModeState: () => ACTIVE_GOAL,
			getPlanModeState: () => undefined,
			get isStreaming() {
				return session.isStreaming;
			},
			get isDisposed() {
				return session.isDisposed;
			},
			get isSessionTransitioning() {
				return session.isSessionTransitioning;
			},
			get hasAdmittedSubmission() {
				return session.hasAdmittedSubmission;
			},
			get queuedMessageCount() {
				return session.queuedMessageCount;
			},
			waitForIdle: () => session.waitForIdle(),
			promptCustomMessage: (...args: Parameters<AgentSession["promptCustomMessage"]>) => {
				const dispatched = session.promptCustomMessage(...args);
				// The agent's own run takes the agent between the controller's idle check and the first continuation's
				// busy check.
				if (dispatches.length === 0) runs.push(session.agent.prompt(AGENT_RUN_TEXT));
				dispatches.push(outcome(dispatched));
				return dispatched;
			},
		};
		const controller = new RpcGoalController(goalSession as unknown as RpcGoalSession);
		session.subscribe(event => controller.observe(event));
		try {
			// A turn yields with the goal active: the controller continues the goal.
			controller.observe({ type: "agent_end", messages: [] } as unknown as AgentSessionEvent);
			await withTimeout(turn.started, 5_000, "The agent's own run did not reach the model");
			await setImmediate();
		} finally {
			turn.release();
		}
		await withTimeout(continued.promise, 5_000, "No continuation turn reached the model");
		await withTimeout(Promise.all(runs), 5_000, "The agent's own run did not end");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		// Let the controller decide at the continuation turn's end.
		await setImmediate();
		await setImmediate();
		// The first continuation counted no run of its own: the agent's run ended as a turn that was no continuation,
		// which continued the goal again, and the continuation that ran stopped it for making no progress.
		expect(await Promise.all(dispatches)).toEqual([expect.stringContaining("AgentBusyError"), "accepted"]);
		expect(controller.continuationPending).toBe(false);
		const requests = requestTexts(mock);
		expect(requests).toHaveLength(2);
		expect(requests[0]).toContain(AGENT_RUN_TEXT);
		expect(requests[0]).not.toContain(CONTINUATION_TEXT);
		expect(requests[1]).toContain(CONTINUATION_TEXT);
	}, 20_000);
});

describe("what waiting out an agent-started run leaves as it was", () => {
	it("an RPC prompt's result reports its own run, not the run the agent started that it waited out", async () => {
		const turn = heldTurn();
		const { session, mock, requestsAtRunEnd } = createSession(turn.respond);
		mock.push({ stopReason: "error", errorMessage: PROVIDER_ERROR });
		const rpc = rpcPromptResults(session);
		const ticket = rpc.results.begin("own-run");
		// After the prompt is accepted, an extension's message starts the agent's own run before the prompt's busy
		// check. That run succeeds; the prompt's own run, once it has waited that one out, fails at the provider.
		void session.sendCustomMessage(NOTICE, { triggerTurn: true });
		await withTimeout(turn.started, 5_000, "The agent's own run did not reach the model");
		// Started as RPC mode starts a prompt it owes a result for.
		const admitted = watchAndReportPromptResult({
			ticket,
			startPrompt: onPromptAdmitted =>
				session.prompt(PROMPT_TEXT, { onPromptAdmitted, onPromptClaimed: () => rpc.results.claimed(ticket) }),
			results: rpc.results,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});
		await setImmediate();
		turn.release();
		const frame = await withTimeout(rpc.frame, 5_000, "The prompt's result was not reported");
		await withTimeout(admitted, 5_000, "The prompt was not admitted");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		expect(frame).toMatchObject({ id: "own-run", status: "error" });
		expectTurnAfterAgentRun(mock, requestsAtRunEnd, PROMPT_TEXT);
	});

	it("an RPC skill's result reports its own run, not a run the agent started as the skill's turn claimed the agent", async () => {
		const filePath = tempDir.join("rpc-result.md");
		await Bun.write(filePath, `---\nname: rpc-result\ndescription: Reports its own run\n---\n${SKILL_TEXT}\n`);
		const skill: Skill = {
			name: "rpc-result",
			description: "Reports its own run",
			filePath,
			baseDir: tempDir.path(),
			source: "test",
		};
		const turn = heldTurn();
		const { session, mock } = createSession(turn.respond, { skills: [skill] });
		mock.push({ stopReason: "error", errorMessage: PROVIDER_ERROR });
		const rpc = rpcPromptResults(session);
		const ticket = rpc.results.begin("skill-own-run");
		// The agent starts a run of its own as the skill's turn reaches its claim: the claim's busy retry waits it out.
		const runs: Promise<void>[] = [];
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementationOnce(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			runs.push(session.agent.prompt(AGENT_RUN_TEXT));
			return claim.apply(this, args);
		});
		const dispatched = dispatchRpcSkillPrompt({
			ticket,
			session,
			message: "/skill:rpc-result",
			streamingBehavior: undefined,
			results: rpc.results,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});
		try {
			await withTimeout(turn.started, 5_000, "The agent's own run did not reach the model");
			await setImmediate();
		} finally {
			turn.release();
		}
		const frame = await withTimeout(rpc.frame, 5_000, "The skill's result was not reported");
		expect(await withTimeout(dispatched, 5_000, "The skill was not dispatched")).toEqual({ agentInvoked: true });
		await withTimeout(Promise.all(runs), 5_000, "The agent's own run did not end");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		expect(frame).toMatchObject({ id: "skill-own-run", status: "error" });
		const requests = requestTexts(mock);
		expect(requests[0]).toContain(AGENT_RUN_TEXT);
		expect(requests[0]).not.toContain(SKILL_TEXT);
		expect(requests[1]).toContain(SKILL_TEXT);
	});

	it.each(["a later entry", "the first entry"] as const)(
		"a branch to %s hands a prompt waiting out the agent's run back before that run ends",
		async entry => {
			const runs = agentRunToBranchPast();
			const dropped: DroppedPrompt[] = [];
			runs.session.setPromptDropped(prompt => dropped.push(prompt));
			try {
				await runs.startRun();
				const waited = runs.nextWait();
				const next = outcome(runs.session.prompt(PROMPT_TEXT));
				expect(await waitsOrSettles(waited, next)).toBe("waiting");
				// The branch replaces the transcript the prompt was sent to, and leaves the agent's run live.
				const branched = await withTimeout(
					runs.session.branch(entry === "a later entry" ? runs.abandoned : runs.retained),
					5_000,
					"The branch did not complete",
				);
				expect(branched.cancelled).toBe(false);
				expect(await withTimeout(next, 2_000, "The prompt was not handed back before the agent's run ended")).toBe(
					"accepted",
				);
				expect(dropped.map(prompt => prompt.text)).toEqual([PROMPT_TEXT]);
			} finally {
				await runs.end();
			}
			expect(requestTexts(runs.mock).some(request => request.includes(PROMPT_TEXT))).toBe(false);
		},
		20_000,
	);

	it("a branch hands a user's custom prompt waiting out the agent's run back with false before that run ends", async () => {
		const runs = agentRunToBranchPast();
		try {
			await runs.startRun();
			const waited = runs.nextWait();
			const next = settled(runs.session.promptCustomMessage({ ...CONTINUATION, attribution: "user" }));
			expect(await waitsOrSettles(waited, next.then(String))).toBe("waiting");
			const branched = await withTimeout(runs.session.branch(runs.abandoned), 5_000, "The branch did not complete");
			expect(branched.cancelled).toBe(false);
			expect(await withTimeout(next, 2_000, "The custom prompt did not settle before the agent's run ended")).toBe(
				false,
			);
		} finally {
			await runs.end();
		}
		expect(requestTexts(runs.mock).some(request => request.includes(CONTINUATION_TEXT))).toBe(false);
	}, 20_000);

	it("a branch that fails before it moves anything leaves a prompt waiting out the agent's run to take the next turn", async () => {
		const runs = agentRunToBranchPast();
		const failure = new Error("The recorder drain failed before the branch moved anything");
		vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async () => {
			throw failure;
		});
		const dropped: DroppedPrompt[] = [];
		runs.session.setPromptDropped(prompt => dropped.push(prompt));
		let next: Promise<string> = Promise.resolve("not sent");
		try {
			await runs.startRun();
			const waited = runs.nextWait();
			next = outcome(runs.session.prompt(PROMPT_TEXT));
			expect(await waitsOrSettles(waited, next)).toBe("waiting");
			const branched = rejectionOf(runs.session.branch(runs.abandoned));
			expect(await withTimeout(branched, 5_000, "The branch did not settle")).toBe(failure);
		} finally {
			runs.release();
		}
		expect(await withTimeout(next, 5_000, "The prompt did not settle")).toBe("accepted");
		await runs.end();
		expect(dropped).toEqual([]);
		const requests = requestTexts(runs.mock);
		expect(requests).toHaveLength(2);
		expect(requests[0]).toContain(AGENT_RUN_TEXT);
		expect(requests[0]).not.toContain(PROMPT_TEXT);
		expect(requests[1]).toContain(PROMPT_TEXT);
	}, 20_000);

	it("a prompt dropped at its claim leaves the plan reference that an earlier turn sent marked sent", async () => {
		const held = heldTurn();
		const { session, mock } = createSession({ content: ["Done."] });
		mock.push(held.respond);
		approvePlan(session);
		// This turn carries the plan reference, and marks it sent.
		await withTimeout(session.prompt("Start executing the approved plan."), 5_000, "The first turn did not settle");
		const atClaim = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementationOnce(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			atClaim.resolve();
			return claim.apply(this, args);
		});
		const runs: Promise<void>[] = [];
		// The prompt finds the plan reference sent, so its turn stages none; the agent's own run, which starts as the
		// turn begins, holds the agent when the prompt claims it.
		const prompted = settled(
			session.prompt(PROMPT_TEXT, { onPromptAdmitted: () => runs.push(session.agent.prompt(AGENT_RUN_TEXT)) }),
		);
		let aborted: Promise<void> = Promise.resolve();
		try {
			await withTimeout(atClaim.promise, 5_000, "The prompt did not reach its claim");
			await withTimeout(held.started, 5_000, "The agent's own run did not reach the model");
			await setImmediate();
			// An abort drops the prompt while it waits at its claim.
			aborted = session.abort();
		} finally {
			held.release();
		}
		expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
		await withTimeout(Promise.all(runs), 5_000, "The agent's own run did not end");
		await withTimeout(aborted, 5_000, "The abort did not settle");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		await withTimeout(session.prompt("Keep going."), 5_000, "The next turn did not settle");
		// The first turn's copy stays in the history; neither the agent's run nor the next turn adds another.
		expect(planCounts(mock)).toEqual([1, 1, 1]);
	}, 20_000);

	it("a prompt dropped at its claim keeps the plan reference marked sent when another turn's claim delivered it first", async () => {
		const delivered = heldTurn();
		const { session, mock } = createSession(delivered.respond);
		approvePlan(session);
		// The prompt's turn stages the plan reference, then holds at its @-mention read.
		const mentionRead = Promise.withResolvers<void>();
		const mentionGate = Promise.withResolvers<void>();
		vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementationOnce(async () => {
			mentionRead.resolve();
			await mentionGate.promise;
			return [];
		});
		const atClaim = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		let claims = 0;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			// The first claim is the other turn's, which delivers the plan; the second is the prompt's.
			if (++claims === 2) atClaim.resolve();
			return claim.apply(this, args);
		});
		const prompted = settled(session.prompt(MENTION_PROMPT_TEXT));
		let aborted: Promise<void> = Promise.resolve();
		try {
			await withTimeout(mentionRead.promise, 5_000, "The prompt's turn did not reach its @-mention read");
			// Meanwhile a hidden message starts a turn of the session's own. It stages the plan reference too, and
			// claims the agent first: its claim delivers the plan.
			void session.sendCustomMessage(NOTICE, { deliverAs: "nextTurn", triggerTurn: true });
			await withTimeout(delivered.started, 5_000, "The other turn did not reach the model");
			mentionGate.resolve();
			await withTimeout(atClaim.promise, 5_000, "The prompt did not reach its claim");
			await setImmediate();
			// An abort drops the prompt while it waits at its claim behind that turn.
			aborted = session.abort();
		} finally {
			mentionGate.resolve();
			delivered.release();
		}
		expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
		await withTimeout(aborted, 5_000, "The abort did not settle");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		await withTimeout(session.prompt("Keep going."), 5_000, "The next turn did not settle");
		// The other turn's copy stays in the history; the next turn adds none.
		expect(planCounts(mock)).toEqual([1, 1]);
		expect(requestTexts(mock).some(request => request.includes(MENTION_PROMPT_TEXT))).toBe(false);
	}, 20_000);

	it("a prompt dropped at its claim keeps the plan reference marked sent when another turn marked it after it and claims later", async () => {
		const held = heldTurn();
		const { session, mock } = createSession(held.respond);
		approvePlan(session);
		// The prompt's turn stages the plan reference, then holds at its @-mention read.
		const mentionRead = Promise.withResolvers<void>();
		const mentionGate = Promise.withResolvers<void>();
		vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementationOnce(async () => {
			mentionRead.resolve();
			await mentionGate.promise;
			return [];
		});
		// The other turn stages it too, then holds at its pre-prompt compaction check, before it marks the reference.
		const otherHeld = Promise.withResolvers<void>();
		const otherGate = Promise.withResolvers<void>();
		const prePrompt = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let prePrompts = 0;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
		) {
			// The first check is the other turn's: the prompt's turn is held at its @-mention read until after it.
			if (++prePrompts === 1) {
				otherHeld.resolve();
				await otherGate.promise;
			}
			return prePrompt.apply(this, args);
		});
		const atClaims = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		let claims = 0;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			atClaims[claims++]?.resolve();
			return claim.apply(this, args);
		});
		const runs: Promise<void>[] = [];
		const prompted = settled(session.prompt(MENTION_PROMPT_TEXT));
		let aborted: Promise<void> = Promise.resolve();
		try {
			await withTimeout(mentionRead.promise, 5_000, "The prompt's turn did not reach its @-mention read");
			// A hidden message starts a turn of the session's own, which stages the plan reference too.
			void session.sendCustomMessage(NOTICE, { deliverAs: "nextTurn", triggerTurn: true });
			await withTimeout(otherHeld.promise, 5_000, "The other turn did not reach its pre-prompt check");
			// The agent's own run holds the agent. The prompt marks the reference first, and waits at its claim.
			runs.push(session.agent.prompt(AGENT_RUN_TEXT));
			await withTimeout(held.started, 5_000, "The agent's own run did not reach the model");
			mentionGate.resolve();
			await withTimeout(atClaims[0].promise, 5_000, "The prompt did not reach its claim");
			// The other turn marks the reference after it, and waits at its own claim behind the same run.
			otherGate.resolve();
			await withTimeout(atClaims[1].promise, 5_000, "The other turn did not reach its claim");
			await setImmediate();
			// An abort drops the prompt at its claim; the other turn then claims the agent and delivers the plan.
			aborted = session.abort();
		} finally {
			mentionGate.resolve();
			otherGate.resolve();
			held.release();
		}
		expect(await withTimeout(prompted, 5_000, "The prompt did not settle")).toBe(true);
		await withTimeout(Promise.all(runs), 5_000, "The agent's own run did not end");
		await withTimeout(aborted, 5_000, "The abort did not settle");
		await withTimeout(session.waitForIdle(), 5_000, "The session did not go idle");
		await withTimeout(session.prompt("Keep going."), 5_000, "The next turn did not settle");
		// The agent's own run carried no plan; the other turn's claim carried it; the next turn adds none.
		expect(planCounts(mock)).toEqual([0, 1, 1]);
		expect(requestTexts(mock).some(request => request.includes(MENTION_PROMPT_TEXT))).toBe(false);
	}, 20_000);
});
