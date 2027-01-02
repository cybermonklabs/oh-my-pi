/**
 * A bash call after earlier calls of its batch that it must follow (a write, say) waits for them before its command
 * starts. That wait ends at the call's own time limit, or five seconds after a steering message arrives, and the
 * command then does not start. A message to another agent (`write agent://<id>`) changes no file, so a command does
 * not wait for it, nor for a file write that only follows it in the batch.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentEvent,
	type AgentMessage,
	type AgentToolContext,
	agentLoop,
	type EarlierToolCall,
	type ToolCallContext,
} from "@oh-my-pi/pi-agent-core";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { STEERING_GRACE_MS } from "@oh-my-pi/pi-coding-agent/tools/earlier-calls";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const temporaryDirectories: string[] = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(async () => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	await Promise.all(temporaryDirectories.splice(0).map(directory => removeWithRetries(directory)));
});

async function tempDirectory(): Promise<string> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-after-earlier-")));
	temporaryDirectories.push(directory);
	return directory;
}

function createSession(directory: string, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: directory,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "bashInterceptor.enabled": false }),
		getClientBridge: () => undefined,
		getArtifactsDir: () => path.join(directory, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(directory, "artifacts", "test.log") }),
		...extra,
	} as unknown as ToolSession;
}

/** The earlier call of the batch: a write of a file that finishes when `finished` settles. */
const earlierWrite: EarlierToolCall = {
	id: "write-1",
	name: "write",
	tool: undefined,
	args: { path: "notes.txt", content: "x" },
	effect: "write",
};

/** The context of the batch's second call, behind {@link earlierWrite}. */
function behindEarlierWrite(finished: Promise<void>, steeringSignal?: AbortSignal): AgentToolContext {
	const toolCall: ToolCallContext = {
		batchId: "batch",
		index: 1,
		total: 2,
		toolCalls: [
			{ id: "write-1", name: "write" },
			{ id: "bash-1", name: "bash" },
		],
		earlierSettled: matches => (matches(earlierWrite) ? finished : undefined),
		steeringSignal,
	};
	return { toolCall } as AgentToolContext;
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/**
 * `promise`'s outcome, or `"still waiting"` once `ms` passed first. Real time: the calls run real shell commands, and
 * a bash time limit is whole seconds, so a fake clock would stand still under the shell's own timers.
 */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "still waiting"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "still waiting" as const)]);
}

/**
 * A file store whose every asynchronous call waits until the test releases it, as a SQL store with no free connection
 * does. It is a custom store, as a SQL store is, so a message to a helper only the store can name waits for it.
 */
function hungStore(): { storage: SessionStorage; release(): void } {
	const files = new (class HungFileSessionStorage extends FileSessionStorage {})();
	const gate = Promise.withResolvers<void>();
	const storage = new Proxy(files, {
		get(target, key) {
			const value: unknown = Reflect.get(target, key, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const result: unknown = value.apply(target, args);
				return result instanceof Promise ? gate.promise.then(() => result) : result;
			};
		},
	});
	return { storage, release: () => gate.resolve() };
}

describe.skipIf(process.platform === "win32")("a bash call behind an earlier call of its batch", () => {
	it("starts its command once the earlier call finishes", async () => {
		const directory = await tempDirectory();
		const finished = Promise.withResolvers<void>();
		const run = new BashTool(createSession(directory)).execute(
			"bash-1",
			{ command: "echo ran > marker", timeout: 30 },
			undefined,
			undefined,
			behindEarlierWrite(finished.promise),
		);
		// The control: the command waits for the write.
		expect(await within(run, 300)).toBe("still waiting");
		expect(await Bun.file(path.join(directory, "marker")).exists()).toBe(false);

		finished.resolve();
		const result = await run;

		expect(result.isError).toBeFalsy();
		expect(await Bun.file(path.join(directory, "marker")).text()).toBe("ran\n");
	});

	it("ends the wait at its time limit when the earlier call does not finish, and does not start its command", async () => {
		const directory = await tempDirectory();
		const started = performance.now();
		const run = new BashTool(createSession(directory)).execute(
			"bash-1",
			{ command: "echo ran > marker", timeout: 1 },
			undefined,
			undefined,
			behindEarlierWrite(new Promise<void>(() => {})),
		);

		const outcome = await within(
			run.then(
				() => "answered",
				(error: Error) => error,
			),
			10_000,
		);

		expect(outcome).toBeInstanceOf(Error);
		const message = (outcome as Error).message;
		expect(message).toContain("Command not started");
		expect(message).toContain("within 1s");
		expect(message).toContain("write notes.txt");
		expect(performance.now() - started).toBeGreaterThanOrEqual(900);
		expect(await Bun.file(path.join(directory, "marker")).exists()).toBe(false);
	});

	it("starts its command once when the earlier call ends a second after a steering message", async () => {
		const directory = await tempDirectory();
		const steering = new AbortController();
		const finished = Promise.withResolvers<void>();
		const run = new BashTool(createSession(directory)).execute(
			"bash-1",
			{ command: "echo ran >> marker", timeout: 300 },
			undefined,
			undefined,
			behindEarlierWrite(finished.promise, steering.signal),
		);
		expect(await within(run, 200)).toBe("still waiting");

		steering.abort("steer");
		// The earlier call (an edit with diagnostics, say) ends a second after the message, within the grace.
		expect(await within(run, 1_000)).toBe("still waiting");
		finished.resolve();
		const result = await run;

		expect(result.isError).toBeFalsy();
		expect(await Bun.file(path.join(directory, "marker")).text()).toBe("ran\n");
	});

	it(
		"ends the wait five seconds after a steering message when the earlier call does not end, and does not start its command",
		async () => {
			const directory = await tempDirectory();
			const steering = new AbortController();
			const run = new BashTool(createSession(directory)).execute(
				"bash-1",
				{ command: "echo ran > marker", timeout: 300 },
				undefined,
				undefined,
				behindEarlierWrite(new Promise<void>(() => {}), steering.signal),
			);
			expect(await within(run, 200)).toBe("still waiting");

			steering.abort("steer");
			const steered = performance.now();
			const outcome = await within(
				run.then(
					() => "answered",
					(error: Error) => error,
				),
				STEERING_GRACE_MS + 5_000,
			);

			expect(outcome).toBeInstanceOf(Error);
			expect(performance.now() - steered).toBeGreaterThanOrEqual(STEERING_GRACE_MS - 100);
			const message = (outcome as Error).message;
			expect(message).toContain("Command not started");
			expect(message).toContain("message arrived");
			expect(message).toContain("within 5s after it");
			expect(message).toContain("write notes.txt");
			expect(await Bun.file(path.join(directory, "marker")).exists()).toBe(false);
		},
		// The grace itself is five seconds of real time, the test runner's default limit.
		STEERING_GRACE_MS + 10_000,
	);
});

