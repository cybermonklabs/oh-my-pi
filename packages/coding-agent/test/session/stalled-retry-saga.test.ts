/**
 * A retry whose continuation is dropped before it runs ends the retry saga it belonged to. Here a handoff owns the
 * session...  Left open,
 * the saga keeps the dropped turn's prompt waiting for a retry that never runs, and the next turn (an IRC wake) runs
 * inside it with the dropped turn's attempt already spent: with `retry.maxRetries` 1 its first 503 gets no retry.
 */
import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const ORIGINAL = "ORIGINAL_PROMPT_BODY";
const WAKE = "WAKE_RETRY_BODY";
const TEMPORARY = { throw: "503 service unavailable: overloaded_error" };

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * Whether `promise` settles within `ms`. The deadline only turns a wait that never ends (a saga nothing closes, a
 * prompt waiting on it) into a failed expectation; a passing run never reaches it.
 */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const { promise: deadline, resolve } = Promise.withResolvers<false>();
	const timer = setTimeout(() => resolve(false), ms);
	try {
		return await Promise.race([promise.then(() => true), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

interface Fixture {
	session: AgentSession;
	retryEnds: { attempt: number; success: boolean }[];
	retryStarted: Promise<void>;
	retryEnded: Promise<void>;
	/** Settles when the scheduled retry continuation is skipped because the session is unavailable. */
	retrySkipped: Promise<void>;
	wakeRequested: Promise<void>;
	/** Requests whose history ends in the original prompt, not in the wake that follows it. */
	originalRequests(): number;
	wakeRequests(): number;
	close(): Promise<void>;
}

/**
 * A seeded session whose provider answers by request: the first request carrying the wake's body and the first
 * carrying the original prompt fail with a 503; every other request succeeds. `onRetryEnd`, when given, is an
 * extension's handler of each failed `auto_retry_end`, with the saga's final error.
 */
async function createSession(onRetryEnd?: (finalError?: string) => Promise<void>): Promise<Fixture> {
	const dir = TempDir.createSync("@pi-stalled-retry-saga-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled test model");
	const wakeRequested = Promise.withResolvers<void>();
	let wakeRequests = 0;
	let originalRequests = 0;
	const mock = createMockModel({
		handler: (context: Context) => {
			const text = JSON.stringify(context.messages);
			if (text.includes(WAKE)) {
				wakeRequested.resolve();
				return wakeRequests++ === 0 ? TEMPORARY : { content: ["Wake reply"] };
			}
			if (text.includes(ORIGINAL)) return originalRequests++ === 0 ? TEMPORARY : { content: ["Original reply"] };
			return { content: ["Seed reply"] };
		},
	});
	const manager = SessionManager.inMemory(dir.path());
	const registry = new ModelRegistry(auth);
	let extensionRunner: ExtensionRunner | undefined;
	if (onRetryEnd) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("auto_retry_end", async event => {
					if (!event.success) await onRetryEnd(event.finalError);
				});
			},
			dir.path(),
			new EventBus(),
			runtime,
			"slow-retry-end",
		);
		extensionRunner = new ExtensionRunner([extension], runtime, dir.path(), manager, registry);
	}
	const session = new AgentSession({
		extensionRunner,
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
			convertToLlm,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"compaction.keepRecentTokens": 1,
			"retry.enabled": true,
			"retry.baseDelayMs": 500,
			"retry.maxDelayMs": 900,
			"retry.maxRetries": 1,
		}),
		modelRegistry: registry,
	});
	const retryStarted = Promise.withResolvers<void>();
	const retryEnded = Promise.withResolvers<void>();
	const retryEnds: { attempt: number; success: boolean }[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retryStarted.resolve();
		if (event.type === "auto_retry_end") {
			retryEnds.push({ attempt: event.attempt, success: event.success });
			retryEnded.resolve();
		}
	});
	const retrySkipped = Promise.withResolvers<void>();
	const debug = logger.debug.bind(logger) as (...args: unknown[]) => void;
	const trace = spyOn(logger, "debug").mockImplementation(((message: string, ...rest: unknown[]) => {
		const data = rest[0] as { source?: string; reason?: string } | undefined;
		if (
			message === "agent.continue skipped after scheduling" &&
			data?.source === "automatic-retry" &&
			data.reason === "session-unavailable"
		) {
			retrySkipped.resolve();
		}
		return debug(message, ...rest);
	}) as typeof logger.debug);
	await session.prompt("First seed prompt");
	await session.prompt("Second seed prompt");
	return {
		session,
		retryEnds,
		retryStarted: retryStarted.promise,
		retryEnded: retryEnded.promise,
		retrySkipped: retrySkipped.promise,
		wakeRequested: wakeRequested.promise,
		originalRequests: () => originalRequests,
		wakeRequests: () => mock.calls.filter(call => JSON.stringify(call.context.messages).includes(WAKE)).length,
		async close() {
			await session.abort();
			await session.dispose();
			trace.mockRestore();
			auth.close();
			dir.remove();
		},
	};
}

