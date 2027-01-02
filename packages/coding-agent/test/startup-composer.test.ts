import { afterEach, beforeEach, describe, expect, it, type Mock, onTestFinished, vi } from "bun:test";
import type { EventEmitter } from "node:events";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import {
	applyStartupComposerPreferences,
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import * as textPrediction from "@oh-my-pi/pi-coding-agent/predict/client";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTaskCrossInstance } from "@oh-my-pi/pi-coding-agent/task/settings";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { getProjectDir, isInteractiveHost, setInteractiveHost, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import type { StartupPreferences } from "../src/modes/interactive/startup-cache";
import type { StatusPrediction } from "../src/modes/interactive/status-prediction";
import { initTheme } from "../src/ui/theme/service";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

import {
	cfgAutocompleteMaxVisible,
	cfgComposerShape,
	cfgComposerTokenRate,
	cfgLoopMode,
	cfgMarketplaceAutoUpdate,
	cfgSpellingAutocomplete,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupQuiet,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
	cfgTuiImeSafeCursor,
	cfgTuiResizeScrollback,
	cfgTuiScreen,
	cfgTuiVimMode,
} from "@oh-my-pi/pi-coding-agent/modes/settings";

let savedInteractiveHost: boolean;
beforeEach(() => {
	savedInteractiveHost = isInteractiveHost();
});

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
	setInteractiveHost(savedInteractiveHost);
});