/** What {@link runBatch} gives: a call's result text, and the position of its end among the loop's events. */
interface BatchRun {
	text(toolCallId: string): string;
	ended(toolCallId: string): number;
}

/** Runs one batch of `calls` through the agent loop with the write and bash tools of `session`; `onEnd` sees each call end. */
async function runBatch(
	session: ToolSession,
	calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
	onEnd: (toolCallId: string) => void = () => {},
): Promise<BatchRun> {
	const mock = createMockModel({
		responses: [{ content: calls.map(call => ({ type: "toolCall" as const, ...call })) }, { content: ["done"] }],
	});
	const events: AgentEvent[] = [];
	const stream = agentLoop(
		[{ role: "user", content: "Run the batch", timestamp: Date.now() }],
		{ systemPrompt: [""], messages: [], tools: [new WriteTool(session), new BashTool(session)] },
		{
			model: mock.model,
			convertToLlm: (all: AgentMessage[]) =>
				all.filter(
					message => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
				) as Message[],
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		},
		undefined,
		mock.stream,
	);
	for await (const event of stream) {
		events.push(event);
		if (event.type === "tool_execution_end") onEnd(event.toolCallId);
	}
	const messages = await stream.result();
	return {
		text: (id: string) =>
			resultText(
				messages.find(
					(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
				)!,
			),
		ended: (id: string) => events.findIndex(event => event.type === "tool_execution_end" && event.toolCallId === id),
	};
}

describe.skipIf(process.platform === "win32")("a bash call after a message to another agent in its batch", () => {
	it("runs its command without waiting for the message to be answered", async () => {
		const directory = await tempDirectory();
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: null });
		const delivered = Promise.withResolvers<"injected">();
		const received: IrcMessage[] = [];
		registry.register({
			id: "Helper",
			displayName: "Helper",
			kind: "sub",
			parentId: "Main",
			status: "running",
			// The delivery does not settle until the test ends: the message's answer waits its full second.
			session: {
				deliverIrcMessage: async (message: IrcMessage) => {
					received.push(message);
					return delivered.promise;
				},
			} as unknown as AgentSession,
		});
		const session = createSession(directory, { getAgentId: () => "Main", agentRegistry: registry });
		let batch: BatchRun;
		try {
			batch = await runBatch(session, [
				{ id: "write-1", name: "write", arguments: { path: "agent://Helper", content: "go on" } },
				{ id: "bash-1", name: "bash", arguments: { command: "echo ran", timeout: 30 } },
			]);
		} finally {
			delivered.resolve("injected");
		}

		expect(received.map(message => message.body)).toEqual(["go on"]);
		expect(batch.text("bash-1")).toContain("ran");
		// The command ended while the message still waited for its answer.
		expect(batch.ended("bash-1")).toBeGreaterThanOrEqual(0);
		expect(batch.ended("bash-1")).toBeLessThan(batch.ended("write-1"));
	});

	it(
		"runs its command after a file write that follows a message still waiting for the store",
		async () => {
			const directory = await tempDirectory();
			const rootSessionFile = path.join(directory, "session.jsonl");
			const store = hungStore();
			const registry = AgentRegistry.global();
			registry.register({
				id: "Main",
				displayName: "Main",
				kind: "main",
				session: null,
				sessionFile: rootSessionFile,
				sessionStorage: store.storage,
			});
			const session = createSession(directory, {
				getAgentId: () => "Main",
				agentRegistry: registry,
				getSessionFile: () => rootSessionFile,
				sessionManager: { getStorage: () => store.storage } as unknown as ToolSession["sessionManager"],
			});
			let batch: BatchRun;
			try {
				batch = await runBatch(
					session,
					[
						// Only the store can name a parked helper: the send waits for it until the command has ended.
						{ id: "write-1", name: "write", arguments: { path: "agent://Parked", content: "go on" } },
						{ id: "write-2", name: "write", arguments: { path: "notes.txt", content: "hello\n" } },
						{ id: "bash-1", name: "bash", arguments: { command: "cat notes.txt", timeout: 5 } },
					],
					id => {
						if (id === "bash-1") store.release();
					},
				);
			} finally {
				store.release();
			}

			// The command ran after the file write, and before the message got past the store.
			expect(batch.text("bash-1")).toContain("hello");
			expect(batch.ended("write-2")).toBeLessThan(batch.ended("bash-1"));
			expect(batch.ended("bash-1")).toBeLessThan(batch.ended("write-1"));
		},
		// Before the fix the command answers "not started" at its own limit of five seconds, the runner's default.
		20_000,
	);
});
