import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	HookRunner,
	type LoadedHook,
	type SessionBeforeCompactEvent,
	type SessionCompactEvent,
	type SessionEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/hooks";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { e2eApiKey } from "./utilities";

type BeforeCompactResult = { cancel?: boolean; compaction?: unknown } | undefined;

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("Compaction hooks", () => {
	let session: AgentSession;
	let tempDir: string;
	let capturedEvents: SessionEvent[];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `omp-compaction-hooks-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		capturedEvents = [];
	});

	afterEach(async () => {
		await session?.dispose();
		removeSyncWithRetries(tempDir);
	});

	function createHook(
		name: string,
		onBeforeCompact: (event: SessionBeforeCompactEvent) => BeforeCompactResult = () => undefined,
		onCompact: (event: SessionCompactEvent) => void = () => {},
	): LoadedHook {
		return {
			path: name,
			resolvedPath: `/test/${name}.ts`,
			handlers: new Map<string, ((event: never) => Promise<unknown>)[]>([
				[
					"session_before_compact",
					[
						async (event: SessionBeforeCompactEvent) => {
							capturedEvents.push(event);
							return onBeforeCompact(event);
						},
					],
				],
				[
					"session_compact",
					[
						async (event: SessionCompactEvent) => {
							capturedEvents.push(event);
							onCompact(event);
						},
					],
				],
			]),
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		} as unknown as LoadedHook;
	}

	async function createSession(hooks: LoadedHook[], prompts = 1) {
		// Keep only the newest message: under the default 20000-token tail these few turns leave nothing to
		// summarize, and a compaction with nothing to summarize stops before the hooks (ManualCompactionNoOpError).
		// One method, so each compaction asks the hooks once: a method that fails hands over to the next, which asks
		// them again, and on a session this small the default order's snapcompact fails (it would not reduce context).
		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1, "compaction.methodOrder": ["soft"] });
		const agent = new Agent({
			getApiKey: () => e2eApiKey("ANTHROPIC_API_KEY"),
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-6")!,
				systemPrompt: ["You are a helpful assistant. Be concise."],
				tools: [],
			},
		});
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const modelRegistry = new ModelRegistry(await AuthStorage.create(path.join(tempDir, "testauth.db")));
		const hookRunner = new HookRunner(hooks, tempDir, sessionManager, modelRegistry);
		hookRunner.initialize({
			getModel: () => session.model,
			sendMessageHandler: async () => {},
			appendEntryHandler: async () => {},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			extensionRunner: hookRunner as never,
			modelRegistry,
		});
		for (let i = 1; i <= prompts; i++) {
			await session.prompt(`What is ${i}+${i}? Reply with just the number.`);
			await session.agent.waitForIdle();
		}
		// Each turn is answered. A turn that ends in an error still leaves entries to compact, so a failed model call
		// would otherwise show only where a summary is asked for.
		expect(session.messages.flatMap(m => (m.role === "assistant" ? [m.stopReason] : []))).toEqual(
			Array(prompts).fill("stop"),
		);
	}

	const compactEvents = () => capturedEvents.filter((e): e is SessionCompactEvent => e.type === "session_compact");

	it("emits before_compact then compact events to every hook in order", async () => {
		const callOrder: string[] = [];
		const ordered = (name: string) =>
			createHook(
				name,
				() => void callOrder.push(`${name}-before`),
				() => callOrder.push(`${name}-after`),
			);
		await createSession([ordered("hook1"), ordered("hook2")], 2);
		await session.compact();

		expect(callOrder).toEqual(["hook1-before", "hook2-before", "hook1-after", "hook2-after"]);
		const before = capturedEvents.find((e): e is SessionBeforeCompactEvent => e.type === "session_before_compact");
		expect(Array.isArray(before?.preparation.messagesToSummarize)).toBe(true);
		expect(typeof before?.preparation.isSplitTurn).toBe("boolean");
		expect(compactEvents().map(e => e.fromExtension)).toEqual([false, false]);
	}, 120000);

	it("lets hooks cancel compaction", async () => {
		await createSession([createHook("test-hook", () => ({ cancel: true }))]);
		await expect(session.compact()).rejects.toThrow("Compaction cancelled");
		expect(compactEvents()).toHaveLength(0);
	}, 120000);

	it("uses hook-provided compaction values verbatim", async () => {
		const summary = "Custom summary from hook";
		const hook = createHook("test-hook", event => ({
			compaction: { summary, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 999 },
		}));
		await createSession([hook], 2);

		const result = await session.compact();

		expect(result.summary).toBe(summary);
		expect(result.tokensBefore).toBe(999);
		expect(compactEvents()).toHaveLength(1);
		expect(compactEvents()[0].compactionEntry.summary).toBe(summary);
		expect(compactEvents()[0].fromExtension).toBe(true);
	}, 120000);

	it("falls back to default compaction if a hook throws", async () => {
		const hook = createHook("throwing-hook", () => {
			throw new Error("Hook intentionally throws");
		});
		await createSession([hook]);

		const result = await session.compact();

		expect(typeof result.summary).toBe("string");
		// The throwing handler was called, and the default compaction went on past it.
		expect(capturedEvents.map(e => e.type)).toEqual(["session_before_compact", "session_compact"]);
		expect(compactEvents()[0].fromExtension).toBe(false);
	}, 120000);
});
