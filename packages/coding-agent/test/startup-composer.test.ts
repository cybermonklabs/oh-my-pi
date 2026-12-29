import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { toExtensionPathEntry } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import * as setup from "@oh-my-pi/pi-coding-agent/modes/setup";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import {
	applyStartupComposerPreferences,
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionWorktree from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { commandUsage, hintUsage } from "@oh-my-pi/pi-coding-agent/utils/usage-counter";
import { MemoryStdin, memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { batch, EXIT_FLUSH_MAX_ROWS, jsx } from "@oh-my-pi/pi-tui";
import { emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import { Reason } from "@oh-my-pi/pi-utils/postmortem";
import { getProjectDir, isInteractiveHost, setInteractiveHost, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import type { StartupPreferences } from "../src/modes/interactive/startup-cache";
import type { StatusPrediction } from "../src/modes/interactive/status-prediction";
import { Composer } from "../src/ui/composer/composer";
import { initTheme } from "../src/ui/theme/service";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { HeldSqlClient } from "./helpers/sql-session-storage";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

import {
	cfgAutocompleteMaxVisible,
	cfgComposerShape,
	cfgComposerTokenRate,
	cfgMarketplaceAutoUpdate,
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
	// InteractiveMode opens the process-wide history store, whose first open fixes its file for the process, and
	// the usage counters open agent.db on their first load; the test thread waits on each sync of a file store.
	// The mention warm-up runs 150 ms after startup, so only a case that lasts that long meets it: its sources
	// open history.db for past sessions and agent.db for saved secrets.
	HistoryStorage.close();
	HistoryStorage.open(":memory:");
	vi.spyOn(hintUsage, "load").mockResolvedValue();
	vi.spyOn(commandUsage, "load").mockResolvedValue();
	vi.spyOn(Composer.prototype, "warmAutocomplete").mockImplementation(() => {});
});

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
	setInteractiveHost(savedInteractiveHost);
	HistoryStorage.close();
	vi.restoreAllMocks();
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
		const testSession = await createTestSession({
			inMemory: true,
			settingsOverrides: {
				"collab.autoStart": "control",
				"collab.relayUrl": "ws://localhost:8788",
				"collab.webUrl": "https://collab.example",
			},
		});
		setProjectDir(testSession.tempDir);
		const activeSettings = await Settings.init({ inMemory: true, cwd: testSession.tempDir });
		for (const flag of [cfgStartupCheckUpdate, cfgStartupSetupWizard, cfgStartupShowSplash])
			flag.override(activeSettings, false);
		cfgStartupChangelogMode.override(activeSettings, "hidden");
		cfgMarketplaceAutoUpdate.override(activeSettings, "off");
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
		const authStorage = await AuthStorage.create(":memory:");
		beginStartupComposer({
			driver: memoryTerminal({ columns: 80, rows: 24 }).options,
			version: "test",
			cache: false,
		});
		const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
		const running = runRootCommand(parseArgs(rawArgs), rawArgs, {
			settings: activeSettings,
			discoverAuthStorage: async () => authStorage,
			modelCacheDbPath: ":memory:",
			createAgentSession: async options => {
				if (!options?.preloadedExtensions || !options.eventBus) throw new Error("Missing startup context");
				await options.sessionManager?.close();
				return {
					session: testSession.session,
					setToolUIContext: () => {},
					extensionsResult: {
						...options.preloadedExtensions,
						preparedExtensions: options.preloadedExtensions.preparedExtensions?.map(prepared =>
							toExtensionPathEntry(prepared),
						),
					},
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
			// setProjectDir chdir'd into tempDir; Windows cannot delete the process cwd.
			setProjectDir(originalProject);
			await testSession.cleanup();
			resetSettingsForTest();
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		}
	});
});

describe("a prompt typed before a question of the start", () => {
	it.each([
		{ start: "the setup screen", asks: true },
		{ start: "the worktree question", asks: true },
		{ start: "the worktree setting where no worktree is possible", asks: false },
		{ start: "no question", asks: false },
	])("waits unsent in the composer when the start asks, else it is sent: $start", async ({ start, asks }) => {
		const originalProject = getProjectDir();
		const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
		resetSettingsForTest();
		await initTheme();
		const testSession = await createTestSession({
			inMemory: true,
			settingsOverrides: { "worktree.onStart": start.includes("worktree") ? "ask" : "off" },
		});
		setProjectDir(testSession.tempDir);
		const settings = await Settings.init({ inMemory: true, cwd: testSession.tempDir });
		for (const flag of [cfgStartupCheckUpdate, cfgStartupShowSplash]) flag.override(settings, false);
		cfgStartupSetupWizard.override(settings, start === "the setup screen");
		vi.spyOn(sessionWorktree, "canAutoCreateWorktree").mockResolvedValue(asks);
		cfgStartupChangelogMode.override(settings, "hidden");
		cfgMarketplaceAutoUpdate.override(settings, "off");
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const prompt = vi.spyOn(testSession.session, "prompt").mockResolvedValue(true);
		const answered = Promise.withResolvers<void>();
		const question = vi.fn(() => answered.promise);
		vi.spyOn(setup, "runSetupWizard").mockImplementation(question);
		vi.spyOn(InteractiveMode.prototype, "showHookConfirm").mockImplementation(async () => {
			await question();
			return false;
		});
		const finished = new Error("finished observing startup");
		let mode: InteractiveMode | undefined;
		vi.spyOn(InteractiveMode.prototype, "getUserInput").mockImplementation(async function (this: InteractiveMode) {
			mode = this;
			throw finished;
		});
		for (const stream of [process.stdin, process.stdout])
			Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		const authStorage = await AuthStorage.create(":memory:");
		const term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: term.memory.options, version: "test", cache: false });
		term.type("PROMPT-ONE");
		term.press("enter");
		const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
		const running = runRootCommand(parseArgs(rawArgs), rawArgs, {
			settings,
			discoverAuthStorage: async () => authStorage,
			modelCacheDbPath: ":memory:",
			createAgentSession: async options => {
				if (!options?.preloadedExtensions || !options.eventBus) throw new Error("Missing startup context");
				await options.sessionManager?.close();
				return {
					session: testSession.session,
					setToolUIContext: () => {},
					extensionsResult: { ...options.preloadedExtensions, preparedExtensions: [] },
					eventBus: options.eventBus,
				};
			},
		}).then(
			() => undefined,
			error => error,
		);
		try {
			if (asks) {
				await term.waitFor(() => question.mock.calls.length > 0);
				// Another Enter on its way to the question sends nothing either.
				term.press("enter");
				await term.settle();
				expect(prompt).not.toHaveBeenCalled();
				answered.resolve();
			}
			expect(await running).toBe(finished);
			await term.settle();
			const sent = () => prompt.mock.calls.map(call => call[0]);
			expect({ asked: question.mock.calls.length, sent: sent(), draft: mode?.composer.text() }).toEqual(
				asks ? { asked: 1, sent: [], draft: "PROMPT-ONE" } : { asked: 0, sent: ["PROMPT-ONE"], draft: "" },
			);
			if (asks) {
				term.press("enter");
				await term.waitFor(() => prompt.mock.calls.length > 0);
				expect(sent()).toEqual(["PROMPT-ONE"]);
			}
		} finally {
			answered.resolve();
			await running;
			mode?.stop();
			await mode?.shell.stop();
			stopPendingStartupComposer();
			vi.restoreAllMocks();
			term.dispose();
			authStorage.close();
			// setProjectDir chdir'd into tempDir; Windows cannot delete the process cwd.
			setProjectDir(originalProject);
			await testSession.cleanup();
			resetSettingsForTest();
			for (const [stream, isTTY] of [
				[process.stdin, tty.stdin],
				[process.stdout, tty.stdout],
			] as const)
				Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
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
	let originalProject: string;
	let project: TempDir;

	beforeEach(async () => {
		// Adopted sessions take the project dir as their cwd, and the status line and settings discovery read that
		// tree: a temp dir keeps them off the checkout running the tests.
		originalProject = getProjectDir();
		project = TempDir.createSync("@omp-startup-prepaint-");
		setProjectDir(project.path());
		resetSettingsForTest();
		initTheme();
		settings = await Settings.init({ inMemory: true });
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
		// Restore in `finally`: a failed teardown must not leave later test files in this process in the temp dir.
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
			// setProjectDir chdir'd into the project dir; Windows cannot delete the process cwd.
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
		await term.settle();
		// Refused: it ends its line.
		expect(lease.frame.composer.text()).toBe("alpha\n");
		term.type(" ");
		term.paste("one\ntwo");
		term.type(" omega");
		term.press("left");
		await term.settle();
		expect(lease.frame.composer.text()).toBe("alpha\n ");

		const expectedDraft = "alpha\n one\ntwo omega";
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
			await term.settle();
			expect(mode.composer.text().trimEnd()).toBe("alpha");
			expect(prompt).not.toHaveBeenCalled();

			releaseInit.resolve();
			await initializing;
			// Init wired the submit pipeline and lifted the gate: the refused Enter sends the unchanged draft.
			await term.waitFor(() => prompt.mock.calls.length > 0);
			expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");
			// An Enter before the input loop's first getUserInput dispatches directly with steer
			// instead of being silently dropped.
			term.type("beta");
			term.press("enter");
			await term.waitFor(() => prompt.mock.calls.length > 1);
			expect(prompt).toHaveBeenLastCalledWith("beta", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");
		} finally {
			releaseInit.resolve();
		}
	});

	it("sends a prompt typed before the mode existed once, when it can", async () => {
		const lease = await prepaint();
		term.type("alpha");
		term.press("enter");
		await term.settle();
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		await mode.init({ suppressWelcomeIntro: true });
		await term.waitFor(() => prompt.mock.calls.length > 0);
		await term.settle();
		expect(prompt.mock.calls.map(call => call[0])).toEqual(["alpha"]);
		expect(mode.composer.text()).toBe("");
	});

	it.each(["typed", "pasted"])("keeps the line end of the Enter the start refused before %s text", async how => {
		const lease = await prepaint();
		term.type("alpha");
		term.press("enter");
		if (how === "typed") term.type("beta");
		else term.paste("beta");
		await term.settle();
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		await mode.init({ suppressWelcomeIntro: true });
		await term.settle();
		expect(prompt).not.toHaveBeenCalled();
		expect(mode.composer.text()).toBe("alpha\nbeta");
	});

	it.each(["", "beta"])("ends the line of an Enter behind a refused send button, then %j", async more => {
		const lease = await prepaint();
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		term.type("alpha");
		await term.settle();
		mode.composer.submit(); // what a click on the button does
		// One at a time: two line ends with text behind them in one go are a paste, which the start keeps for the mode.
		term.press("enter");
		await term.settle();
		term.press("enter");
		await term.settle();
		if (more) term.type(more);
		await term.settle();
		expect(mode.composer.text()).toBe(`alpha\n${more}`);
		await mode.init({ suppressWelcomeIntro: true });
		await term.waitFor(() => (more ? mode.composer.text() === "alpha\nbeta" : prompt.mock.calls.length > 0));
		expect(prompt.mock.calls.map(call => call[0])).toEqual(more ? [] : ["alpha"]);
	});

	it("keeps two lines typed during the start in the composer, also when each ended in Enter", async () => {
		const lease = await prepaint();
		const { mode, session } = await adopt(lease);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		term.type("alpha");
		term.press("enter");
		await term.settle();
		term.press("enter");
		await term.settle();
		term.type("beta");
		term.press("enter");
		await term.settle();
		await mode.init({ suppressWelcomeIntro: true });
		await term.settle();
		expect(prompt).not.toHaveBeenCalled();
		expect(mode.composer.text()).toBe("alpha\nbeta");
	});

	it.each(["alpha\nbeta", "\nalpha\n", "alpha\n"])(
		"keeps the pasted %j in the composer when an Enter behind it was refused",
		async text => {
			const lease = await prepaint();
			const { mode, session } = await adopt(lease);
			const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
			term.paste(text);
			term.press("enter");
			// The start keeps a paste, and the keys behind it, for the mode: both are in before it takes them.
			await term.settle();
			await mode.init({ suppressWelcomeIntro: true });
			await term.settle();
			expect(prompt).not.toHaveBeenCalled();
			expect(mode.composer.expandedText()).toBe(text);
		},
	);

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

	it.each(
		(["unsaved", "saved", "unconfirmed", "disk failure", "teardown failed"] as const).flatMap(state => {
			const routes =
				state === "unsaved" || state === "saved"
					? ([
							"stop",
							"ctrl+d",
							"disconnect",
							Reason.UNCAUGHT_EXCEPTION,
							Reason.EXIT,
							Reason.MANUAL,
							Reason.SIGHUP,
							Reason.SIGTERM,
							Reason.SIGINT,
						] as const)
					: (["stop", Reason.UNCAUGHT_EXCEPTION, Reason.MANUAL] as const);
			return routes.map(route => ({ state, route }));
		}),
	)(
		"flushes a $state session through $route using the session policy except on signals and disconnect",
		async ({ state, route }) => {
			// Keep all rows pending so this matrix measures exit policy, not pressure retirement.
			const lease = await prepaint({ columns: 40, rows: 10, preferences: { screen: "fullscreen" } });
			// Startup normally plays or skips this intro in init(); this fixture adopts without init().
			lease.frame.welcome.skipIntro();
			const { mode, session, sessionManager } = await adopt(lease, { inMemory: state === "unsaved" });
			if (state !== "unsaved") await sessionManager.ensureOnDisk();
			if (state === "unconfirmed") {
				vi.spyOn(sessionManager, "persistenceView").mockReturnValue("pending");
				expect(await sessionManager.isSessionOnDisk()).toBe(true);
			}
			if (state === "disk failure") {
				const directory = path.dirname(sessionManager.getSessionFile()!);
				await fs.rm(directory, { recursive: true, force: true });
				await Bun.write(directory, "not a directory\n");
				let failure: unknown;
				await sessionManager.rewriteEntries().catch(error => {
					failure = error;
				});
				expect(sessionManager.hasPersistenceFailure()).toBe(true);
				const clean = cleanup!;
				cleanup = async () => {
					await clean().catch(error => {
						if (error !== failure) throw error;
					});
				};
			}
			if (state === "teardown failed") {
				const dispose = vi.spyOn(session, "dispose").mockImplementation(async () => {
					session.beginDispose();
					throw new Error("session log not written");
				});
				vi.spyOn(mode, "showError").mockImplementation(() => {});
				await mode.shutdown();
				expect(mode.teardownFailed).toBe(true);
				dispose.mockRestore();
			}
			const rows: string[] = [];
			mode.shell.host!.onFrame(frame => {
				for (const row of frame.history) {
					const text = Bun.stripANSI(row).trim();
					if (text.startsWith("row-")) rows.push(text);
				}
			});
			const blocks = 1_100;
			batch(() => {
				for (let i = 0; i < blocks; i++) mode.present(() => jsx("rows", { lines: [`row-${i}`] }));
			});
			if (route === "stop") mode.stop();
			else if (route === "ctrl+d") {
				term.press("ctrl+d");
				await term.waitFor(() => exit.mock.calls.length > 0);
				expect(exit).toHaveBeenCalledWith(0);
			} else if (route === "disconnect") {
				// The fixture supplies the memory stdin behind the driver's stream interface.
				const stdin = term.memory.options.stdin as MemoryStdin;
				stdin.emit("end");
			} else emergencyTerminalRestore(route);
			await mode.shell.stop();
			const forcedCap =
				route === "disconnect" || route === Reason.SIGHUP || route === Reason.SIGTERM || route === Reason.SIGINT;
			const kept = state === "saved" || forcedCap ? EXIT_FLUSH_MAX_ROWS / 2 : blocks;
			expect(rows).toEqual(Array.from({ length: kept }, (_, i) => `row-${blocks - kept + i}`));
		},
	);

	it.each(["pending", "unknown"] as const)(
		"flushes in full while the store's view of the session file is %s",
		async state => {
			// A remote store publishes asynchronously: its index already lists the file,
			// but the exit can abort the write still in flight, so scrollback stays the
			// only complete copy (the resume hint's condition). After the close let go
			// of a session file outside the directories the store loaded, the exit
			// cannot wait for a store read to learn more, so it flushes in full too.
			const cwd = TempDir.createSync("@omp-exit-flush-");
			const lease = await prepaint({ columns: 40, rows: 10, preferences: { screen: "fullscreen" } });
			lease.frame.welcome.skipIntro();
			const sqlite = new SQL("sqlite::memory:");
			const client = new HeldSqlClient(sqlite);
			const storage = await SqlSessionStorage.create({ client });
			// The role's own directory, as a start loads it; the closed session lives in another one.
			const roleDir = path.resolve("/sessions/role");
			await storage.load({ dirs: [roleDir] });
			const manager = SessionManager.create(
				cwd.path(),
				state === "pending" ? roleDir : path.resolve("/sessions/other"),
				storage,
				{ suppressBreadcrumb: true },
			);
			const { mode, session } = await adopt(lease, { sessionManager: manager });
			let firstWrite: Promise<void> | undefined;
			const clean = cleanup!;
			cleanup = async () => {
				client.allowReplace.resolve();
				await firstWrite;
				try {
					await clean();
				} finally {
					await sqlite.end();
					cwd.removeSync();
				}
			};
			if (state === "pending") {
				client.holdQueryPrefix = "INSERT INTO omp_session_files";
				client.holdNextReplace = true;
				firstWrite = manager.ensureOnDisk();
				await client.replaceStarted.promise;
				expect(await manager.isSessionOnDisk()).toBe(true);
			} else {
				// Its writes wait for the keyed load of its file, then land.
				manager.appendMessage(userMsg("a turn"));
				manager.appendMessage(assistantMsg("a reply"));
				await manager.flush();
				// A quit's teardown closes the session before the TUI stops.
				await session.dispose();
				// The store holds the session: only its loaded view does not.
				expect(await manager.isSessionConfirmedOnDisk()).toBe(true);
			}
			expect(manager.persistenceView()).toBe(state);
			const rows: string[] = [];
			mode.shell.host!.onFrame(frame => {
				for (const row of frame.history) {
					const text = Bun.stripANSI(row).trim();
					if (text.startsWith("row-")) rows.push(text);
				}
			});
			const blocks = 1_100;
			batch(() => {
				for (let i = 0; i < blocks; i++) mode.present(() => jsx("rows", { lines: [`row-${i}`] }));
			});
			mode.stop();
			await mode.shell.stop();
			expect(rows).toEqual(Array.from({ length: blocks }, (_, i) => `row-${i}`));
		},
	);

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
		expect(screen()).not.toContain("v9.9.9");

		term.type("still editable");
		await term.waitFor(rows => rows.some(row => row.includes("still editable")));
		expect(screen()).toContain("still editable");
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
			// The replay asks for the last recap through the session index, which opens this path on its own.
			sessionManager.setRecapJournalPath(":memory:");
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