describe("guarded prepaint shutdown", () => {
	it.each([
		{ key: "Ctrl+C", input: "\x03", code: 130 },
		{ key: "Ctrl+D", input: "\x04", code: 0 },
	])("restores the terminal and exits on $key while an extension is loading", async ({ input, code }) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import * as fs from "node:fs";
				import { withHostGuard, ExtensionExitError } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
				import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
				import { takeStartupComposerLease } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
				import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
				import { register } from "@oh-my-pi/pi-utils/postmortem";
				const term = memoryTerminal({ columns: 80, rows: 24 });
				beginStartupComposer({ driver: term.options, cache: false });
				await takeStartupComposerLease().ready;
				if (!term.options.stdin.isRaw) throw new Error("prepaint did not claim the terminal");
				let cleaned = false;
				register("startup-exit-probe", async () => {
					await Promise.resolve();
					cleaned = true;
				});
				process.on("exit", () => fs.writeSync(1, JSON.stringify({ raw: term.options.stdin.isRaw, cleaned })));
				await withHostGuard(async () => {
					try { process.exit(99); } catch (error) { if (!(error instanceof ExtensionExitError)) throw error; }
					term.feed(${JSON.stringify(input)});
					await Promise.withResolvers<never>().promise;
				});
				throw new Error("startup interrupt did not exit");`,
			],
			{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		const [status, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(status, stderr).toBe(code);
		expect(JSON.parse(stdout)).toEqual({ raw: false, cleaned: true });
	});
});

describe("outer startup collaboration gate", () => {
	it.each(["completes", "fails"] as const)("keeps guest mutations gated until outer startup %s", async result => {
		const originalProject = getProjectDir();
		const originalIsTTY = process.stdin.isTTY;
		resetSettingsForTest();
		await initTheme();
		const project = TempDir.createSync("omp-outer-gate-");
		// Runs when the row ends, also when its setup throws before the try below: back to the original project
		// dir first, since Windows cannot delete the process cwd, then the temp tree.
		onTestFinished(() => {
			setProjectDir(originalProject);
			project.removeSync();
		});
		// Set before the session exists: its in-memory session manager takes the project dir as its cwd, and the
		// mode's mention cache reads that repository's git status, which in the runner's checkout can outlive the file.
		setProjectDir(project.path());
		const testSession = await createTestSession({
			inMemory: true,
			settingsOverrides: {
				"collab.autoStart": "control",
				"collab.relayUrl": "ws://localhost:8788",
				"collab.webUrl": "https://collab.example",
			},
		});
		const activeSettings = await Settings.init({ inMemory: true, cwd: project.path() });
		for (const flag of [cfgStartupCheckUpdate, cfgStartupSetupWizard, cfgStartupShowSplash])
			flag.override(activeSettings, false);
		cfgStartupChangelogMode.override(activeSettings, "hidden");
		cfgMarketplaceAutoUpdate.override(activeSettings, "off");
		// The mesh is not under test: main would join it and start the per-user daemon, which outlives the
		// file's end.
		cfgTaskCrossInstance.override(activeSettings, false);
		installInMemoryRelay();
		const publish = registry.publishCollabHost;
		vi.spyOn(registry, "publishCollabHost").mockImplementation((source, options) =>
			publish(source, { ...options, dir: testSession.tempDir }),
		);
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const enteredReplay = Promise.withResolvers<InteractiveMode>();
		const releaseReplay = Promise.withResolvers<void>();
		const enteredCleanup = Promise.withResolvers<void>();
		const releaseCleanup = Promise.withResolvers<void>();
		const startupFailure = new Error("initial replay failed");
		const finished = new Error("finished observing startup");
		const renderInitialMessages = InteractiveMode.prototype.renderInitialMessages;
		vi.spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function (
			this: InteractiveMode,
			options,
		) {
			await renderInitialMessages.call(this, options);
			enteredReplay.resolve(this);
			await releaseReplay.promise;
			if (result === "fails") throw startupFailure;
		});
		vi.spyOn(InteractiveMode.prototype, "getUserInput").mockRejectedValue(finished);
		type GuestOutcome = "refused" | "prompt" | "abort" | "agent";
		let outcome = Promise.withResolvers<GuestOutcome>();
		vi.spyOn(testSession.session, "prompt").mockResolvedValue(true);
		const prompt = vi.spyOn(testSession.session, "promptCustomMessage").mockImplementation(async () => {
			outcome.resolve("prompt");
			return true;
		});
		const abort = vi.spyOn(testSession.session, "abort").mockImplementation(async () => {
			outcome.resolve("abort");
		});
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(async () => {
			outcome.resolve("agent");
			return testSession.session;
		});
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const authStorage = await AuthStorage.create(path.join(testSession.tempDir, "startup-auth.db"));
		beginStartupComposer({
			driver: memoryTerminal({ columns: 80, rows: 24 }).options,
			version: "test",
			cache: false,
		});
		const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
		const running = runRootCommand(parseArgs(rawArgs), rawArgs, {
			settings: activeSettings,
			discoverAuthStorage: async () => authStorage,
			createAgentSession: async options => {
				if (!options?.preloadedExtensions || !options.eventBus) throw new Error("Missing startup context");
				await options.sessionManager?.close();
				return {
					session: testSession.session,
					setToolUIContext: () => {},
					extensionsResult: options.preloadedExtensions,
					eventBus: options.eventBus,
				};
			},
		}).then(
			() => undefined,
			error => error,
		);
		let mode: InteractiveMode | undefined;
		let writer: CollabSocket | undefined;
		try {
			mode = await Promise.race([
				enteredReplay.promise,
				running.then(error => {
					throw error ?? new Error("startup exited before replay");
				}),
			]);
			await mode.collabController.idle();
			const host = mode.collabHost;
			if (!host) throw new Error("early startup room missing");
			expect(await registry.listCollabHosts({ dir: testSession.tempDir })).toMatchObject([{ access: "control" }]);
			const link = parseCollabLink(host.link);
			if ("error" in link) throw new Error(link.error);
			const welcomed = Promise.withResolvers<boolean>();
			const asked = Promise.withResolvers<number>();
			writer = new CollabSocket({ wsUrl: link.wsUrl, role: "guest", key: await importRoomKey(link.key) });
			writer.onFrame = frame => {
				if (frame.t === "welcome") welcomed.resolve(frame.readOnly === true);
				if (frame.t === "error") outcome.resolve("refused");
				if (frame.t === "ui-request") asked.resolve(frame.request.reqId);
			};
			const guest = writer;
			guest.onOpen = () =>
				guest.send({
					t: "hello",
					proto: COLLAB_PROTO,
					name: "writer",
					writeToken: link.writeToken ? Buffer.from(link.writeToken).toString("base64url") : undefined,
				});
			guest.connect();
			expect(await welcomed.promise).toBe(false);
			const mutations: CollabFrame[] = [
				{ t: "prompt", text: "during replay" },
				{ t: "abort" },
				{ t: "agent-cmd", cmd: "chat", agentId: "startup-agent", text: "during replay" },
			];
			for (const frame of mutations) {
				outcome = Promise.withResolvers<GuestOutcome>();
				guest.send(frame);
				expect(await outcome.promise).toBe("refused");
			}
			expect(prompt).not.toHaveBeenCalled();
			expect(abort).not.toHaveBeenCalled();
			expect(ensureLive).not.toHaveBeenCalled();
			const answer = host.requestGuestUi({ kind: "select", title: "Startup question", options: ["Yes", "No"] });
			if (!answer) throw new Error("startup dialog unavailable");
			guest.send({ t: "ui-response", reqId: await asked.promise, value: "Yes" });
			expect(await answer).toEqual({ kind: "answered", value: "Yes" });

			if (result === "fails") {
				const shutdown = mode.collabController.shutdown.bind(mode.collabController);
				vi.spyOn(mode.collabController, "shutdown").mockImplementation(async reason => {
					enteredCleanup.resolve();
					await releaseCleanup.promise;
					await shutdown(reason);
				});
			}
			releaseReplay.resolve();
			if (result === "fails") {
				await enteredCleanup.promise;
				outcome = Promise.withResolvers<GuestOutcome>();
				guest.send({ t: "prompt", text: "during failure cleanup" });
				expect(await outcome.promise).toBe("refused");
				expect(prompt).not.toHaveBeenCalled();
				releaseCleanup.resolve();
				expect(await running).toBe(startupFailure);
				expect(await registry.listCollabHosts({ dir: testSession.tempDir })).toEqual([]);
			} else {
				expect(await running).toBe(finished);
				outcome = Promise.withResolvers<GuestOutcome>();
				guest.send({ t: "prompt", text: "after startup" });
				expect(await outcome.promise).toBe("prompt");
				expect(prompt).toHaveBeenCalledWith(
					expect.objectContaining({ content: "after startup", attribution: "user" }),
					expect.objectContaining({ streamingBehavior: "steer" }),
				);
			}
		} finally {
			releaseReplay.resolve();
			releaseCleanup.resolve();
			await running;
			writer?.close();
			await mode?.collabController.shutdown("test cleanup");
			mode?.stop();
			stopPendingStartupComposer();
			vi.restoreAllMocks();
			uninstallInMemoryRelay();
			authStorage.close();
			await testSession.cleanup();
			resetSettingsForTest();
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		}
	});
});

describe("startup prepaint frame", () => {
	let settings: Settings;
	let config: StartupPreferences;
	let term: ModeTerminal;
	let exit: Mock<(code: number) => void>;
	let cleanup: (() => Promise<void>) | undefined;
	let mode: InteractiveMode | undefined;
	let project: TempDir;
	let originalProject: string;

	beforeEach(async () => {
		resetSettingsForTest();
		initTheme();
		// A project of the test's own: the session, its composer's git mentions and the status line read the project
		// directory, which is otherwise the runner's checkout, where a `git status` still running at the file's end
		// outlives it.
		originalProject = getProjectDir();
		project = TempDir.createSync("omp-prepaint-");
		setProjectDir(project.path());
		settings = await Settings.init({ inMemory: true, cwd: project.path() });
		config = {
			quiet: cfgStartupQuiet.get(settings),
			composerShape: cfgComposerShape.get(settings),
			resizeScrollback: cfgTuiResizeScrollback.get(settings),
			autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settings),
			vim: cfgTuiVimMode.get(settings),
			imeSafeCursor: cfgTuiImeSafeCursor.get(settings),
			screen: cfgTuiScreen.get(settings),
		};
	});

	afterEach(async () => {
		try {
			stopPendingStartupComposer();
			mode?.stop();
			await mode?.shell.stop();
			mode = undefined;
			await cleanup?.();
			cleanup = undefined;
			vi.restoreAllMocks();
			term?.dispose();
			resetSettingsForTest();
		} finally {
			// setProjectDir chdir'd into the project; Windows cannot delete the process cwd.
			setProjectDir(originalProject);
			project.removeSync();
		}
	});

	/** Start the prepaint frame on an in-memory terminal (`columns`×`rows`) and take its lease. */
	async function prepaint(
		options: {
			columns?: number;
			rows?: number;
			version?: string;
			preferences?: Partial<StartupPreferences>;
			status?: StatusPrediction;
			/** Answer the TSP hello: the frame renders natively, as under Tern. */
			tern?: boolean;
		} = {},
	): Promise<ComposerLease> {
		term = createModeTerminal({ columns: options.columns ?? 100, rows: options.rows ?? 32 });
		exit = vi.fn();
		beginStartupComposer({
			driver: options.tern ? { ...term.memory.options, env: { PI_TUI_NATIVE: "1" } } : term.memory.options,
			version: options.version ?? "test",
			cache: false,
			exit,
			preferences: { ...config, ...options.preferences },
			...(options.status ? { status: options.status } : {}),
		});
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no prepaint lease");
		if (options.tern) term.feed('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		await lease.ready;
		await term.settle();
		return lease;
	}

	async function adopt(lease: ComposerLease, options: Parameters<typeof createTestSession>[0] = {}, version = "test") {
		const fixture = await createTestSession({ inMemory: true, ...options });
		cleanup = fixture.cleanup;
		mode = new InteractiveMode(fixture.session, version, undefined, undefined, undefined, undefined, lease.frame);
		lease.adopt();
		return { ...fixture, mode };
	}

	const screen = (): string => term.screen().join("\n");

	it("holds Enter until adoption and keeps the live draft and terminal while applying final preferences", async () => {
		const lease = await prepaint();
		const startupHost = lease.frame.shell.host;
		term.type("alpha");
		term.press("enter");
		await term.waitFor(() => lease.frame.composer.text() === "alpha");
		await term.settle();
		expect(lease.frame.composer.text()).toBe("alpha");
		term.type(" ");
		term.paste("one\ntwo");
		term.type(" omega");
		term.press("left");
		await term.settle();
		expect(lease.frame.composer.text()).toBe("alpha ");

		const expectedDraft = "alpha one\ntwo omega";
		const expectedCursor = expectedDraft.length - 1;
		initTheme({ symbolPreset: "ascii" });
		cfgComposerShape.set(settings, "box");
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(KeybindingsManager.inMemory({ "app.clear": "ctrl+x" }));
		const { mode } = await adopt(lease, { settingsOverrides: { symbolPreset: "ascii", "tui.motion": "none" } });
		const pasteEnable = "\x1b[?5522h";
		expect(term.memory.output.join("")).not.toContain(pasteEnable);
		expect(mode.composer).toBe(lease.frame.composer);
		await mode.init({ suppressWelcomeIntro: true });

		expect(mode.shell.host).toBe(startupHost);
		expect(term.memory.output.join("").split(pasteEnable)).toHaveLength(2);
		expect(lease.frame.spinnerInterval.peek()).toBe(0);
		expect(lease.frame.reduceMotion.peek()).toBe(true);
		expect(mode.composer.expandedText()).toBe(expectedDraft);
		expect(mode.composer.cursor()).toBe(expectedCursor);
		// The box shape in the ascii preset.
		await term.waitFor(rows => rows.some(row => row.trimStart().startsWith("+")));
		expect(screen()).not.toContain("╭");

		term.press("ctrl+c");
		await term.settle();
		expect(mode.composer.expandedText()).toBe(expectedDraft);
		term.press("ctrl+x");
		await term.waitFor(() => mode!.composer.text() === "");
		term.type("ready");
		await term.waitFor(() => mode!.composer.text() === "ready");

		const submitted = mode.getUserInput();
		term.press("enter");
		expect(await submitted).toEqual(expect.objectContaining({ text: "ready" }));
		expect(mode.composer.text()).toBe("");
	});

	it("keeps submit gated during initialization, then dispatches with steer", async () => {
		const lease = await prepaint();
		const { mode, session } = await adopt(lease);
		const enteredInit = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		vi.spyOn(mode, "refreshSlashCommandState").mockImplementation(async () => {
			enteredInit.resolve();
			await releaseInit.promise;
		});
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		try {
			const initializing = mode.init({ suppressWelcomeIntro: true });
			await enteredInit.promise;
			term.type("alpha");
			term.press("enter");
			await term.waitFor(() => mode.composer.text() === "alpha");
			await term.settle();
			expect(prompt).not.toHaveBeenCalled();

			releaseInit.resolve();
			await initializing;
			// Init wired the submit pipeline and lifted the gate: an Enter before
			// the input loop's first getUserInput dispatches directly with steer
			// instead of being silently dropped.
			term.press("enter");
			await term.waitFor(() => prompt.mock.calls.length > 0);
			expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");
		} finally {
			releaseInit.resolve();
		}
	});

	/** Type `text` and press Enter in the prepaint frame, before the interactive mode exists. */
	async function enterEarly(lease: ComposerLease, text = "alpha", after: () => void = () => {}): Promise<void> {
		term.type(text);
		term.press("enter");
		after();
		await term.waitFor(() => lease.frame.composer.text() !== "");
		await term.settle();
	}

	/** Answer a fresh input wait with a new Enter: a second send of the held draft would answer it first. */
	async function nextInputIs(mode: InteractiveMode, text: string): Promise<void> {
		const next = mode.getUserInput();
		term.type(text);
		term.press("enter");
		expect(await next).toEqual(expect.objectContaining({ text }));
	}

	it("sends an Enter pressed before the gate opens once, when the mode first asks for input", async () => {
		const lease = await prepaint();
		await enterEarly(lease);
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		await mode.init({ suppressWelcomeIntro: true });
		// The start's own questions and turns come first; until then the draft stays, as a quit would save it.
		expect(mode.composer.text()).toBe("alpha");

		expect(await mode.getUserInput()).toEqual(expect.objectContaining({ text: "alpha" }));
		expect(mode.composer.text()).toBe("");
		await nextInputIs(mode, "beta");
		expect(prompt).not.toHaveBeenCalled();
	});

	it("sends two Enters pressed before the gate opens once", async () => {
		const lease = await prepaint();
		await enterEarly(lease, "alpha", () => term.press("enter"));
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		await mode.init({ suppressWelcomeIntro: true });
		expect(await mode.getUserInput()).toEqual(expect.objectContaining({ text: "alpha" }));
		await nextInputIs(mode, "beta");
		expect(prompt).not.toHaveBeenCalled();
	});

	it("cancels a held Enter on a later key, even when the draft comes back the same", async () => {
		const lease = await prepaint();
		await enterEarly(lease, "alpha", () => {
			term.type("x");
			term.press("backspace");
		});
		expect(lease.frame.composer.text()).toBe("alpha");
		const { mode } = await adopt(lease);
		await mode.init({ suppressWelcomeIntro: true });
		const submitted = mode.getUserInput();
		// A sent draft clears at once; a cancelled one stays until the person presses Enter again.
		expect(mode.composer.text()).toBe("alpha");
		term.press("enter");
		expect(await submitted).toEqual(expect.objectContaining({ text: "alpha" }));
	});

	it("sends the edited draft when an edit is followed by another Enter", async () => {
		const lease = await prepaint();
		await enterEarly(lease, "alpha", () => {
			term.type("!");
			term.press("enter");
		});
		const { mode } = await adopt(lease);
		await mode.init({ suppressWelcomeIntro: true });
		expect(await mode.getUserInput()).toEqual(expect.objectContaining({ text: "alpha!" }));
	});

	it("lets a second Enter after the gate opens send the held draft, once", async () => {
		const lease = await prepaint();
		await enterEarly(lease);
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		await mode.init({ suppressWelcomeIntro: true });
		term.press("enter");
		await term.waitFor(() => prompt.mock.calls.length > 0);
		expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
		await nextInputIs(mode, "beta");
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("sends a held Enter once, as a steer, when a turn already runs at the first input wait", async () => {
		const lease = await prepaint();
		await enterEarly(lease);
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		await mode.init({ suppressWelcomeIntro: true });
		Object.defineProperty(session, "isStreaming", { get: () => true, configurable: true });
		void mode.getUserInput();
		await term.waitFor(() => prompt.mock.calls.length > 0);
		await term.settle();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
	});

	it("does not send a held Enter once the restored draft changed the text it was pressed on", async () => {
		const lease = await prepaint();
		await enterEarly(lease);
		const { mode, session } = await adopt(lease);
		// The in-memory session keeps no draft file: hand init the draft the last session left.
		vi.spyOn(session.sessionManager, "consumeDraft").mockResolvedValue("restored draft");
		await mode.init({ suppressWelcomeIntro: true });
		const draft = mode.composer.text();
		expect(draft).toContain("restored draft");
		expect(draft).toContain("alpha");
		void mode.getUserInput();
		expect(mode.composer.text()).toBe(draft);
	});

	it("never holds an Enter on a draft only code put there", async () => {
		const lease = await prepaint();
		const { mode } = await adopt(lease);
		mode.composer.setText("set by code");
		term.press("enter");
		await term.settle();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		expect(mode.composer.text()).toBe("set by code");
	});

	it("dims the draft while an Enter waits, and not after another key or after the send", async () => {
		const lease = await prepaint();
		/** Whether the composer draws `text` dim (undefined when it is not on screen). */
		const dimAt = (text: string): boolean | undefined => {
			const rows = term.screen();
			const row = rows.findLastIndex(line => line.includes(text));
			return row === -1 ? undefined : term.engine.cell(rows[row]!.indexOf(text), row)?.dim;
		};
		term.type("zebra");
		await term.waitFor(() => dimAt("zebra") !== undefined);
		expect(dimAt("zebra")).toBe(false);
		term.press("enter");
		await term.waitFor(() => dimAt("zebra") === true);
		term.type("!");
		await term.waitFor(() => dimAt("zebra!") !== undefined);
		expect(dimAt("zebra!")).toBe(false);
		term.press("enter");
		await term.waitFor(() => dimAt("zebra!") === true);

		const { mode } = await adopt(lease);
		await mode.init({ suppressWelcomeIntro: true });
		expect(await mode.getUserInput()).toEqual(expect.objectContaining({ text: "zebra!" }));
		term.type("quail");
		await term.waitFor(() => dimAt("quail") !== undefined);
		expect(dimAt("quail")).toBe(false);
	});

	it("accepts input while the initial CLI prompt's first turn is still running", async () => {
		const lease = await prepaint();
		const { mode, session } = await adopt(lease);
		const turn = Promise.withResolvers<boolean>();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		await mode.init({ suppressWelcomeIntro: true });

		// The `omp "prompt"` launch shape: the CLI message is dispatched after
		// init and its first turn is still in flight when the user types. The
		// input loop has not reached getUserInput yet.
		prompt.mockReturnValueOnce(turn.promise);
		const initialTurn = session.prompt("count to 25", { streamingBehavior: "steer" });

		term.type("also add tests");
		term.press("enter");
		await term.waitFor(() => prompt.mock.calls.length >= 2);
		expect(prompt).toHaveBeenCalledWith("also add tests", expect.objectContaining({ streamingBehavior: "steer" }));
		expect(mode.composer.text()).toBe("");

		turn.resolve(true);
		await initialTurn;
	});

	it("stops an unadopted prepaint frame on dispose, and leaves an adopted one running", async () => {
		const abandoned = await prepaint();
		abandoned.dispose();
		abandoned.dispose();
		await term.waitFor(() => abandoned.frame.shell.host === undefined);
		term.dispose();

		const adopted = await prepaint();
		adopted.adopt();
		adopted.dispose();
		await term.settle();
		expect(adopted.frame.shell.host).toBeDefined();
		await adopted.frame.shell.stop();
	});

	it("bounds a tall startup draft after adoption in a short terminal", async () => {
		const lease = await prepaint({ columns: 80, rows: 8 });
		lease.frame.composer.setText(Array.from({ length: 18 }, (_, index) => `line-${index}`).join("\n"));
		await term.waitFor(() => lease.frame.composer.text().includes("line-17"));
		const draft = lease.frame.composer.expandedText();
		const { mode } = await adopt(lease);

		await mode.init({ suppressWelcomeIntro: true });
		await term.settle();
		expect(mode.composer.expandedText()).toBe(draft);
		expect(draft.split("\n")).toHaveLength(18);
		const visible = term.screen().filter(row => row.includes("line-"));
		expect(visible.length).toBeGreaterThan(0);
		expect(visible.length).toBeLessThanOrEqual(4);
		expect(screen()).not.toContain("Starting OMP");
	});

	it("clears a startup draft on Ctrl+C, then exits on the next before the mode takes over", async () => {
		const lease = await prepaint();
		term.type("draft");
		await term.waitFor(() => lease.frame.composer.text() === "draft");
		term.press("ctrl+c");
		await term.waitFor(() => lease.frame.composer.text() === "");
		term.feed("\x1b[99;5:3u"); // Kitty key-up is not a second Ctrl+C.
		await term.settle();
		expect(exit).not.toHaveBeenCalled();
		term.press("ctrl+c");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(130);
	});

	it("forward-deletes a startup draft before interactive keybindings load, exiting once it is empty", async () => {
		const lease = await prepaint();
		term.type("draft");
		term.press("left"); // so Ctrl+D has a character ahead of the cursor
		term.press("ctrl+d");
		await term.waitFor(() => lease.frame.composer.text() === "draf");
		expect(exit).not.toHaveBeenCalled();

		for (let i = 0; i < 4; i++) term.press("backspace");
		await term.waitFor(() => lease.frame.composer.text() === "");
		term.press("ctrl+d");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("keeps the emergency exit live after adoption until interactive handlers replace it", async () => {
		const lease = await prepaint();
		await adopt(lease);
		// InputController.setupKeyHandlers() has not run yet; a stalled startup must
		// still honor Ctrl+D so a raw-mode user can abort.
		term.press("ctrl+d");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("adopted welcome survives handoff with authoritative data", async () => {
		// The prepaint's speculative version; InteractiveMode's is authoritative.
		const lease = await prepaint({ columns: 80, rows: 32, version: "9.9.8", preferences: { quiet: false } });
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.8")));
		expect(screen()).not.toContain("Starting OMP");
		const prepaintComposerRow = term.screen().findLastIndex(row => row.trim() !== "");
		lease.frame.welcome.version.set("9.9.8-predicted");
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.8-predicted")));
		expect(term.screen().findLastIndex(row => row.trim() !== "")).toBe(prepaintComposerRow);

		term.type("draft message");
		await term.waitFor(() => lease.frame.composer.text() === "draft message");
		const { mode } = await adopt(lease, {}, "9.9.9");

		term.type(" between");
		await term.waitFor(() => mode.composer.text() === "draft message between");
		await mode.init({ suppressWelcomeIntro: true });
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));
		await term.settle();

		expect(mode.composer.expandedText()).toBe("draft message between");
		const output = screen();
		expect(output).not.toContain("v9.9.8");
		expect((output.match(/v9\.9\.9/g) || []).length).toBe(1);
		expect(term.screen().findLastIndex(row => row.trim() !== "")).toBe(prepaintComposerRow);
	});

	it.each([false, true])("hands the predicted status bar to the live session (Tern=%s)", async tern => {
		if (tern) cfgComposerTokenRate.set(settings, true);
		const lease = await prepaint({
			tern,
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					thinkingLevel: "high",
					usingSubscription: false,
					autoCompact: true,
					context: { tokens: 6_000, window: 200_000, percent: 3 },
				},
			},
		});
		if (tern) expect(lease.frame.shell.native()).toBe(true);
		else await term.waitFor(rows => rows.some(row => row.includes("Prophet 9")));
		const { mode } = await adopt(lease);
		await mode.init({ suppressWelcomeIntro: true });
		if (!tern) await term.waitFor(rows => !rows.some(row => row.includes("Prophet 9")));
	});

	it("keeps the predicted context on the meter until the session reads its own", async () => {
		const context = { tokens: 8_000, window: 200_000, percent: 4 };
		const lease = await prepaint({
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					usingSubscription: false,
					autoCompact: true,
					context,
				},
			},
		});
		const { mode, session } = await adopt(lease);
		expect(mode.statusLine.facts().context).toEqual(context);

		mode.statusLine.finishStartup();
		expect(mode.statusLine.facts().context.tokens).toBe(session.getContextUsage()?.tokens ?? 0);
		expect(mode.statusLine.facts().context.tokens).not.toBe(context.tokens);
	});

	it("preferences feed applies quiet mode", async () => {
		// Settings resolve while the prepaint is still the startup owner (before any lease is taken).
		term = createModeTerminal({ columns: 80, rows: 32 });
		beginStartupComposer({
			driver: term.memory.options,
			version: "9.9.9",
			cache: false,
			preferences: { ...config, quiet: false },
		});
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));

		applyStartupComposerPreferences({ ...config, quiet: true, composerShape: "box", theme: {} });
		await term.waitFor(rows => !rows.some(row => row.includes("v9.9.9")));

		term.type("still editable");
		await term.waitFor(rows => rows.some(row => row.includes("still editable")));
	});

	it("starts a fullscreen session on the alternate screen without erasing the shell's scrollback", async () => {
		const lease = await prepaint({ columns: 80, rows: 24, preferences: { screen: "fullscreen" } });
		expect(term.engine.isMainScreen).toBe(false);
		expect(term.memory.output.join("")).not.toContain("\x1b[3J");
		await lease.frame.shell.stop();
		expect(term.engine.isMainScreen).toBe(true);
	});

	it("switches a prepaint started from a stale cached screen mode to the resolved one", async () => {
		term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: term.memory.options, version: "test", cache: false, preferences: config });
		await term.waitFor(rows => rows.length > 0);
		expect(term.engine.isMainScreen).toBe(true);
		applyStartupComposerPreferences({ ...config, screen: "fullscreen", theme: {} });
		await term.waitFor(() => !term.engine.isMainScreen);
	});

	// A second ED3 during replay archives the old welcome into conhost scrollback (#9597).
	it.each([false, true])("clears native history only once on cold launch (resuming=%s)", async resuming => {
		const lease = await prepaint({ rows: 30, version: "18.0.4" });
		const { mode, sessionManager } = await adopt(lease, {}, "18.0.4");
		if (resuming) {
			sessionManager.appendMessage(userMsg("resume marker question"));
			sessionManager.appendMessage(assistantMsg("resume marker answer"));
		}
		await mode.init({ suppressWelcomeIntro: resuming, clearInitialTerminalHistory: true });
		await mode.renderInitialMessages({ preserveExistingChat: true });
		if (resuming) await term.waitFor(() => term.text().includes("resume marker answer"));
		await term.settle();
		expect(term.memory.output.join("").split("\x1b[3J")).toHaveLength(2);
		expect(
			term
				.text()
				.split("\n")
				.filter(line => line.includes("18.0.4")),
		).toHaveLength(1);
	});
});

describe("early Enter without a prepaint frame, as on --resume", () => {
	let h: ModeHarness | undefined;

	afterEach(async () => {
		await h?.dispose();
		h = undefined;
	});

	it("sends an Enter pressed while init runs once, when the mode first asks for input", async () => {
		h = await createModeHarness({ startTerminal: true });
		const { mode, term } = h;
		const enteredInit = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		vi.spyOn(mode, "refreshSlashCommandState").mockImplementation(async () => {
			enteredInit.resolve();
			await releaseInit.promise;
		});
		const initializing = mode.init({ suppressWelcomeIntro: true });
		await enteredInit.promise;
		term.type("alpha");
		term.press("enter");
		await term.waitFor(() => mode.composer.text() === "alpha");
		await term.settle();
		releaseInit.resolve();
		await initializing;
		expect(mode.composer.text()).toBe("alpha");

		expect(await mode.getUserInput()).toEqual(expect.objectContaining({ text: "alpha" }));
		expect(mode.composer.text()).toBe("");
	});

	it("asks no word predictor while a word is typed", async () => {
		// The word predictor runs in the per-user daemon, which outlives the test file; it is not under test. The mode's
		// provider asks for a backend on each render of a word unless completion is off, whatever the predictor holds.
		const backend = vi.spyOn(textPrediction, "textPredictionBackend");
		h = await createModeHarness({ startTerminal: true });
		const { mode, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		term.type("alpha");
		await term.waitFor(() => mode.composer.text() === "alpha");
		await term.settle();
		expect(backend).not.toHaveBeenCalled();
	});

	it("asks no word predictor while a word is typed, also over settings the test passes in", async () => {
		const backend = vi.spyOn(textPrediction, "textPredictionBackend");
		h = await createModeHarness({ startTerminal: true, session: () => ({ settings: Settings.isolated() }) });
		const { mode, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		term.type("alpha");
		await term.waitFor(() => mode.composer.text() === "alpha");
		await term.settle();
		expect(backend).not.toHaveBeenCalled();
	});

	it("leaves settings the test passes in as they were", async () => {
		const overridden = Settings.isolated();
		cfgSpellingAutocomplete.override(overridden, "ngram");
		const pinned = Settings.isolated();
		cfgSpellingAutocomplete.pinDefault(pinned);
		const unset = Settings.isolated({ "spelling.autocomplete": null });
		for (const settings of [overridden, pinned, unset, Settings.isolated()]) {
			const state = () => ({
				own: settings.ownOverrideValue(cfgSpellingAutocomplete),
				runtime: settings.hasRuntimeOverride(cfgSpellingAutocomplete),
				value: cfgSpellingAutocomplete.get(settings),
			});
			const before = state();
			h = await createModeHarness({ startTerminal: true, session: () => ({ settings }) });
			await h.mode.init({ suppressWelcomeIntro: true });
			expect(cfgSpellingAutocomplete.get(h.session.settings)).toBe("off");
			expect(state()).toEqual(before);
			await h.dispose();
			h = undefined;
			expect(state()).toEqual(before);
		}
	});

	/**
	 * Hand `data` to omp as its first read when it takes the keyboard: a line typed in line mode, whose
	 * Enter the tty turned into LF, waits in the kernel until then.
	 */
	function typedBeforeRawMode(term: ModeTerminal, data: string): void {
		// The memory terminal answers a write's cursor query after all its DA1 queries, so the emoji
		// probe's report lands after the probe closed and decodes as F3, a key that cancels a held Enter.
		// A terminal answers in order; here the probe simply gets no report.
		const sink = term.memory.options.sink as { write(data: string): void };
		const write = sink.write.bind(sink);
		vi.spyOn(sink, "write").mockImplementation(out => write(out.replaceAll("\x1b[6n", "")));
		const stdin = term.memory.options.stdin as unknown as EventEmitter;
		const on = stdin.on.bind(stdin);
		let delivered = false;
		vi.spyOn(stdin, "on").mockImplementation((event, listener) => {
			on(event, listener);
			if (event === "data" && !delivered) {
				delivered = true;
				queueMicrotask(() => listener(Buffer.from(data)));
			}
			return stdin;
		});
	}

	/** Answer a fresh input wait with a new Enter: an earlier send still pending would answer it first. */
	async function nextInputIs(mode: InteractiveMode, term: ModeTerminal, text: string): Promise<void> {
		const next = mode.getUserInput();
		term.type(text);
		term.press("enter");
		expect(await next).toEqual(expect.objectContaining({ text }));
	}

	/**
	 * Hold init after omp took the keyboard (its hooks come next) until `landed` holds: the keys of the
	 * first read arrive while the start still runs, as they do live, not after a fast test init ended.
	 */
	async function initOnceLanded(mode: InteractiveMode, landed: () => boolean): Promise<void> {
		const release = Promise.withResolvers<void>();
		const hooks = mode.initHooksAndCustomTools.bind(mode);
		vi.spyOn(mode, "initHooksAndCustomTools").mockImplementation(async () => {
			await release.promise;
			return hooks();
		});
		const initializing = mode.init({ suppressWelcomeIntro: true });
		try {
			await h!.term.waitFor(landed);
		} finally {
			release.resolve();
		}
		await initializing;
	}

	it("sends a line typed before raw mode once, when the mode first asks for input", async () => {
		h = await createModeHarness();
		const { mode, term } = h;
		typedBeforeRawMode(term, "alpha\n");
		await initOnceLanded(mode, () => mode.composer.text().startsWith("alpha"));
		expect(mode.composer.text()).toBe("alpha");
		expect(await mode.getUserInput()).toEqual(expect.objectContaining({ text: "alpha" }));
		await nextInputIs(mode, term, "beta");
	});

	it("keeps several lines typed before raw mode as the draft and sends nothing", async () => {
		h = await createModeHarness();
		const { mode, term } = h;
		typedBeforeRawMode(term, "one\ntwo\n");
		await initOnceLanded(mode, () => mode.composer.text().startsWith("one\ntwo"));
		expect(mode.composer.text()).toBe("one\ntwo\n");
		void mode.getUserInput();
		expect(mode.composer.text()).toBe("one\ntwo\n");
	});

	it("does nothing with a lone LF typed before raw mode", async () => {
		h = await createModeHarness();
		const { mode, term } = h;
		typedBeforeRawMode(term, "\n");
		const submit = vi.spyOn(mode.composer, "submit");
		await initOnceLanded(mode, () => submit.mock.calls.length > 0 || mode.composer.text() !== "");
		expect(mode.composer.text()).toBe("");
		await nextInputIs(mode, term, "beta");
	});

	/** Type `text` and press Enter before init: the closed gate holds that Enter. */
	async function holdEarly(text = "alpha"): Promise<void> {
		h!.term.type(text);
		h!.term.press("enter");
		await h!.term.waitFor(() => h!.mode.composer.text() === text);
		await h!.term.settle();
	}

	/** Whether the composer draws `text` dim (undefined when it is not on screen). */
	function dimAt(text: string): boolean | undefined {
		const rows = h!.term.screen();
		const row = rows.findLastIndex(line => line.includes(text));
		return row === -1 ? undefined : h!.term.engine.cell(rows[row]!.indexOf(text), row)?.dim;
	}

	it("drops a held Enter and keeps the draft when another agent's view has focus at the first wait", async () => {
		h = await createModeHarness({ startTerminal: true });
		const { mode } = h;
		const child = new AgentSession({
			agent: new Agent({ initialState: { model: h.model, systemPrompt: ["Other"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(h.dir),
			settings: h.session.settings,
			modelRegistry: h.modelRegistry,
		});
		try {
			vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(child);
			const otherPrompt = vi.spyOn(child, "prompt").mockResolvedValue(true);
			await holdEarly();
			await mode.init({ suppressWelcomeIntro: true });
			await mode.focusAgentSession("other-agent");
			void mode.getUserInput();
			await mode.waitForSubmissionDispatches();
			expect(otherPrompt).not.toHaveBeenCalled();
			expect(mode.composer.text()).toBe("alpha");
			await h.term.settle();
			expect(dimAt("alpha")).toBe(false);
		} finally {
			await child.dispose();
		}
	});

	it("drops a held Enter when a picker has the keys at the first wait, and never sends it later", async () => {
		h = await createModeHarness({ startTerminal: true });
		const { mode, term } = h;
		await holdEarly();
		await mode.init({ suppressWelcomeIntro: true });
		const pick = mode.showHookSelector("Choose", ["one", "two"]);
		await term.waitFor(() => mode.hookSelector !== undefined && mode.shell.focused() !== mode.composer.field);
		const submit = vi.spyOn(mode.composer, "submit");
		const first = mode.getUserInput();
		expect(submit).not.toHaveBeenCalled();
		term.press("escape");
		await pick;
		await term.settle();
		expect(dimAt("alpha")).toBe(false);
		expect(submit).not.toHaveBeenCalled();
		// The draft stays for the person's own Enter.
		term.press("enter");
		expect(await first).toEqual(expect.objectContaining({ text: "alpha" }));
		expect(submit).toHaveBeenCalledTimes(1);
	});

	it.each(["loop", "goal"] as const)(
		"schedules no %s continuation at the first wait that sends a held Enter",
		async kind => {
			h = await createModeHarness({ startTerminal: true });
			const { mode, session } = h;
			await holdEarly();
			await mode.init({ suppressWelcomeIntro: true });
			const automatic = `scheduled ${kind} body`;
			if (kind === "loop") {
				cfgLoopMode.set(settings, "prompt");
				mode.loopModeEnabled = true;
				mode.loopPrompt = automatic;
			} else {
				mode.goalModeEnabled = true;
				const now = Date.now();
				vi.spyOn(session, "getGoalModeState").mockReturnValue({
					enabled: true,
					mode: "active",
					goal: {
						id: "early-enter-goal",
						objective: "Answer the held prompt",
						status: "active",
						tokensUsed: 0,
						timeUsedSeconds: 0,
						createdAt: now,
						updatedAt: now,
					},
				});
				vi.spyOn(session.goalRuntime, "buildContinuationPrompt").mockReturnValue(automatic);
			}
			// The held prompt waits in a slow submission step while the continuation timers would run.
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
			Object.defineProperty(session, "hasPendingDeferredExtensions", { value: true, configurable: true });
			vi.spyOn(session, "loadDeferredExtensions").mockImplementation(async () => {
				entered.resolve();
				await release.promise;
			});
			vi.useFakeTimers();
			let first: Promise<{ text: string }>;
			try {
				first = mode.getUserInput();
				await entered.promise;
				vi.advanceTimersByTime(5000);
			} finally {
				vi.useRealTimers();
				release.resolve();
			}
			expect(await first).toEqual(expect.objectContaining({ text: "alpha" }));
			expect(prompt).not.toHaveBeenCalled();
		},
	);

	it("sends a held Enter on text from the raw clipboard paste", async () => {
		h = await createModeHarness({ startTerminal: true });
		const { mode, term } = h;
		const controller = new InputController(mode, {
			readText: async () => "clipboard text",
			readImage: async () => null,
			isTerminalLocal: () => true,
		});
		await controller.handleClipboardTextRawPaste();
		term.press("enter");
		await term.settle();
		await mode.init({ suppressWelcomeIntro: true });
		const first = mode.getUserInput();
		// A sent draft clears at once.
		expect(mode.composer.text()).toBe("");
		expect(await first).toEqual(expect.objectContaining({ text: "clipboard text" }));
	});

	it("holds no Enter on a draft code put there when only the caret moved", async () => {
		h = await createModeHarness({ startTerminal: true });
		const { mode, term } = h;
		mode.composer.setText("only from code");
		term.press("left");
		await term.waitFor(() => mode.composer.cursor() === "only from code".length - 1);
		term.press("enter");
		await term.settle();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		expect(mode.composer.text()).toBe("only from code");
	});

	it("keeps a literal LF, as the first read after the start, a line break in a restored draft", async () => {
		h = await createModeHarness();
		const { mode, term } = h;
		// No probe replies: the LF is the terminal's first read, and it comes after init.
		const sink = term.memory.options.sink as { write(data: string): void };
		const write = sink.write.bind(sink);
		vi.spyOn(sink, "write").mockImplementation(out => write(out.replaceAll("\x1b[c", "").replaceAll("\x1b[6n", "")));
		vi.spyOn(h.session.sessionManager, "consumeDraft").mockResolvedValue("restored only");
		await mode.init({ suppressWelcomeIntro: true });
		expect(mode.composer.text()).toBe("restored only");
		const submit = vi.spyOn(mode.composer, "submit");
		void mode.getUserInput();
		term.feed("\n");
		await term.waitFor(() => mode.composer.text() !== "restored only");
		expect(mode.composer.text()).toBe("restored only\n");
		expect(submit).not.toHaveBeenCalled();
	});
});
