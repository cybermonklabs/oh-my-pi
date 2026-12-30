/**
 * The stop hooks hear of every end of a main session's run, not only of a normal answer: a trailing tool call, a
 * compaction that blocks the continuation (with and without an active goal), a failed post-turn maintenance, a yield
 * and an abort the provider sent. Such an end cannot continue, so its pass reaches every handler and no hook's answer
 * starts a turn. A person's abort runs no stop pass.
 */
import { afterAll, afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const TARGET = "Answer to the first request.";
const NEXT = "Answer to the next request.";
const HIDDEN = "Context only the stop handler asked for.";

const auth = createInMemoryAuthStorage();
auth.keys.setRuntime("mock", "test-key");
const modelRegistry = new ModelRegistry(auth);
let session: AgentSession | undefined;
let tempDir: TempDir | undefined;

afterEach(async () => {
	try {
		await session?.dispose();
	} finally {
		session = undefined;
		vi.restoreAllMocks();
		await tempDir?.remove();
		tempDir = undefined;
	}
});
afterAll(() => auth.close());

const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

const yieldTool: AgentTool = {
	name: "yield",
	label: "Submit Result",
	description: "Finish this run.",
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text", text: "Result submitted." }], details: {} };
	},
};

function assistantText(message: AgentMessage | undefined): string {
	if (message?.role !== "assistant") return "";
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

interface Fixture {
	session: AgentSession;
	mock: MockModel;
	/** Each stop pass, per handler, with the text of its last answer. */
	heard: string[];
}

/**
 * A main session whose first stop handler blocks once with {@link HIDDEN}; a second handler only listens. A `runner`
 * given replaces both.
 */
async function setup(responses: MockResponse[], tools: AgentTool[] = [], runner?: ExtensionRunner): Promise<Fixture> {
	tempDir = TempDir.createSync("@pi-stop-run-ends-");
	const cwd = tempDir.path();
	const mock = createMockModel({ id: "mock-model", provider: "mock", contextWindow: 128_000, responses });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"contextPromotion.enabled": false,
		"retry.enabled": false,
		"retry.modelFallback": false,
		"todo.enabled": false,
		"todo.reminders": false,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const agent = new Agent({
		initialState: { model: mock, systemPrompt: ["Test"], tools },
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: mock.stream,
	});
	const sessionManager = SessionManager.inMemory(cwd);
	const heard: string[] = [];
	let blocked = false;
	const runtime = new ExtensionRuntime();
	const eventBus = new EventBus();
	const first = await loadExtensionFromFactory(
		pi => {
			pi.on("session_stop", event => {
				heard.push(`first: ${assistantText(event.last_assistant_message)}`);
				if (blocked) return;
				blocked = true;
				return { decision: "block", reason: HIDDEN };
			});
		},
		cwd,
		eventBus,
		runtime,
		"blocking-stop",
	);
	const second = await loadExtensionFromFactory(
		pi => {
			pi.on("session_stop", event => {
				heard.push(`second: ${assistantText(event.last_assistant_message)}`);
			});
		},
		cwd,
		eventBus,
		runtime,
		"listening-stop",
	);
	session = new AgentSession({
		agent,
		settings,
		modelRegistry,
		sessionManager,
		extensionRunner: runner ?? new ExtensionRunner([first, second], runtime, cwd, sessionManager, modelRegistry),
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	return { session, mock, heard };
}

/** One prompt, then a next one: the refused end started no turn, and its hook's text reaches no request. */
async function expectRefusedEnd(f: Fixture): Promise<void> {
	await f.session.prompt("Answer this request.");
	await f.session.waitForIdle();
	const heardAtEnd = [...f.heard];
	const callsAtEnd = f.mock.calls.length;
	await f.session.prompt("Answer a new request.", { skipCompactionCheck: true });
	await f.session.waitForIdle();
	const next = JSON.stringify(f.mock.calls[callsAtEnd]?.context.messages ?? []);
	expect({
		heardAtEnd,
		callsAtEnd,
		nextHasPrompt: next.includes("Answer a new request."),
		nextHasHidden: next.includes(HIDDEN),
	}).toEqual({
		heardAtEnd: [`first: ${TARGET}`, `second: ${TARGET}`],
		callsAtEnd: 1,
		nextHasPrompt: true,
		nextHasHidden: false,
	});
}

it("a normal answer's stop pass can continue the run (the control: a block stops at the first handler)", async () => {
	const f = await setup([reply(TARGET), reply(NEXT)]);
	await f.session.prompt("Answer this request.");
	await f.session.waitForIdle();
	expect({ heard: f.heard, calls: f.mock.calls.length }).toEqual({
		heard: [`first: ${TARGET}`, `first: ${NEXT}`, `second: ${NEXT}`],
		calls: 2,
	});
	expect(JSON.stringify(f.mock.calls[1]?.context.messages)).toContain(HIDDEN);
});

it("a run that ends on a trailing tool call tells the stop hooks, and does not continue", async () => {
	const call = { type: "toolCall", id: "echo-call", name: "echo", arguments: {} } as const;
	const f = await setup([
		{ content: [TARGET, call], stopReason: "error", errorMessage: "Request rejected" },
		reply(NEXT),
		reply(NEXT),
	]);
	await expectRefusedEnd(f);
});

it("a run that ends on a yield tells the stop hooks, and does not continue", async () => {
	const call = { type: "toolCall", id: "yield-call", name: "yield", arguments: {} } as const;
	const f = await setup([{ content: [TARGET, call], stopReason: "toolUse" }, reply(NEXT), reply(NEXT)], [yieldTool]);
	await expectRefusedEnd(f);
	expect(f.session.messages).toContainEqual(
		expect.objectContaining({ role: "toolResult", toolName: "yield", isError: false }),
	);
});

it.each(["without a goal", "with an active goal"] as const)(
	"a run whose compaction blocks the continuation (%s) tells the stop hooks, and does not continue",
	async goal => {
		const f = await setup([reply(TARGET), reply(NEXT), reply(NEXT)]);
		if (goal === "with an active goal") {
			const now = Date.now();
			f.session.setGoalModeState({
				enabled: true,
				mode: "active",
				goal: {
					id: "active-goal",
					objective: "Finish the work.",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: now,
					updatedAt: now,
				},
			});
		}
		const check = vi
			.spyOn(SessionMaintenance.prototype, "checkCompaction")
			.mockResolvedValueOnce({ continuationScheduled: false, automaticContinuationBlocked: true });
		await expectRefusedEnd(f);
		expect(check).toHaveBeenCalled();
	},
);

it("a run whose post-turn maintenance fails tells the stop hooks once, and does not continue", async () => {
	const f = await setup([reply(TARGET), reply(NEXT), reply(NEXT)]);
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockRejectedValueOnce(
		new Error("Compaction check failed"),
	);
	await expectRefusedEnd(f);
});

it("a run that ends on an abort the provider sent tells the stop hooks, and does not continue", async () => {
	const f = await setup([
		{ content: [TARGET], stopReason: "aborted", errorMessage: "The provider ended the stream." },
		reply(NEXT),
		reply(NEXT),
	]);
	await expectRefusedEnd(f);
});

it("a person's abort runs no stop pass (the control for the provider's abort)", async () => {
	const f = await setup([{ content: [TARGET], stopReason: "stop", delayMs: 30_000 }, reply(NEXT)]);
	const run = f.session.prompt("Answer this request.");
	for (let i = 0; i < 400 && f.mock.calls.length === 0; i++) await Bun.sleep(5);
	expect(f.mock.calls.length).toBe(1);
	await f.session.abort();
	await run.catch(() => undefined);
	await f.session.waitForIdle();
	expect({ heard: f.heard, calls: f.mock.calls.length }).toEqual({ heard: [], calls: 1 });
});

it("a refused end takes no answer, even from a runner that gives one to every pass", async () => {
	const emitSessionStop = vi.fn(async (_event: unknown, _options?: { runEveryHandler?: boolean }) => ({
		decision: "block" as const,
		reason: HIDDEN,
	}));
	const runner = {
		emit: vi.fn(async () => undefined),
		emitBeforeAgentStart: vi.fn(async () => undefined),
		hasHandlers: (eventType: string) => eventType === "session_stop",
		emitSessionStop,
	} as unknown as ExtensionRunner;
	const f = await setup([reply(TARGET), reply(NEXT)], [], runner);
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockResolvedValueOnce({
		continuationScheduled: false,
		automaticContinuationBlocked: true,
	});
	await f.session.prompt("Answer this request.");
	await f.session.waitForIdle();
	expect({ calls: f.mock.calls.length, passes: emitSessionStop.mock.calls.map(call => call.at(1)) }).toEqual({
		calls: 1,
		passes: [{ runEveryHandler: true }],
	});
});
