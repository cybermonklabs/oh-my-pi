/**
 * A signal that joins RPC mode's stdin-end teardown. Input ending disposes the session (`disposeAndExit`); a signal
 * then runs the mode's postmortem callback, which stops the mode's bridges (the live call, the `/btw` checkpoints)
 * before its own `session.dispose({ reason })` joins the running one. A `/btw` checkpoint that could not be saved is
 * retried on every close, against a store that may be slow, so that stop can outlast postmortem's cleanup deadline.
 * The callback therefore first tells the session that the process is ending (`AgentSession.markProcessEnding`), so a
 * completed background result still formatting is kept at once. The control is a signal with no stdin end before
 * it, whose own dispose keeps the result.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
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

	beforeAll(() => {
		notifications = process.env.PI_NOTIFICATIONS;
	});

	beforeEach(async () => {
		// The mode's frames go to stdout: the test reads the session's transcript, not the frames.
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-rpc-signal-joins-teardown-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		manager = new AsyncJobManager({});
		// The session's `session_shutdown` handler holds the teardown well past the checks below.
		testSetSessionShutdownHandlerTimeoutMs(30_000);
	});

	afterEach(async () => {
		for (const release of releases.splice(0)) release();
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
	});

	/**
	 * Run RPC mode on a session whose job result is still formatting (its artifact allocation held), then run the
	 * mode's postmortem callback with SIGTERM: after input ended and its dispose reached the session's held
	 * `session_shutdown` handler, with the callback's `/btw` close held as a retried checkpoint holds it
	 * (`stdinEndFirst`), or alone. Reads what the session kept right after.
	 */
	async function signalDuringTeardown(stdinEndFirst: boolean) {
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
		const current = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			agentId: "Main",
			asyncJobManager: manager,
		});
		session = current;
		const kept: boolean[] = [];
		const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
		vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation(
			(...args: Parameters<SessionManager["appendCustomMessageEntry"]>) => {
				const text = JSON.stringify(args[1]);
				if (text.includes(MARKER)) kept.push(text.includes("Full output not saved"));
				return append(...args);
			},
		);
		const formatting = Promise.withResolvers<void>();
		const releaseFormat = Promise.withResolvers<void>();
		releases.push(() => releaseFormat.resolve());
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
		const callbackCloseHeld = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		releases.push(() => releaseClose.resolve());
		const close = RpcBtwController.prototype.close;
		vi.spyOn(RpcBtwController.prototype, "close").mockImplementation(async function (this: RpcBtwController) {
			if (stdinEndFirst && current.isDisposed) {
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
		// The mode ends the process once its teardown is over: here it stays up.
		vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(() => new Promise<never>(() => {}));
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
		if (stdinEndFirst) {
			endInput?.();
			await hookEntered.promise;
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
			await callbackCloseHeld.promise;
		} else {
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
			await hookEntered.promise;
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

	it("control: a signal with no stdin end before it keeps the result still formatting at once", async () => {
		const seen = await signalDuringTeardown(false);
		console.log(`[rpc-signal-joins-teardown control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal joins the stdin-end teardown and its bridges' stop waits", async () => {
		const seen = await signalDuringTeardown(true);
		console.log(`[rpc-signal-joins-teardown] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);
});
