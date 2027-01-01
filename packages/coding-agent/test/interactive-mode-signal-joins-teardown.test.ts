/**
 * A signal that joins interactive mode's teardown. The keypress exit (`shutdown()`) and the postmortem signal callback
 * share one memoized teardown, so a signal that arrives while the keypress teardown runs awaits it with its reason
 * dropped. The callback starts (or joins) that teardown, whose synchronous start marks the session disposing, and then
 * tells the session that the process is ending (`AgentSession.markProcessEnding`), so a completed background result
 * still formatting is kept at once, before postmortem's cleanup deadline can end the teardown. A signal with no
 * keypress teardown before it keeps the result the same way, also while the teardown's draft write holds it before the
 * dispose. The control is a result that a turn delivered before the signal: the fixture sees it written and the
 * signal's dispose runs.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	ExtensionRunner,
	SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	testSetSessionShutdownHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const MARKER = "SIGNAL-JOINS-TEARDOWN-RESULT";
const JOB_ID = "signal-joins-teardown-job";

describe("InteractiveMode signal joining a keypress teardown", () => {
	let harness: ModeHarness | undefined;
	let manager: AsyncJobManager | undefined;
	const releases: Array<() => void> = [];

	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		await harness?.dispose();
		harness = undefined;
		await manager?.dispose();
		manager = undefined;
		testSetSessionShutdownHandlerTimeoutMs(SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
	});

	/**
	 * Start interactive mode on a session with one job, then run the mode's postmortem callback with SIGTERM.
	 * `keypress`: the result is still formatting (its artifact allocation held) and a keypress teardown has reached the
	 * session's held `session_shutdown` handler first. `signal`: the result is still formatting and the signal comes
	 * alone. `signal-held-draft`: as `signal`, but the teardown's draft write holds it before the session's dispose.
	 * `delivered`: a turn delivered the result first, and the signal comes alone. Reads what the session kept while its
	 * teardown is still held.
	 */
	async function signalDuringTeardown(order: "keypress" | "signal" | "signal-held-draft" | "delivered") {
		const jobs = new AsyncJobManager({});
		manager = jobs;
		// The session's `session_shutdown` handler holds the teardown well past the checks below.
		testSetSessionShutdownHandlerTimeoutMs(30_000);
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		releases.push(() => releaseHook.resolve());
		const runtime = new ExtensionRuntime();
		let extension: Extension | undefined;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const h = await createModeHarness({
			sessionManager: dir => SessionManager.inMemory(dir),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: mock.stream },
			setup: async ({ dir, authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
				extension = await loadExtensionFromFactory(
					pi => {
						pi.on("session_shutdown", async () => {
							hookEntered.resolve();
							await releaseHook.promise;
						});
					},
					dir,
					new EventBus(),
					runtime,
					"teardown-holder",
				);
			},
			session: ({ dir, modelRegistry, sessionManager }) => ({
				extensionRunner: new ExtensionRunner(
					extension ? [extension] : [],
					runtime,
					dir,
					sessionManager,
					modelRegistry,
				),
				agentId: "Main",
				asyncJobManager: jobs,
			}),
		});
		harness = h;
		const { session: current, mode: interactive } = h;
		const sessionManager = current.sessionManager;
		const draftHeld = Promise.withResolvers<void>();
		const releaseDraft = Promise.withResolvers<void>();
		releases.push(() => releaseDraft.resolve());
		if (order === "signal-held-draft") {
			const saveDraft = sessionManager.saveDraft.bind(sessionManager);
			vi.spyOn(sessionManager, "saveDraft").mockImplementation(async text => {
				draftHeld.resolve();
				await releaseDraft.promise;
				return saveDraft(text);
			});
		}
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

		// The mode's own signal callback, taken from its registration rather than run by a real signal.
		const registered: { signal?: Parameters<typeof postmortem.register>[1] } = {};
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			if (id !== "session-teardown") return register(id, callback, options);
			registered.signal = callback;
			return () => {};
		});
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		await interactive.init({ suppressWelcomeIntro: true });
		const signalCallback = registered.signal;
		if (!signalCallback) throw new Error("Expected interactive mode to register its signal teardown");

		jobs.register("task", "worker", async () => MARKER + "x".repeat(128_000), { id: JOB_ID, ownerId: "Main" });
		await formatting.promise;
		let closing: Promise<void> | undefined;
		let signalled: Promise<void> | undefined;
		if (order === "keypress") {
			closing = interactive.shutdown();
			await hookEntered.promise;
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
		} else {
			if (order === "delivered") {
				await written.promise;
				await current.waitForIdle();
			}
			signalled = Promise.resolve(signalCallback(postmortem.Reason.SIGTERM));
			if (order === "signal-held-draft") await draftHeld.promise;
			else await hookEntered.promise;
		}
		for (let turn = 0; turn < 20; turn++) await setImmediate();
		// Read while the teardown is still held: postmortem would end it at its deadline.
		const seen = {
			disposing: current.isDisposed,
			kept: [...kept],
			named: named.length,
		};
		releaseHook.resolve();
		releaseDraft.resolve();
		releaseFormat.resolve();
		await Promise.allSettled([closing, signalled]);
		return seen;
	}

	it("control: a result a turn delivered before the signal is in the transcript once when the signal disposes the session", async () => {
		const seen = await signalDuringTeardown("delivered");
		console.log(`[signal-joins-teardown control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [false], named: 0 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal starts the teardown", async () => {
		const seen = await signalDuringTeardown("signal");
		console.log(`[signal-joins-teardown signal alone] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal starts the teardown and its draft write holds it", async () => {
		const seen = await signalDuringTeardown("signal-held-draft");
		console.log(`[signal-joins-teardown held draft] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);

	it("keeps a result still formatting at once when a signal joins a keypress teardown", async () => {
		const seen = await signalDuringTeardown("keypress");
		console.log(`[signal-joins-teardown keypress] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposing: true, kept: [true], named: 1 });
	}, 30_000);
});
