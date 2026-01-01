/**
 * Contract: `--mode json` output stays linear in conversation size. Streaming
 * `message_update` events must not re-serialize the in-progress message, and
 * printed messages must not carry provider-opaque replay payloads (encrypted
 * reasoning history), which previously produced multi-GB transcripts.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession as RealAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { printableEvent, runPrintMode } from "../../src/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../../ai/test/helpers/deep-nesting";

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "hello" }],
	api: "openai-responses",
	provider: "openai",
	model: "gpt-test",
	usage: {} as AssistantMessage["usage"],
	stopReason: "stop",
	timestamp: 1,
	providerPayload: { type: "openaiResponsesHistory", provider: "openai", dt: true, items: [{ big: "blob" }] },
};

describe("printableEvent", () => {
	it("emits only the incremental delta for message_update", () => {
		const event: AgentSessionEvent = {
			type: "message_update",
			message: assistant,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hel", partial: assistant },
		};
		const printed = JSON.parse(JSON.stringify(printableEvent(event)));
		expect(printed).toEqual({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hel" },
		});
	});

	it("drops the done-variant message snapshot from message_update", () => {
		const event: AgentSessionEvent = {
			type: "message_update",
			message: assistant,
			assistantMessageEvent: { type: "done", reason: "stop", message: assistant },
		};
		const printed = JSON.parse(JSON.stringify(printableEvent(event)));
		expect(printed).toEqual({ type: "message_update", assistantMessageEvent: { type: "done", reason: "stop" } });
	});

	it("strips providerPayload from message_end but keeps the message content", () => {
		const event: AgentSessionEvent = { type: "message_end", message: assistant };
		const printed = JSON.parse(JSON.stringify(printableEvent(event))) as {
			message: Record<string, unknown>;
		};
		expect(printed.message.providerPayload).toBeUndefined();
		expect(printed.message.content).toEqual([{ type: "text", text: "hello" }]);
		expect(printed.message.model).toBe("gpt-test");
	});

	it("strips providerPayload from every message in agent_end", () => {
		const event: AgentSessionEvent = { type: "agent_end", messages: [assistant, assistant] };
		const printed = JSON.parse(JSON.stringify(printableEvent(event))) as {
			messages: Array<Record<string, unknown>>;
		};
		expect(printed.messages).toHaveLength(2);
		for (const message of printed.messages) expect(message.providerPayload).toBeUndefined();
	});
});

describe("print mode JSON output", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// A tool call's arguments are any JSON, as deep as JSON.parse reads; every event that carries the call is written.
	it("writes an event holding a tool call nested past JSON.stringify's reach", async () => {
		const lines: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error) => void) => {
			lines.push(String(chunk));
			cb?.();
			return true;
		}) as never);
		const message: AssistantMessage = {
			...assistant,
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { note: nestedChain() } }],
			stopReason: "toolUse",
		};
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			extensionRunner: undefined,
			subscribe: (next: (event: AgentSessionEvent) => void) => {
				listener = next;
				return () => {};
			},
			settings: Settings.isolated(),
			sessionManager: {
				getHeader: () => undefined,
				buildSessionContext: () => ({ messages: [] }),
				getEntries: () => [],
				getCwd: () => process.cwd(),
				onPersistenceError: () => () => {},
				onPersistenceNotice: () => () => {},
				onWaitNotice: () => () => {},
			},
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => listener?.({ type: "message_end", message }),
			getLastAssistantMessage: () => message,
			dispose: async () => {},
		} as unknown as AgentSession;

		expect(await runPrintMode(session, { mode: "json", messages: ["read it"] })).toBe(0);

		const printed = lines.map(line => JSON.parse(line) as { type: string; message?: AssistantMessage });
		const content = printed.find(event => event.type === "message_end")?.message?.content[0];
		expect(content?.type === "toolCall" && nestingOf(content.arguments.note)).toEqual({
			levels: DEEP_LEVELS,
			bottom: { leaf: "bottom" },
		});
	});
});

describe("print mode input the session dropped", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	/** A real session over a mock model that answers each input with its own name. */
	async function realSession() {
		const mock = createMockModel({
			handler: context => {
				const users = context.messages.filter(message => message.role === "user");
				return { content: [`ANSWER_${users.length}`] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const session = new RealAgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		return { session, mock };
	}

	function captureOutput(): { stdout: string[]; stderr: string[] } {
		const stdout: string[] = [];
		const stderr: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error) => void) => {
			stdout.push(String(chunk));
			cb?.();
			return true;
		}) as never);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		}) as never);
		return { stdout, stderr };
	}

	it("fails the run and prints no earlier answer when the session drops a later input", async () => {
		const { stdout, stderr } = captureOutput();
		const { session, mock } = await realSession();
		// The session starts disposing as the first input's turn ends, so the second input is dropped unserved.
		let disposing = false;
		session.subscribe(event => {
			if (event.type !== "agent_end" || disposing) return;
			disposing = true;
			session.beginDispose();
		});

		const code = await runPrintMode(session, { mode: "text", messages: ["first", "second"] });

		expect(mock.calls).toHaveLength(1);
		expect(stdout.join("")).not.toContain("ANSWER_1");
		expect(stderr.join("")).toContain("Prompt dropped before provider dispatch.");
		expect(code).toBe(1);
	});

	it("prints the last input's answer when the session serves every input", async () => {
		const { stdout } = captureOutput();
		const { session, mock } = await realSession();

		const code = await runPrintMode(session, { mode: "text", messages: ["first", "second"] });

		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("ANSWER_2\n");
		expect(code).toBe(0);
	});
});

