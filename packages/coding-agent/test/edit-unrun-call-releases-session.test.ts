/**
 * A native edit session holds the host's URL resolver, a closure over the edit tool and through it the tool's
 * whole session. The runtime roots that function for as long as the native side keeps it, so a call that is over
 * must have dropped it: otherwise every session that ever streamed an edit it did not run stays in memory until the
 * process exits. The cases cover a streamed edit that is applied, cancelled or never run before its session is
 * disposed, the exits the loop settles while the session lives, and a close that races a queued apply.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type EditPolicy, EditSession, type EditWriteRequest } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { liveAfterGc } from "./helpers/gc";

/** Tools per case: the collector may pin the most recently dropped one (see `liveAfterGc`). */
const TOOLS = 4;

let tmp: TempDir;
let tmpDir: string;

/** A tool session and the cleanup its tools registered for its disposal. */
function createSession(): { session: ToolSession; dispose(): void } {
	const callbacks = new Set<() => void>();
	const session = {
		cwd: tmpDir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(tmpDir, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(tmpDir, "artifacts"),
		getSessionId: () => "session-a",
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
		registerDisposeCallback: (callback: () => void) => {
			callbacks.add(callback);
			return () => callbacks.delete(callback);
		},
	} as ToolSession;
	return {
		session,
		dispose: () => {
			for (const callback of callbacks) callback();
			callbacks.clear();
		},
	};
}

/** Stream a whole edit of `file` into `tool` and wait for its final preview; the call is left unexecuted. */
async function streamEdit(
	tool: EditTool,
	toolCallId: string,
	file: string,
): Promise<{ cancel(): void; settle?(): void }> {
	const args = { path: file, old_string: "one", new_string: "two" };
	const previewed = Promise.withResolvers<void>();
	const stream = tool.openArgStream({
		toolCallId,
		toolName: "edit",
		emit: update => {
			if (update && typeof update === "object" && "streaming" in update && update.streaming === false)
				previewed.resolve();
		},
	});
	stream.push(JSON.stringify(args));
	stream.end(args);
	await previewed.promise;
	return stream;
}

/**
 * Run `use` on `TOOLS` fresh tools, each with its own session and file, and return how many tools stay
 * reachable. The sessions stay reachable until the count is taken: what a case's session still holds counts.
 */
async function reachableAfter(
	use: (tool: EditTool, file: string, id: string, disposeSession: () => void) => Promise<void>,
): Promise<number> {
	const refs: WeakRef<object>[] = [];
	const sessions: ToolSession[] = [];
	for (let index = 0; index < TOOLS; index++) {
		const file = path.join(tmpDir, `file-${index}.txt`);
		await Bun.write(file, "one\n");
		const { session, dispose } = createSession();
		sessions.push(session);
		const tool = new EditTool(session, "replace");
		await use(tool, file, `call-${index}`, dispose);
		refs.push(new WeakRef(tool));
	}
	const live = await liveAfterGc(refs);
	expect(sessions).toHaveLength(TOOLS);
	return live;
}

beforeEach(async () => {
	resetSettingsForTest();
	tmp = TempDir.createSync("@omp-edit-release-");
	tmpDir = tmp.path();
	await Settings.init({ inMemory: true, cwd: tmpDir });
});

afterEach(async () => {
	resetSettingsForTest();
	await tmp.remove();
});

describe("EditTool releases its native sessions", () => {
	it("after a streamed edit is applied", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			const stream = await streamEdit(tool, id, file);
			const result = await tool.execute(id, { path: file, old_string: "one", new_string: "two" });
			// The loop settles every call after its result; the edit took the session over, so this is a no-op.
			stream.settle?.();
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(file).text()).toBe("two\n");
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("when the loop settles an applying edit whose result came first (a deadline passed)", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			const stream = await streamEdit(tool, id, file);
			const applying = tool.execute(id, { path: file, old_string: "one", new_string: "two" });
			// The call's result is in (its deadline passed) while the edit still runs: settling must leave it alone.
			stream.settle?.();
			const result = await applying;
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(file).text()).toBe("two\n");
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("after a streamed edit is cancelled", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			const stream = await streamEdit(tool, id, file);
			stream.cancel();
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("when the loop settles a streamed edit that never ran, while its session lives", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			const stream = await streamEdit(tool, id, file);
			stream.settle?.();
			expect(await Bun.file(file).text()).toBe("one\n");
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("when its session is disposed with a streamed edit that never ran", async () => {
		const live = await reachableAfter(async (tool, file, id, disposeSession) => {
			await streamEdit(tool, id, file);
			disposeSession();
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("when the agent loop's hook blocks a streamed edit, while its session lives", async () => {
		const live = await reachableAfter(async (tool, file, id) => {
			const args = { path: file, old_string: "one", new_string: "two" };
			const mock = createMockModel({ responses: [{ content: ["finished"] }] });
			let calls = 0;
			const streamFn: StreamFn = (model, callContext, options) => {
				if (calls++ > 0) return mock.stream(model, callContext, options);
				const response = new AssistantMessageEventStream();
				const toolCall = { type: "toolCall" as const, id, name: "edit", arguments: args };
				const partial: AssistantMessage = {
					role: "assistant",
					content: [toolCall],
					api: "mock",
					provider: "mock",
					model: "mock-model",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				response.push({ type: "start", partial });
				response.push({ type: "toolcall_start", contentIndex: 0, partial });
				response.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial });
				response.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
				response.push({ type: "done", reason: "toolUse", message: partial });
				return response;
			};
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool as unknown as AgentTool] };
			const run = agentLoop(
				[{ role: "user", content: "edit", timestamp: Date.now() }],
				context,
				{
					model: mock.model,
					convertToLlm: (messages: AgentMessage[]) =>
						messages.filter(
							m => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
						) as Message[],
					beforeToolCall: () => ({ block: true, reason: "refused" }),
				},
				undefined,
				streamFn,
			);
			for await (const _event of run) {
				// Drain the event stream.
			}
			await run.result();
			expect(await Bun.file(file).text()).toBe("one\n");
		});
		expect(live).toBeLessThanOrEqual(1);
	});

	it("keeps no tool its live session no longer uses", async () => {
		const live = await reachableAfter(async () => {});
		expect(live).toBeLessThanOrEqual(1);
	});
});

describe("EditSession", () => {
	it("keeps a queued apply's URL resolver and arguments when it is closed before the apply starts", async () => {
		const target = path.join(tmpDir, "notes.txt");
		const { session } = createSession();
		const policy: EditPolicy = {
			cwd: tmpDir,
			mode: "replace",
			allowFuzzy: false,
			fuzzyThreshold: 0.95,
			enforceSeenLines: false,
			maxColumns: 1000,
			blockAutoGenerated: false,
			planActive: false,
			urlSchemes: ["local"],
			urlAliasSchemes: [],
			planWritableRoots: [],
			homeDir: tmpDir,
			rawInput: false,
		};
		const write = async (_error: Error | null, request: EditWriteRequest) => {
			if (request.content !== undefined) await Bun.write(request.path, request.content);
			return { written: request.content ?? "" };
		};
		// Several rounds: each close races the worker that runs the apply.
		for (let round = 0; round < 20; round++) {
			await Bun.write(target, "one\n");
			const native = new EditSession(getEditStore(session), policy, undefined, async () => ({
				path: target,
				planWritable: false,
			}));
			native.setArgsJson(JSON.stringify({ path: "local://notes.txt", old_string: "one", new_string: "two" }));
			native.finish();
			const applied = native.apply({ lspFlush: false }, write);
			native.close();
			const outcome = await applied;

			expect({ round, error: outcome.isError ? outcome.text : undefined }).toEqual({ round, error: undefined });
			expect(await Bun.file(target).text()).toBe("two\n");
		}
	});
});
