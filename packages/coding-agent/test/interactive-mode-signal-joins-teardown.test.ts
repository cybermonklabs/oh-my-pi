/**
 * A signal that joins interactive mode's teardown. The keypress exit (`shutdown()`) and the postmortem signal callback
 * share one memoized teardown, so a signal that arrives while the keypress teardown runs awaits it with its reason
 * dropped. The callback first tells the session that the process is ending (`AgentSession.markProcessEnding`), so a
 * completed background result still formatting is kept at once, before postmortem's cleanup deadline can end the
 * teardown. The control is a signal with no keypress teardown before it, whose own dispose keeps the result.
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
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

const MARKER = "SIGNAL-JOINS-TEARDOWN-RESULT";
const JOB_ID = "signal-joins-teardown-job";

describe("InteractiveMode signal joining a keypress teardown", () => {
	let authStorage: AuthStorage;
	let manager: AsyncJobManager;
	let mode: InteractiveMode | undefined;
	let session: AgentSession | undefined;
	let tempDir: TempDir;
	const releases: Array<() => void> = [];

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		// No real terminal I/O: the test reads the session's transcript, not the screen.
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-signal-joins-teardown-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		manager = new AsyncJobManager({});
		// The session's `session_shutdown` handler holds the teardown well past the checks below.
		testSetSessionShutdownHandlerTimeoutMs(30_000);
	});

	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		mode?.stop();
		mode = undefined;
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		await manager.dispose();
		authStorage.close();
		tempDir.removeSync();
		resetSettingsForTest();
		testSetSessionShutdownHandlerTimeoutMs(SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
	});

	/**
	 * Start interactive mode on a session whose job result is still formatting (its artifact allocation held), then
	 * run the mode's postmortem callback with SIGTERM: after a keypress teardown has reached the session's held
	 * `session_shutdown` handler (`keypressFirst`), or alone. Reads what the session kept right after.
	 */
	async function signalDuringTeardown(keypressFirst: boolean) {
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
			settings: Settings.isolated(),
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

		// The mode's own signal callback, taken from its registration rather than run by a real signal.
		const registered: { signal?: Parameters<typeof postmortem.register>[1] } = {};
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			if (id !== "session-teardown") return register(id, callback, options);
			registered.signal = callback;
			return () => {};
		});
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		const interactive = new InteractiveMode(current, "test");
		mode = interactive;
		interactive.ui.requestRender = () => {};
		interactive.ui.terminal.drainInput = async () => {};
		vi.spyOn(interactive.statusLine, "watchBranch").mockImplementation(() => {});
		await interactive.init({ suppressWelcomeIntro: true });
		const signalCallback = registered.signal;
		if (!signalCallback) throw new Error("Expected interactive mode to register its signal teardown");

		manager.register("task", "worker", async () => MARKER + "x".repeat(128_000), { id: JOB_ID, ownerId: "Main" });
		await formatting.promise;
		let closing: Promise<void> | undefined;
		let signalled: Promise<void> | undefined;
		if (keypressFirst) {
			closing = interactive.shutdown();
			await hookEntered.promise;
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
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
		releaseHook.resolve();
		releaseFormat.resolve();
		await Promise.allSettled([closing, signalled]);
		return seen;
	}

	it("control: a signal with no teardown before it keeps the result still formatting at once", async () => {
		const seen = await signalDuringTeardown(false);
		console.log(`[signal-joins-teardown control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal joins a keypress teardown", async () => {
		const seen = await signalDuringTeardown(true);
		console.log(`[signal-joins-teardown] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);
});
