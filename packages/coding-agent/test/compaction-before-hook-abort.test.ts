/**
 * An abort of a compaction (`abortCompaction`: Esc, RPC `abort_compaction`) that lands while its
 * `session_before_compact` hooks run, or in a getter of their answer, ends the compaction there: no further hook is
 * called, no further field of the answer is read (its getters are extension code), a getter that throws after the
 * abort is the abort's, and nothing is committed. Without the abort the hook's compaction commits.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent, CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import {
	type BeforeCompactAbortPoint,
	beforeCompactAnswer,
	beforeCompactHookRunner,
	readsAfterTheAbort,
} from "./helpers/before-compact-hook";

let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let session: AgentSession | undefined;
const tempDirs: TempDir[] = [];

beforeAll(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	session = undefined;
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

afterAll(() => {
	authStorage?.close();
});

function assistant(text: string, input: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** A session over two finished turns, so a manual compaction has history to summarize. */
function sessionWithTwoTurns(extensionRunner: unknown, sessionManager = SessionManager.inMemory()) {
	sessionManager.appendMessage({ role: "user", content: "first request", timestamp: 1 });
	sessionManager.appendMessage(assistant("first answer", 1000));
	sessionManager.appendMessage({ role: "user", content: "second request", timestamp: 3 });
	sessionManager.appendMessage(assistant("second answer", 1000));
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager,
		settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	return { session, sessionManager };
}

function compactionsIn(sessionManager: SessionManager): number {
	return sessionManager.getEntries().filter(entry => entry.type === "compaction").length;
}

describe("an abort of a manual compaction in its session_before_compact hook", () => {
	/** Compacts by hand with a stand-in hook that lands the abort at `abortAt`; the compaction's error is its result. */
	async function compactByHand(abortAt: BeforeCompactAbortPoint) {
		const { hook, runner } = beforeCompactHookRunner(abortAt);
		const { session, sessionManager } = sessionWithTwoTurns(runner);
		hook.abort = () => void session.abortCompaction("the hook's abort");
		const outcome = await session.compact().then(
			() => "committed",
			(error: unknown) => (error instanceof CompactionCancelledError ? "cancelled" : String(error)),
		);
		expect(hook.calls, "UNKNOWN: the session_before_compact hook was not called").toBe(1);
		return { outcome, compactions: compactionsIn(sessionManager), reads: hook.reads };
	}

	it("control: without an abort, the hook's compaction commits after every field of it is read", async () => {
		const row = await compactByHand("nowhere");
		expect(row).toMatchObject({ outcome: "committed", compactions: 1 });
		expect(row.reads).toEqual(expect.arrayContaining(["cancel", "compaction", "summary", "firstKeptEntryId"]));
		expect(readsAfterTheAbort(row.reads)).toEqual([]);
	});

	it("reads no field of the hook's answer after an abort the hook lands, and commits nothing", async () => {
		expect(await compactByHand("the hook")).toEqual({ outcome: "cancelled", compactions: 0, reads: [] });
	});

	it("reads no compaction after a cancel getter that lands the abort", async () => {
		expect(await compactByHand("the cancel getter")).toEqual({
			outcome: "cancelled",
			compactions: 0,
			reads: ["cancel"],
		});
	});

	it("cancels without an error when the cancel getter lands the abort and then throws", async () => {
		const row = await compactByHand("the cancel getter, which then throws");
		expect(row).toEqual({ outcome: "cancelled", compactions: 0, reads: ["cancel"] });
	});

	it("reads no further field of the hook's compaction after a field getter that lands the abort", async () => {
		const row = await compactByHand("the summary getter");
		expect(readsAfterTheAbort(row.reads)).toEqual([]);
		expect(row).toMatchObject({ outcome: "cancelled", compactions: 0 });
	});

	it("control: with no abort, an answer with no compaction goes on to the session.compacting hook", async () => {
		expect(await compactByHand("the empty compaction getter, which lands no abort")).toEqual({
			outcome: "Error: the session.compacting hook ran",
			compactions: 0,
			reads: ["cancel", "compaction", "session.compacting"],
		});
	});

	it("control: calls no session.compacting hook after an abort an empty answer's getter lands at once", async () => {
		expect(await compactByHand("the empty compaction getter at once")).toEqual({
			outcome: "cancelled",
			compactions: 0,
			reads: ["cancel", "compaction"],
		});
	});

	it("calls no session.compacting hook after an abort an empty answer's getter queues in a microtask", async () => {
		expect(await compactByHand("the empty compaction getter in a microtask")).toEqual({
			outcome: "cancelled",
			compactions: 0,
			reads: ["cancel", "compaction"],
		});
	});
});

