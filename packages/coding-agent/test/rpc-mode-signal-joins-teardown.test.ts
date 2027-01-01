/**
 * A signal that joins RPC mode's stdin-end teardown. Input ending disposes the session (`disposeAndExit`); a signal
 * then runs the mode's postmortem callback, which stops the mode's bridges (the live call, the `/btw` checkpoints)
 * before its own `session.dispose({ reason })` joins the running one. A `/btw` checkpoint that could not be saved is
 * retried on every close, against a store that may be slow, so that stop can outlast postmortem's cleanup deadline.
 * The callback therefore first marks the session disposing (`AgentSession.beginDispose`) and tells it that the process
 * is ending (`AgentSession.markProcessEnding`), so a completed background result still formatting is kept at once. A
 * signal with no stdin end before it keeps the result the same way, also while the bridges' stop holds the callback
 * before its dispose. The control is a result that a turn delivered before the signal: the fixture sees it written and
 * the signal's dispose runs.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	ExtensionRunner,
	SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	testSetSessionShutdownHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RpcBtwController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

const MARKER = "RPC-SIGNAL-JOINS-TEARDOWN-RESULT";
const JOB_ID = "rpc-signal-joins-teardown-job";

describe("RPC mode signal joining the stdin-end teardown", () => {
	let authStorage: AuthStorage;
	let manager: AsyncJobManager;
	let session: AgentSession | undefined;
	let tempDir: TempDir;
	let notifications: string | undefined;
	const releases: Array<() => void> = [];
	/** Resolves once the test's RPC mode has called its (stubbed) exit: nothing of the mode runs on after that. */
	const modeEnds: Array<Promise<void>> = [];

	beforeAll(() => {
		notifications = process.env.PI_NOTIFICATIONS;
	});

	beforeEach(async () => {
		// The mode's frames go to stdout: the test reads the session's transcript, not the frames. Each write completes,
		// as a reader that keeps up completes it: a write left pending would stall the mode's output writer at its close,
		// and 30 s later its failure would end this test process in a later file.
		vi.spyOn(process.stdout, "write").mockImplementation(((...args: unknown[]) => {
			const done = args.findLast(arg => typeof arg === "function") as ((error?: Error | null) => void) | undefined;
			if (done) queueMicrotask(() => done());
			return true;
		}) as typeof process.stdout.write);
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-rpc-signal-joins-teardown-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		manager = new AsyncJobManager({});
		// The session's `session_shutdown` handler holds the teardown well past the checks below.
		testSetSessionShutdownHandlerTimeoutMs(30_000);
	});

	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		// Restored only once the mode has reached its exit. A mode still tearing down would call the real
		// `postmortem.exitAfterCleanup` later and end this test process in a later file.
		const ends = Promise.all(modeEnds.splice(0));
		const bound = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => bound.resolve(false), 10_000);
		const ended = await Promise.race([ends.then(() => true), bound.promise]);
		clearTimeout(timer);
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		await manager.dispose();
		authStorage.close();
		tempDir.removeSync();
		resetSettingsForTest();
		testSetSessionShutdownHandlerTimeoutMs(SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
		if (notifications === undefined) delete process.env.PI_NOTIFICATIONS;
		else process.env.PI_NOTIFICATIONS = notifications;
		if (!ended) throw new Error("RPC mode did not reach its exit within 10 s of the test's end");
	});

	/**
	 * Run RPC mode on a session with one job, then run the mode's postmortem callback with SIGTERM. `stdin-end`: the
	 * result is still formatting (its artifact allocation held), input ended and its dispose reached the session's held
	 * `session_shutdown` handler, with the callback's `/btw` close held as a retried checkpoint holds it. `signal`: the
	 * result is still formatting and the signal comes alone. `signal-held-bridge`: as `signal`, with the callback's
	 * `/btw` close held before its dispose. `delivered`: a turn delivered the result first, and the signal comes alone.
	 * Reads what the session kept while its teardown is still held.
	 */
	async function signalDuringTeardown(order: "stdin-end" | "signal" | "signal-held-bridge" | "delivered") {
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		releases.push(() => releaseHook.resolve());
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_shutdown", async () => {
					hookEntered.resolve();
					await releaseHook.promise;
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"teardown-holder",
		);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const current = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			agentId: "Main",
			asyncJobManager: manager,
		});
		session = current;
		const kept: boolean[] = [];
		const written = Promise.withResolvers<void>();
		const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
		vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation(
			(...args: Parameters<SessionManager["appendCustomMessageEntry"]>) => {
				const text = JSON.stringify(args[1]);
				if (text.includes(MARKER)) {
					kept.push(text.includes("Full output not saved"));
					written.resolve();
				}
				return append(...args);
			},
		);
		const formatting = Promise.withResolvers<void>();
		const releaseFormat = Promise.withResolvers<void>();
		releases.push(() => releaseFormat.resolve());
		if (order === "delivered") releaseFormat.resolve();
		const allocate = sessionManager.allocateArtifactPath.bind(sessionManager);
		vi.spyOn(sessionManager, "allocateArtifactPath").mockImplementation(
			async (...args: Parameters<SessionManager["allocateArtifactPath"]>) => {
				formatting.resolve();
				await releaseFormat.promise;
				return allocate(...args);
			},
		);
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes(JOB_ID)) named.push(event.message);
		});

		// A close once the session is disposing is the signal callback's: held there, as a retry of a `/btw`
		// checkpoint the store has not taken holds it. The stdin-end close runs before that dispose and is not held.
		// With `signal-held-bridge` every close is the callback's.
		const callbackCloseHeld = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		releases.push(() => releaseClose.resolve());
		const close = RpcBtwController.prototype.close;
		vi.spyOn(RpcBtwController.prototype, "close").mockImplementation(async function (this: RpcBtwController) {
			if ((order === "stdin-end" && current.isDisposed) || order === "signal-held-bridge") {
				callbackCloseHeld.resolve();
				await releaseClose.promise;
			}
			return close.call(this);
		});

		// The mode's own signal callback, taken from its registration rather than run by a real signal.
		const registered = Promise.withResolvers<Parameters<typeof postmortem.register>[1]>();
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			if (id !== "rpc-mode-session") return register(id, callback, options);
			registered.resolve(callback);
			return () => {};
		});
		// The mode ends the process once its teardown is over: here it stays up, and the test's end waits for this call.
		const modeEnd = Promise.withResolvers<void>();
		modeEnds.push(modeEnd.promise);
		vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(() => {
			modeEnd.resolve();
			return new Promise<never>(() => {});
		});
		let endInput: (() => void) | undefined;
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				endInput = () => controller.close();
			},
		});
		releases.push(() => {
			try {
				endInput?.();
			} catch {
				// Ended already.
			}
		});
		void runRpcMode(current, { input, headless: true }).catch(() => undefined);
		const signalCallback = await registered.promise;

		manager.register("task", "worker", async () => MARKER + "x".repeat(128_000), { id: JOB_ID, ownerId: "Main" });
		await formatting.promise;
		let signalled: Promise<void> | undefined;
		if (order === "stdin-end") {
			endInput?.();
			await hookEntered.promise;
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
			await callbackCloseHeld.promise;
		} else {
			if (order === "delivered") {
				await written.promise;
				await current.waitForIdle();
			}
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
			if (order === "signal-held-bridge") await callbackCloseHeld.promise;
			else await hookEntered.promise;
		}
		for (let turn = 0; turn < 20; turn++) await setImmediate();
		// Read while the teardown is still held: postmortem would end it at its deadline.
		const seen = {
			disposing: current.isDisposed,
			kept: [...kept],
			named: named.length,
		};
		releaseClose.resolve();
		releaseHook.resolve();
		releaseFormat.resolve();
		await signalled.catch(() => undefined);
		return seen;
	}

	it("control: a result a turn delivered before the signal is in the transcript once when the signal disposes the session", async () => {
		const seen = await signalDuringTeardown("delivered");
		console.log(`[rpc-signal-joins-teardown control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [false], named: 0 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal starts the teardown", async () => {
		const seen = await signalDuringTeardown("signal");
		console.log(`[rpc-signal-joins-teardown signal alone] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal starts the teardown and its bridges' stop waits", async () => {
		const seen = await signalDuringTeardown("signal-held-bridge");
		console.log(`[rpc-signal-joins-teardown held bridge] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal joins the stdin-end teardown and its bridges' stop waits", async () => {
		const seen = await signalDuringTeardown("stdin-end");
		console.log(`[rpc-signal-joins-teardown stdin end] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);
});