/** Sends a peer's IRC message (nobody's parent here, so it gets a wake turn) and waits for the wake to finish. */
async function wake(fixture: Fixture): Promise<{ delivered: string; wakeRequests: number }> {
	const delivered = await fixture.session.deliverIrcMessage({
		id: "stalled-retry",
		from: "Peer",
		to: "main",
		body: WAKE,
		ts: Date.now(),
	});
	if (await settlesWithin(fixture.wakeRequested, 3000)) await settlesWithin(fixture.session.waitForIdle(), 5000);
	return { delivered, wakeRequests: fixture.wakeRequests() };
}

/**
 * Prompts the original turn and lets its 503 start a retry. Compaction owns the session when the backoff ends (the
 * session's own `isCompacting` reads true, as during an automatic compaction), so the retry's continuation is
 * dropped. `release()` gives the session back.
 */
async function dropRetryContinuation(
	fixture: Fixture,
): Promise<{ original: Promise<unknown>; release(): Promise<void> }> {
	const original = fixture.session.prompt(ORIGINAL).catch(error => String(error));
	await fixture.retryStarted;
	Object.defineProperty(fixture.session, "isCompacting", { configurable: true, get: () => true });
	// The backoff (500-900 ms) ends while compaction holds the session.
	expect(await settlesWithin(fixture.retrySkipped, 3000)).toBe(true);
	return {
		original,
		async release() {
			delete (fixture.session as { isCompacting?: boolean }).isCompacting;
		},
	};
}

it("ends the retry saga whose continuation compaction dropped, and settles the dropped turn's prompt", async () => {
	const fixture = await createSession();
	try {
		const dropped = await dropRetryContinuation(fixture);
		const sagaEndedDuringHandoff = await settlesWithin(fixture.retryEnded, 2000);
		await dropped.release();
		const promptSettled = await settlesWithin(dropped.original, 3000);
		expect({
			sagaEndedDuringHandoff,
			promptSettled,
			retrying: fixture.session.isRetrying,
			retryEnds: fixture.retryEnds,
			// The dropped retry is not sent later: the original prompt's only request is the one that failed.
			originalRequests: fixture.originalRequests(),
		}).toEqual({
			sagaEndedDuringHandoff: true,
			promptSettled: true,
			retrying: false,
			retryEnds: [{ attempt: 1, success: false }],
			originalRequests: 1,
		});
	} finally {
		await fixture.close();
	}
}, 20_000);

it("gives an IRC wake after a dropped retry continuation the retry budget of a fresh session", async () => {
	const fresh = await createSession();
	let freshWake: { delivered: string; wakeRequests: number };
	try {
		freshWake = await wake(fresh);
	} finally {
		await fresh.close();
	}
	// With `retry.maxRetries` 1, a fresh session's wake sends its request and one retry after the 503.
	expect(freshWake).toEqual({ delivered: "woken", wakeRequests: 2 });

	const stalled = await createSession();
	try {
		const dropped = await dropRetryContinuation(stalled);
		await dropped.release();
		await settlesWithin(dropped.original, 3000);
		expect(await wake(stalled)).toEqual(freshWake);
	} finally {
		await stalled.close();
	}
}, 30_000);

it("settles an owned skip's prompt and wakes while an extension still handles the retry's end", async () => {
	const entered = Promise.withResolvers<void>();
	const releaseExtension = Promise.withResolvers<void>();
	let finalError: string | undefined;
	const fixture = await createSession(async error => {
		finalError = error;
		entered.resolve();
		await releaseExtension.promise;
	});
	try {
		const dropped = await dropRetryContinuation(fixture);
		expect(await settlesWithin(entered.promise, 2000)).toBe(true);
		await dropped.release();
		// The extension still holds the retry's end: the prompt settles, and a peer's message gets its wake turn.
		const promptSettledWhileHookOpen = await settlesWithin(dropped.original, 220);
		const delivered = await fixture.session.deliverIrcMessage({
			id: "slow-retry-end-wake",
			from: "Peer",
			to: "main",
			body: WAKE,
			ts: Date.now(),
		});
		await settlesWithin(fixture.session.waitForIdle(), 1800);
		const wakeRequestsWhileHookOpen = fixture.wakeRequests();
		releaseExtension.resolve();
		expect(await settlesWithin(fixture.session.waitForIdle(), 2000)).toBe(true);
		expect({
			finalError,
			promptSettledWhileHookOpen,
			delivered,
			originalRequests: fixture.originalRequests(),
			// As the parent's cancel path: the wake's 503 and its one retry.
			wakeRequestsWhileHookOpen,
			wakeRequests: fixture.wakeRequests(),
		}).toEqual({
			finalError: TEMPORARY.throw,
			promptSettledWhileHookOpen: true,
			delivered: "woken",
			originalRequests: 1,
			wakeRequestsWhileHookOpen: 2,
			wakeRequests: 2,
		});
	} finally {
		releaseExtension.resolve();
		await fixture.close();
	}
}, 20_000);