describe("an abort of an automatic compaction in its session_before_compact hook", () => {
	/** Ends a turn past the compaction threshold, with a stand-in hook that lands the abort at `abortAt`. */
	async function compactAfterTheTurn(abortAt: BeforeCompactAbortPoint) {
		const { hook, runner } = beforeCompactHookRunner(abortAt);
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		// The usage below crosses the threshold of a 200k window with a 64k output reserve.
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated({ "compaction.autoContinue": false }),
			modelRegistry,
			extensionRunner: runner as never,
		});
		const live = session;
		hook.abort = () => void live.abortCompaction("the hook's abort");
		const ends: { aborted: boolean }[] = [];
		const ended = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type !== "auto_compaction_end") return;
			ends.push({ aborted: event.aborted });
			ended.resolve();
		});
		const turn = assistant("Done.", 190_000);
		live.agent.emitExternalEvent({ type: "message_end", message: turn });
		live.agent.emitExternalEvent({ type: "agent_end", messages: [turn] });
		await ended.promise;
		await live.waitForIdle();
		expect(hook.calls, "UNKNOWN: the session_before_compact hook was not called").toBe(1);
		return { ends, compactions: compactionsIn(sessionManager), reads: hook.reads };
	}

	it("control: without an abort, the hook's compaction commits", async () => {
		const row = await compactAfterTheTurn("nowhere");
		expect(row).toMatchObject({ ends: [{ aborted: false }], compactions: 1 });
		// The hook answers a compaction, so `session.compacting` is not asked; the fields of that answer are read.
		expect(row.reads).toEqual(expect.arrayContaining(["cancel", "compaction", "summary"]));
		expect(readsAfterTheAbort(row.reads)).toEqual([]);
	});

	it("reads no field of the hook's answer and calls no further hook after an abort the hook lands, and commits nothing", async () => {
		expect(await compactAfterTheTurn("the hook")).toEqual({
			ends: [{ aborted: true }],
			compactions: 0,
			reads: [],
		});
	});

	it("control: calls no session.compacting hook after an abort an empty answer's getter lands at once", async () => {
		expect(await compactAfterTheTurn("the empty compaction getter at once")).toEqual({
			ends: [{ aborted: true }],
			compactions: 0,
			reads: ["cancel", "compaction"],
		});
	});

	it("calls no session.compacting hook after an abort an empty answer's getter queues in a microtask", async () => {
		expect(await compactAfterTheTurn("the empty compaction getter in a microtask")).toEqual({
			ends: [{ aborted: true }],
			compactions: 0,
			reads: ["cancel", "compaction"],
		});
	});
});

describe("an abort of a manual compaction in a real extension runner's hook", () => {
	/**
	 * Compacts by hand through a real runner over two extensions: the first one's hook answers with getters and lands
	 * the abort at `abortAt` (with `deliverAbort: false`, that point calls nothing); the second one's hook only counts
	 * its calls.
	 */
	async function compactThroughTwoExtensions(abortAt: BeforeCompactAbortPoint, { deliverAbort = true } = {}) {
		const tempDir = TempDir.createSync("@pi-compaction-hook-abort-");
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const runtime = new ExtensionRuntime();
		const eventBus = new EventBus();
		const reads: string[] = [];
		let abort = () => {};
		let firstHookCalls = 0;
		let secondHookCalls = 0;
		const first = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async event => {
					firstHookCalls++;
					return beforeCompactAnswer(event, abortAt, () => abort(), reads);
				});
			},
			tempDir.path(),
			eventBus,
			runtime,
			"answers-with-getters",
		);
		const second = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async () => {
					secondHookCalls++;
					return undefined;
				});
			},
			tempDir.path(),
			eventBus,
			runtime,
			"counts-its-calls",
		);
		const runner = new ExtensionRunner([first, second], runtime, tempDir.path(), sessionManager, modelRegistry);
		const { session } = sessionWithTwoTurns(runner, sessionManager);
		abort = () => {
			if (deliverAbort) void session.abortCompaction("the extension's abort");
		};
		const outcome = await session.compact().then(
			() => "committed",
			(error: unknown) => (error instanceof CompactionCancelledError ? "cancelled" : String(error)),
		);
		expect(firstHookCalls, "UNKNOWN: the first extension's hook was not called").toBe(1);
		return { outcome, compactions: compactionsIn(sessionManager), reads, secondHookCalls };
	}

	it("control: without an abort, both hooks run and the first one's compaction commits", async () => {
		const row = await compactThroughTwoExtensions("nowhere");
		expect(row).toMatchObject({ outcome: "committed", compactions: 1, secondHookCalls: 1 });
		expect(readsAfterTheAbort(row.reads)).toEqual([]);
	});

	it("reads the answer's cancel once, through the real runner and the compaction", async () => {
		const row = await compactThroughTwoExtensions("nowhere");
		expect(row.outcome, `UNKNOWN: the compaction did not commit ${JSON.stringify(row)}`).toBe("committed");
		expect(row.reads.filter(read => read === "cancel")).toEqual(["cancel"]);
	});

	it("calls no further hook and reads no field of the answer after a cancel getter that lands the abort", async () => {
		expect(await compactThroughTwoExtensions("the cancel getter")).toEqual({
			outcome: "cancelled",
			compactions: 0,
			reads: ["cancel"],
			secondHookCalls: 0,
		});
	});

	it("control: with no abort, the real runner reports the error of a cancel getter that throws", async () => {
		const row = await compactThroughTwoExtensions("the cancel getter, which then throws", { deliverAbort: false });
		expect(row).toEqual({
			outcome: "Error: the cancel getter failed",
			compactions: 0,
			reads: ["cancel"],
			secondHookCalls: 0,
		});
	});

	it("cancels, and logs the error as a warning, when a cancel getter the real runner reads lands the abort and then throws", async () => {
		const warnings = vi.spyOn(logger, "warn");
		expect(await compactThroughTwoExtensions("the cancel getter, which then throws")).toEqual({
			outcome: "cancelled",
			compactions: 0,
			reads: ["cancel"],
			secondHookCalls: 0,
		});
		const errors = warnings.mock.calls.flatMap(([, fields]) =>
			typeof fields === "object" && fields !== null && "error" in fields ? [fields.error] : [],
		);
		expect(errors).toContain("the cancel getter failed");
	});

	it("reads no field of the answer of a hook that lands the abort, and calls no further hook", async () => {
		expect(await compactThroughTwoExtensions("the hook")).toEqual({
			outcome: "cancelled",
			compactions: 0,
			reads: [],
			secondHookCalls: 0,
		});
	});
});