/**
 * A print run in its own process, as `omp -p` runs: postmortem's signal handlers are installed, and a SIGTERM lands
 * as the second input is submitted. Its teardown is held after it starts disposing and before it clears the
 * transcript, until print mode has decided what to print, so the second input is dropped while the first input's
 * answer is still the session's last.
 */
const SIGNAL_RUN = `
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";

postmortem.installProcessHandlers();
const mock = createMockModel({
	handler: context => ({ content: ["ANSWER_" + context.messages.filter(message => message.role === "user").length] }),
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [] },
	convertToLlm,
	streamFn: mock.stream,
});
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(),
	settings: Settings.isolated(),
	modelRegistry: new ModelRegistry(authStorage),
});
const signalTeardownStarted = Promise.withResolvers();
const outputDecided = Promise.withResolvers();
const dispose = session.dispose.bind(session);
let held = false;
session.dispose = async options => {
	if (!held) {
		held = true;
		session.beginDispose();
		signalTeardownStarted.resolve();
		await outputDecided.promise;
	}
	return dispose(options);
};
const waitForAdvisorCatchup = session.waitForAdvisorCatchup.bind(session);
session.waitForAdvisorCatchup = async (...args) => {
	outputDecided.resolve();
	return waitForAdvisorCatchup(...args);
};
const prompt = session.prompt.bind(session);
session.prompt = async (text, options) => {
	if (text === "second") {
		process.kill(process.pid, "SIGTERM");
		await signalTeardownStarted.promise;
	}
	return prompt(text, options);
};
await runPrintMode(session, { mode: "text", messages: ["first", "second"] });
`;

describe("print mode input a signal's teardown dropped", () => {
	it.skipIf(process.platform === "win32")(
		"prints no earlier answer for it and leaves the exit status to the signal",
		async () => {
			const child = Bun.spawn([process.execPath, "-e", SIGNAL_RUN], {
				cwd: path.join(import.meta.dir, "../.."),
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			expect({ stdout, exitCode }).toEqual({ stdout: "", exitCode: 143 });
			expect(stderr).not.toContain("Prompt dropped before provider dispatch.");
		},
		60_000,
	);
});
