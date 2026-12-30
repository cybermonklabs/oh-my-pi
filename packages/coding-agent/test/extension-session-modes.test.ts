import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { getActiveRules, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discovery from "@oh-my-pi/pi-coding-agent/discovery";
import type {
	ExtensionContext,
	ExtensionFactory,
	ModeChangedEvent,
	SessionModeResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { getActiveSkills, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	notifyTranscriptPresentersChanged,
	TranscriptPresentationState,
} from "@oh-my-pi/pi-tui/chat/transcript-presentation";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

function refusal(result: SessionModeResult): string {
	if (result.ok) throw new Error("Expected the transition to be refused");
	return result.code;
}

function changed(result: SessionModeResult): boolean {
	if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
	return result.changed;
}

/** What a helper's caller gets instead of its fixture when the case ended before startup finished. */
const CASE_ENDED = "The case ended before its fixture finished starting";

/** Why a case fails at its setup while an earlier case's teardown, which a setup gave up on, has not settled. */
const EARLIER_CASE_UNSETTLED = "An earlier case's startup or cleanup has not settled, so this case cannot start";

/** One case's startups and cleanups; `ending` is its teardown, set once the case ends. */
interface CaseLifetime {
	startups: Promise<unknown>[];
	cleanups: Array<() => Promise<void> | void>;
	ending?: Promise<void>;
	restoreGlobals?: () => void;
}

describe("ctx.sessionModes in the interactive TUI", () => {
	let registry: ModelRegistry;
	let lifetime: CaseLifetime = { startups: [], cleanups: [] };
	/** The case whose setup waits for the previous teardown. */
	let waiting: CaseLifetime | undefined;
	/** Set once Bun gave up on a setup that waited for an earlier teardown; cleared when that teardown settles. */
	let stalled: Promise<void> | undefined;

	beforeAll(() => {
		initTheme();
		registry = new ModelRegistry(createInMemoryAuthStorage());
		registry.authStorage.keys.setRuntime("openai", "test-key");
	});
	beforeEach(begin);
	afterEach(teardown);
	// A case whose startup or cleanup is still held releases what it holds when the file ends, before the next
	// file runs: its TUI and session stop, then its globals are restored.
	afterAll(async () => {
		try {
			await release(lifetime);
		} finally {
			registry.authStorage.close();
		}
	});

	/**
	 * Starts a case once the previous one is torn down. A startup cannot be cancelled, and one that outlives its
	 * test and teardown hook still writes process-wide state (the agent registry, the settings singleton), so no
	 * case may run beside it. Once Bun has given up on a setup that waited, later cases fail at once until that
	 * teardown settles, instead of each waiting out its own setup and teardown hooks.
	 */
	async function begin(): Promise<void> {
		if (stalled) throw new Error(EARLIER_CASE_UNSETTLED);
		const owned: CaseLifetime = { startups: [], cleanups: [] };
		waiting = owned;
		await Promise.allSettled([lifetime.ending]);
		// Bun gave up on this setup and has run its teardown already.
		if (waiting !== owned) return;
		waiting = undefined;
		lifetime = owned;
		resetSettingsForTest();
		// Global restoration belongs to this case and runs once, no later than this file's afterAll.
		owned.restoreGlobals = () => {
			owned.restoreGlobals = undefined;
			vi.restoreAllMocks();
			resetSettingsForTest();
			// A startup still held inside the SDK claimed the process-wide async job pointer, and only its
			// session's dispose would clear it.
			AsyncJobManager.resetForTests();
		};
		// init() starts a ProcessTerminal; keep it off the real terminal.
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}
	}

	/**
	 * Ends the current case: its startups settle before it is released. A repeated call returns the same
	 * teardown. A case that never started holds nothing, so its teardown returns at once; when Bun gave up on
	 * its setup, later cases fail at setup until the teardown that setup waited for settles.
	 */
	function teardown(): Promise<void> {
		if (waiting) {
			waiting = undefined;
			stalled = Promise.allSettled([lifetime.ending]).then(() => {
				stalled = undefined;
			});
			return Promise.resolve();
		}
		if (stalled) return Promise.resolve();
		const owned = lifetime;
		owned.ending ??= (async () => {
			await Promise.allSettled(owned.startups);
			await release(owned);
		})();
		return owned.ending;
	}

	/**
	 * Runs each cleanup `owned` holds, newest first, then restores its globals once. Each cleanup is taken off the
	 * list before it runs, so a second release (the file's afterAll while teardown is held) runs only the rest. All
	 * cleanups run even when one throws; the failure is reported after the globals are restored.
	 */
	async function release(owned: CaseLifetime): Promise<void> {
		const failures: unknown[] = [];
		for (let cleanup = owned.cleanups.pop(); cleanup; cleanup = owned.cleanups.pop()) {
			try {
				await cleanup();
			} catch (error) {
				failures.push(error);
			}
		}
		owned.restoreGlobals?.();
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, "Fixture cleanups failed");
	}

	/**
	 * Runs a helper's startup in the current case. If the case ends first, the caller gets `CASE_ENDED` and
	 * never the fixture, so a timed-out test cannot go on to use it.
	 */
	async function start<T>(run: (cleanups: CaseLifetime["cleanups"], ended: () => boolean) => Promise<T>): Promise<T> {
		const owned = lifetime;
		if (owned.ending) throw new Error(CASE_ENDED);
		const startup = run(owned.cleanups, () => owned.ending !== undefined);
		owned.startups.push(startup);
		try {
			const fixture = await startup;
			if (!owned.ending) return fixture;
		} catch (error) {
			if (!owned.ending) throw error;
		}
		throw new Error(CASE_ENDED);
	}

	/**
	 * A real SDK session over `extension`; `cleanups` receives what releases it, in creation order. The SDK's
	 * startup writes process-wide state, so a startup whose case has `ended` while its settings loaded stops there,
	 * and the session takes `Main` only while no other session holds it, so a startup that outlives its file cannot
	 * replace the next file's `Main`. `startup.skills` is the skill list it publishes; `startup.afterPublish` runs
	 * at its first history admission after that publication, before it registers `Main`.
	 */
	async function startSession(
		cleanups: CaseLifetime["cleanups"],
		extension: ExtensionFactory,
		settings: Record<string, unknown> = {},
		ended = () => false,
		startup: { skills?: Skill[]; afterPublish?: () => Promise<void>; discoverSkills?: boolean } = {},
	) {
		const dir = TempDir.createSync("omp-session-modes-");
		cleanups.push(() => dir.removeSync());
		await Settings.init({ inMemory: true, cwd: dir.path() });
		if (ended()) throw new Error(CASE_ENDED);
		const skills = startup.skills ?? [];
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const { afterPublish } = startup;
		if (afterPublish) {
			const admitHistory = sessionManager.admitHistory.bind(sessionManager);
			let held = false;
			sessionManager.admitHistory = async () => {
				if (!held && getActiveSkills() === skills) {
					held = true;
					await afterPublish();
				}
				return await admitHistory();
			};
		}
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager,
			settings: Settings.isolated({
				"plan.enabled": true,
				"goal.enabled": true,
				"goal.continuationModes": [],
				"compaction.enabled": false,
				...settings,
			}),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: startup.discoverSkills ? undefined : skills,
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			cacheWarming: false,
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			expectedAgentRef: null,
		});
		cleanups.push(() => session.dispose());
		const provider = createMockModel({ handler: () => ({ content: ["done"] }) });
		session.agent.streamFn = provider.stream;
		return { session, provider };
	}

	function createSession(extension: ExtensionFactory, settings: Record<string, unknown> = {}) {
		return start((cleanups, ended) => startSession(cleanups, extension, settings, ended));
	}

	/** A real TUI over a loaded extension that records `mode_changed` and keeps a context. */
	function tui(extra?: ExtensionFactory, settings?: Record<string, unknown>) {
		return start(async (cleanups, ended) => {
			const events: ModeChangedEvent[] = [];
			let ctx: ExtensionContext | undefined;
			const { session, provider } = await createSession(pi => {
				// First, so the case's own handlers observe state at emit time.
				extra?.(pi);
				pi.on("session_start", (_event, context) => {
					ctx = context;
				});
				pi.on("mode_changed", event => {
					events.push(event);
				});
			}, settings);
			const mode = new InteractiveMode(session, "test");
			const initHooksAndCustomTools = mode.initHooksAndCustomTools.bind(mode);
			// Keep the fence on this instance when the file's global mocks are restored.
			mode.initHooksAndCustomTools = async () => {
				await initHooksAndCustomTools();
				// stop() may already have run at the file boundary. Do not let its pending init install
				// new global listeners or presenter state after another TUI has taken over.
				if (ended()) throw new Error(CASE_ENDED);
			};
			vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
			cleanups.push(() => mode.stop());
			await mode.init();
			const modes = ctx?.sessionModes;
			if (!modes) throw new Error("TUI context must expose sessionModes");
			return { session, provider, mode, modes, events };
		});
	}

	it("a /mission command enters plan, sends its own prompt, and exits without approving or deleting the draft", async () => {
		let planActiveDuringTurn: boolean | undefined;
		const { session, provider, modes, events } = await tui(pi => {
			pi.registerCommand("mission", {
				description: "plan a mission",
				handler: async (args, ctx) => {
					const entered = await ctx.sessionModes!.set({ mode: "plan", action: "enter" });
					if (!entered.ok) throw new Error(entered.message);
					pi.sendUserMessage(args);
				},
			});
		});
		const turnEnded = Promise.withResolvers<void>();
		provider.fallback = () => {
			planActiveDuringTurn = session.getPlanModeState()?.enabled === true;
			return { content: ["planned"] };
		};
		session.subscribe(event => {
			if (event.type === "agent_end") turnEnded.resolve();
		});
		const tools = session.getEnabledToolNames();

		// The extension's own message is a separate turn queued behind the command.
		await session.prompt("/mission chart the repository");
		await turnEnded.promise;
		await session.waitForIdle();
		expect(planActiveDuringTurn).toBe(true);
		expect(provider.calls).toHaveLength(1);
		const draft = modes.getState().plan.planFilePath!;
		const draftPath = resolveLocalUrlToPath(draft, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(draftPath, "# Mission\nKeep me.\n");

		expect(changed(await modes.set({ mode: "plan", action: "exit" }))).toBe(true);
		expect(modes.getState().plan).toEqual({ status: "inactive" });
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(await Bun.file(draftPath).text()).toBe("# Mission\nKeep me.\n");
		expect(provider.calls).toHaveLength(1);
		expect(events.map(event => [event.previous.plan.status, event.state.plan.status])).toEqual([
			["inactive", "active"],
			["active", "inactive"],
		]);
	});

	it("keeps the slash commands' conflicts, reports repeats as unchanged, and emits nothing for them", async () => {
		const { session, modes, events } = await tui();
		const tools = session.getEnabledToolNames();
		expect(changed(await modes.set({ mode: "vibe", action: "enter" }))).toBe(true);
		expect(changed(await modes.set({ mode: "vibe", action: "enter" }))).toBe(false);
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("conflict");
		expect(refusal(await modes.set({ mode: "goal", action: "enter", objective: "ship" }))).toBe("conflict");
		expect(events).toHaveLength(1);
		expect(changed(await modes.set({ mode: "vibe", action: "exit" }))).toBe(true);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(changed(await modes.set({ mode: "vibe", action: "exit" }))).toBe(false);
		expect(events).toHaveLength(2);
	});

	it("refuses a transition during a turn without touching it, then applies once idle", async () => {
		const { session, provider, modes } = await tui();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		provider.fallback = async () => {
			started.resolve();
			await release.promise;
			return { content: ["released"] };
		};
		const tools = session.getEnabledToolNames();
		const turn = session.prompt("hold");
		await started.promise;
		try {
			expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("busy");
			expect(session.isStreaming).toBe(true);
			expect(session.getEnabledToolNames()).toEqual(tools);
			expect(modes.getState().plan.status).toBe("inactive");
		} finally {
			release.resolve();
			await turn;
		}
		expect(changed(await modes.set({ mode: "plan", action: "enter" }))).toBe(true);
	});

	it("runs the goal lifecycle with a budget, submits no prompt, and restores tools on drop", async () => {
		const { session, provider, modes } = await tui();
		const tools = session.getEnabledToolNames();
		expect(
			changed(await modes.set({ mode: "goal", action: "enter", objective: "Ship beta", tokenBudget: 5000 })),
		).toBe(true);
		expect(modes.getState().goal).toEqual({ status: "active", objective: "Ship beta", tokenBudget: 5000 });
		expect(session.getEnabledToolNames()).toContain("goal");
		expect(refusal(await modes.set({ mode: "goal", action: "enter", objective: "Something else" }))).toBe(
			"invalid_request",
		);
		expect(changed(await modes.set({ mode: "goal", action: "pause" }))).toBe(true);
		expect(modes.getState().goal.status).toBe("paused");
		// Pausing leaves goal mode: the goal tool goes away until resume.
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(changed(await modes.set({ mode: "goal", action: "resume" }))).toBe(true);
		expect(changed(await modes.set({ mode: "goal", action: "drop" }))).toBe(true);
		expect(modes.getState().goal).toEqual({ status: "inactive" });
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(provider.calls).toEqual([]);
	});

	it("rolls back a goal whose tool fails to activate, so a later entry succeeds", async () => {
		const { session, modes } = await tui();
		const tools = session.getEnabledToolNames();
		vi.spyOn(session, "setActiveToolsByName").mockRejectedValueOnce(new Error("tool activation failed"));
		await expect(modes.set({ mode: "goal", action: "enter", objective: "Doomed" })).rejects.toThrow(
			"tool activation failed",
		);
		expect(modes.getState().goal).toEqual({ status: "inactive" });
		expect(session.getGoalModeState()?.goal.status ?? "dropped").toBe("dropped");
		expect(session.getEnabledToolNames()).toEqual(tools);
		expect(changed(await modes.set({ mode: "goal", action: "enter", objective: "Retry" }))).toBe(true);
		expect(modes.getState().goal).toMatchObject({ status: "active", objective: "Retry" });
	});

	it("reports native /goal transitions only after the goal tool has been toggled", async () => {
		const seen: Array<[string, boolean]> = [];
		const live: { session?: AgentSession } = {};
		const harness = await tui(pi => {
			pi.on("mode_changed", event => {
				seen.push([event.state.goal.status, live.session!.getEnabledToolNames().includes("goal")]);
			});
		});
		live.session = harness.session;
		await harness.mode.handleGoalModeCommand("set Ship gamma");
		await harness.mode.handleGoalModeCommand("pause");
		expect(seen).toEqual([
			["active", true],
			["paused", false],
		]);
	});

	it("refuses transitions from session_start until saved modes are restored", async () => {
		const codes: string[] = [];
		const { modes } = await tui(pi => {
			pi.on("session_start", async (_event, ctx) => {
				const result = await ctx.sessionModes!.set({ mode: "plan", action: "enter" });
				codes.push(result.ok ? "ok" : result.code);
			});
		});
		expect(codes).toEqual(["busy"]);
		expect(changed(await modes.set({ mode: "plan", action: "enter" }))).toBe(true);
	});

	it("reports automatic goal completion only once the goal tool is gone", async () => {
		const seen: Array<[string, boolean]> = [];
		const live: { session?: AgentSession } = {};
		const completed = Promise.withResolvers<void>();
		const { session, provider, modes } = await tui(pi => {
			pi.on("mode_changed", event => {
				seen.push([event.state.goal.status, live.session!.getEnabledToolNames().includes("goal")]);
				if (event.state.goal.status === "inactive") completed.resolve();
			});
		});
		live.session = session;
		let calls = 0;
		provider.fallback = () =>
			calls++ === 0
				? { content: [{ type: "toolCall", name: "goal", arguments: { op: "complete" } }] }
				: { content: ["done"] };
		changed(await modes.set({ mode: "goal", action: "enter", objective: "Finish quickly" }));
		await session.prompt("finish");
		// Teardown runs from agent_end, after the turn settles.
		await completed.promise;
		expect(modes.getState().goal).toEqual({ status: "inactive" });
		expect(seen).toEqual([
			["active", true],
			["inactive", false],
		]);
	});

	it("does not report goal accounting as a mode change", async () => {
		const { session, provider, modes, events } = await tui();
		provider.fallback = () => ({ content: ["progress"], usage: { input: 1200, output: 300 } });
		changed(await modes.set({ mode: "goal", action: "enter", objective: "Count tokens" }));
		const reported = events.length;
		await session.prompt("work on it");
		await session.waitForIdle();
		expect(session.getGoalModeState()?.goal.tokensUsed).toBeGreaterThan(0);
		expect(events).toHaveLength(reported);
	});

	it("reports slash-command changes to late readers and lets handlers chain transitions", async () => {
		const { mode, modes, events } = await tui(pi => {
			pi.on("mode_changed", async (event, ctx) => {
				if (event.state.loop.status !== "active") return;
				await ctx.sessionModes!.set({ mode: "loop", action: "exit" });
			});
		});
		await mode.handleLoopCommand("3");
		await Bun.sleep(0);
		// The chaining handler runs first, so the recorder may see the nested exit before the entry.
		expect(events.map(event => `${event.previous.loop.status}->${event.state.loop.status}`).sort()).toEqual([
			"active->inactive",
			"inactive->active",
		]);
		expect(modes.getState().loop.status).toBe("inactive");
		await mode.handlePlanModeCommand();
		await Bun.sleep(0);
		expect(modes.getState().plan.status).toBe("active");
		expect(
			events.some(event => event.previous.plan.status === "inactive" && event.state.plan.status === "active"),
		).toBe(true);
	});

	it("refuses a nested call from the transition's own goal_updated handler instead of deadlocking", async () => {
		const nested: string[] = [];
		const { modes } = await tui(pi => {
			pi.on("goal_updated", async (_event, ctx) => {
				nested.push(refusal(await ctx.sessionModes!.set({ mode: "goal", action: "drop" })));
			});
		});
		changed(await modes.set({ mode: "goal", action: "enter", objective: "No deadlock" }));
		expect(nested[0]).toBe("busy");
		expect(modes.getState().goal.status).toBe("active");
	});

	it("rejects malformed requests and honors settings gates", async () => {
		const { modes } = await tui(undefined, { "plan.enabled": false });
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("disabled");
		for (const request of [
			{ mode: "goal", action: "enter", objective: " " },
			{ mode: "goal", action: "enter", objective: "x", tokenBudget: 0 },
			{ mode: "loop", action: "enter", limit: { kind: "iterations", iterations: 1.5 } },
			// Cannot be decremented, so the loop would never end.
			{ mode: "loop", action: "enter", limit: { kind: "iterations", iterations: 1e20 } },
			{ mode: "loop", action: "enter", condition: { command: "", until: true } },
			{ mode: "loop", action: "enter", prompt: "  " },
			{ mode: "goal", action: "resume" },
			{ mode: "turbo", action: "enter" },
		]) {
			expect(refusal(await modes.set(request as Parameters<typeof modes.set>[0]))).toBe("invalid_request");
		}
		expect(modes.getState()).toEqual({
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		});
	});

	it("refuses every transition when extension mode control is turned off, while state stays readable", async () => {
		const { modes } = await tui(undefined, { "extensionHandlers.modeControl": false });
		expect(refusal(await modes.set({ mode: "plan", action: "enter" }))).toBe("disabled");
		expect(refusal(await modes.set({ mode: "loop", action: "exit" }))).toBe("disabled");
		expect(modes.getState().plan.status).toBe("inactive");
	});

	it("reports a session switch once it settles and refuses transitions while it runs", async () => {
		const seenMidSwitch: boolean[] = [];
		const live: { session?: AgentSession } = {};
		const { session, modes, events } = await tui(pi => {
			pi.on("mode_changed", () => {
				seenMidSwitch.push(live.session!.isSessionTransitioning);
			});
		});
		live.session = session;
		await session.prompt("hello");
		await session.waitForIdle();
		changed(await modes.set({ mode: "plan", action: "enter" }));
		const planSession = session.sessionFile!;

		// A request racing the switch is refused instead of landing in either session.
		const switching = session.newSession();
		expect(refusal(await modes.set({ mode: "vibe", action: "enter" }))).toBe("busy");
		await switching;
		await Bun.sleep(0);
		expect(modes.getState().vibe.status).toBe("inactive");

		changed(await modes.set({ mode: "plan", action: "enter" }));
		await Bun.sleep(0);
		events.length = 0;
		seenMidSwitch.length = 0;
		// Plan → plan: restore clears plan mode and re-enters it; neither step is reported.
		await session.switchSession(planSession);
		await Bun.sleep(0);
		expect(events).toEqual([]);
		expect(modes.getState().plan.status).toBe("active");

		// Plan → none: reported once, after the switch, so the handler can act on it.
		await session.newSession();
		await Bun.sleep(0);
		expect(events.map(event => [event.previous.plan.status, event.state.plan.status])).toEqual([
			["active", "inactive"],
		]);
		expect(seenMidSwitch).toEqual([false]);
		expect(changed(await modes.set({ mode: "vibe", action: "enter" }))).toBe(true);
	});

	it("repeats an extension's loop prompt after the turn it sent, and resumes a paused loop", async () => {
		const { session, mode, modes } = await tui(pi => {
			pi.registerCommand("grind", {
				description: "loop a prompt",
				handler: async (args, ctx) => {
					const entered = await ctx.sessionModes!.set({ mode: "loop", action: "enter", prompt: args });
					if (!entered.ok) throw new Error(entered.message);
					pi.sendUserMessage(args);
				},
			});
		});
		// The TUI sits idle waiting for input while the extension's turn runs.
		const nextInput = mode.getUserInput();
		await session.prompt("/grind polish the docs");
		await session.waitForIdle();
		// The loop's next iteration resolves the pending input with the extension's prompt.
		expect(await nextInput).toMatchObject({ text: "polish the docs" });

		mode.pauseLoop();
		expect(modes.getState().loop.status).toBe("paused");
		expect(changed(await modes.set({ mode: "loop", action: "enter" }))).toBe(true);
		expect(modes.getState().loop.status).toBe("active");
		expect(
			refusal(await modes.set({ mode: "loop", action: "enter", limit: { kind: "iterations", iterations: 2 } })),
		).toBe("invalid_request");
	});

	it("is absent outside the TUI so headless extensions can detect it", async () => {
		let ctx: ExtensionContext | undefined;
		const { session } = await createSession(pi => {
			pi.on("session_start", (_event, context) => {
				ctx = context;
			});
		});
		await initializeExtensions(session as AgentSession, {
			mode: "print",
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		expect(ctx).toBeDefined();
		expect(ctx?.sessionModes).toBeUndefined();
	});

	it.each<[string, (held: Promise<void>, entered: () => void) => Promise<unknown>]>([
		[
			"Settings.init",
			(held, entered) => {
				const init = Settings.init.bind(Settings);
				vi.spyOn(Settings, "init").mockImplementationOnce(async options => {
					entered();
					await held;
					return init(options);
				});
				return createSession(() => {});
			},
		],
		[
			"createAgentSession",
			(held, entered) =>
				createSession(async () => {
					entered();
					await held;
				}),
		],
		[
			"failing createAgentSession",
			(held, entered) =>
				createSession(async () => {
					entered();
					await held;
					throw new Error("extension failed to load");
				}),
		],
		[
			"mode.init",
			(held, entered) =>
				tui(pi => {
					pi.on("session_start", async () => {
						entered();
						await held;
					});
				}),
		],
	])("keeps a %s that outlives its case away from its caller and the next case", async (_step, startup) => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const order: string[] = [];
		const settle = (result: string) => {
			order.push("startup settled");
			return result;
		};
		const outcome = startup(gate.promise, entered.resolve).then(
			() => settle("returned the fixture"),
			(error: Error) => settle(error.message),
		);
		await entered.promise;

		// The case ends while startup is held and the next case is set up at once, as when startup outlives the
		// test's and the teardown hook's timeouts. The next case then starts a real session of its own.
		const ending = teardown().then(() => {
			order.push("teardown finished");
		});
		const next = (async () => {
			await begin();
			order.push("next case began");
			return createSession(() => {});
		})();
		gate.resolve();
		await ending;
		const { session } = await next;

		expect(order).toEqual(["startup settled", "teardown finished", "next case began"]);
		expect(await outcome).toBe(CASE_ENDED);
		// Nothing the ended case's startup did reaches the next case's agent registry or settings.
		expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(session);
		expect(Settings.instance.getCwd()).toBe(session.sessionManager.getCwd());
	});

	it("fails each later case at its setup while an ended case's startup never settles, and runs cases again once it does", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const outcome = tui(pi => {
			pi.on("session_start", async () => {
				entered.resolve();
				await gate.promise;
			});
		}).then(
			() => "returned the fixture",
			(error: Error) => error.message,
		);
		const pending: Promise<unknown>[] = [outcome];
		// However this test ends, the held startup is released and its teardown settles, so it cannot stall later cases.
		onTestFinished(async () => {
			gate.resolve();
			await Promise.allSettled(pending);
		});
		await entered.promise;

		// The hooks in the order Bun runs them once this test and its teardown hook time out: the next case's setup
		// waits for that teardown until Bun gives up on it and runs the case's own teardown, which returns at once.
		const ending = teardown();
		pending.push(ending);
		const givenUp = begin();
		pending.push(givenUp);
		await teardown();
		// Each later case then fails at its setup instead of waiting again, and holds nothing to tear down.
		await expect(begin()).rejects.toThrow(EARLIER_CASE_UNSETTLED);
		await teardown();

		// Once the startup settles, the ended case finishes its teardown and cases start again.
		gate.resolve();
		await ending;
		await givenUp;
		expect(await outcome).toBe(CASE_ENDED);
		await begin();
		const { session } = await createSession(() => {});
		expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(session);
	});

	it.each(["session start", "cleanup", "settings load", "extension factory"] as const)(
		"leaves the next fixture's real session and globals intact when late %s finishes after global restoration",
		async boundary => {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const hold = async () => {
				entered.resolve();
				await gate.promise;
			};
			let outcome: Promise<string> | undefined;
			if (boundary === "cleanup") {
				await tui();
				lifetime.cleanups.push(hold);
			} else {
				let startup: Promise<unknown>;
				if (boundary === "session start") {
					startup = tui(pi => {
						pi.on("session_start", hold);
					});
				} else if (boundary === "extension factory") {
					// Inside the SDK's startup, before it registers `Main`.
					startup = createSession(hold);
				} else {
					// Inside Settings.init's project-settings discovery, before the SDK starts.
					const loadCapability = discovery.loadCapability;
					vi.spyOn(discovery, "loadCapability").mockImplementationOnce(async (id, options) => {
						await hold();
						return await loadCapability(id, options);
					});
					startup = createSession(() => {});
				}
				outcome = startup.then(
					() => "returned the fixture",
					(error: Error) => error.message,
				);
				await entered.promise;
			}
			const ended = lifetime;
			const ending = teardown();
			await entered.promise;
			try {
				// afterAll releases this file's case even if its teardown is still blocked. A different file
				// owns an independent fixture, not a successor waiting on this file's teardown.
				await release(ended);
				lifetime = { startups: [], cleanups: [] };
				await begin();
				const next = await createSession(() => {});
				const nextSettings = Settings.instance;
				const nextWrite = process.stdout.write;
				const nextRules = getActiveRules();

				gate.resolve();
				await ending;
				if (outcome) expect(await outcome).toBe(CASE_ENDED);
				expect(Settings.instance).toBe(nextSettings);
				expect(process.stdout.write).toBe(nextWrite);
				expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(next.session);
				expect(next.session.isDisposed).toBe(false);
				// skill:// and rule:// read the snapshots the live top-level session published, and the async job pointer
				// names the first live root: a late startup takes none of them from the next fixture's session.
				expect(getActiveSkills()).toBe(next.session.skills);
				expect(getActiveRules()).toBe(nextRules);
				expect(next.session.asyncJobManager).toBe(AsyncJobManager.instance());
				await next.session.prompt("use the next fixture's model");
				expect(next.provider.calls).toHaveLength(1);
			} finally {
				gate.resolve();
				await Promise.allSettled([ending, outcome]);
			}
		},
	);

	/**
	 * A startup of `Main` held in its extension factory (before the SDK publishes its skill and rule snapshots) and
	 * again at its first history admission after that publication (before it registers `Main`). Its registration
	 * fails while another session holds `Main`.
	 */
	function heldStartup(skills: Skill[] = [], holdInFactory = true) {
		const inFactory = Promise.withResolvers<void>();
		const factoryGate = Promise.withResolvers<void>();
		const published = Promise.withResolvers<void>();
		const publishedGate = Promise.withResolvers<void>();
		if (!holdInFactory) factoryGate.resolve();
		const outcome = start((cleanups, ended) =>
			startSession(
				cleanups,
				async () => {
					inFactory.resolve();
					await factoryGate.promise;
				},
				{},
				ended,
				{
					skills,
					afterPublish: async () => {
						published.resolve();
						await publishedGate.promise;
					},
				},
			),
		).then(
			() => "unexpected successful startup",
			(error: Error) => error.constructor.name,
		);
		return {
			outcome,
			inFactory: inFactory.promise,
			/** Lets it publish; resolves with the snapshots it published, while it waits before its registration. */
			async publish() {
				factoryGate.resolve();
				await published.promise;
				return { skills: getActiveSkills(), rules: getActiveRules() };
			},
			/** Lets it go on to its registration; resolves with the name of what that threw. */
			fail() {
				publishedGate.resolve();
				return outcome;
			},
			release() {
				factoryGate.resolve();
				publishedGate.resolve();
			},
		};
	}

	/** The session holding `Main` and the snapshots it published. */
	async function liveMain() {
		const live = await createSession(() => {});
		expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(live.session);
		return { session: live.session, skills: getActiveSkills(), rules: getActiveRules() };
	}

	it.each(["older first", "newer first"] as const)(
		"two startups denied Main leave the live session's snapshots when they fail %s",
		async order => {
			const older = heldStartup();
			const newer = heldStartup();
			try {
				await Promise.all([older.inFactory, newer.inFactory]);
				const live = await liveMain();
				const olderPublished = await older.publish();
				const newerPublished = await newer.publish();
				expect(newerPublished.skills).not.toBe(olderPublished.skills);
				expect(newerPublished.rules).not.toBe(olderPublished.rules);
				const [first, second] = order === "older first" ? [older, newer] : [newer, older];
				expect(await first.fail()).toBe("AgentIdOwnedError");
				// The other startup has not failed yet: its snapshots are the newest no failed startup published.
				const pending = order === "older first" ? newerPublished : olderPublished;
				expect(getActiveSkills()).toBe(pending.skills);
				expect(getActiveRules()).toBe(pending.rules);
				expect(await second.fail()).toBe("AgentIdOwnedError");
				expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(live.session);
				expect(getActiveSkills()).toBe(live.skills);
				expect(getActiveRules()).toBe(live.rules);
			} finally {
				older.release();
				newer.release();
				await Promise.allSettled([older.outcome, newer.outcome]);
			}
		},
	);

	it("a startup denied Main leaves the live session's snapshots when it published after them", async () => {
		const late = heldStartup();
		try {
			await late.inFactory;
			const live = await liveMain();
			await late.publish();
			expect(await late.fail()).toBe("AgentIdOwnedError");
			expect(getActiveSkills()).toBe(live.skills);
			expect(getActiveRules()).toBe(live.rules);
		} finally {
			late.release();
			await late.outcome;
		}
	});

	it("a startup denied Main leaves the snapshots of the session that published after it", async () => {
		const late = heldStartup([], false);
		try {
			await late.publish();
			const live = await liveMain();
			expect(await late.fail()).toBe("AgentIdOwnedError");
			expect(getActiveSkills()).toBe(live.skills);
			expect(getActiveRules()).toBe(live.rules);
		} finally {
			late.release();
			await late.outcome;
		}
	});

	it("a startup denied Main leaves the live session's skills when both pass the same skill list", async () => {
		const shared: Skill[] = [];
		const late = heldStartup(shared, false);
		try {
			expect((await late.publish()).skills).toBe(shared);
			const live = await start((cleanups, ended) => startSession(cleanups, () => {}, {}, ended, { skills: shared }));
			const liveRules = getActiveRules();
			expect(live.session.skills).toBe(shared);
			expect(await late.fail()).toBe("AgentIdOwnedError");
			expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(live.session);
			expect(getActiveSkills()).toBe(shared);
			expect(getActiveRules()).toBe(liveRules);
		} finally {
			late.release();
			await late.outcome;
		}
	});

	it("a startup denied Main leaves snapshots set after its publication", async () => {
		const late = heldStartup();
		try {
			await late.inFactory;
			await liveMain();
			await late.publish();
			const reloadedSkills: Skill[] = [];
			const reloadedRules = [...getActiveRules()];
			setActiveSkills(reloadedSkills);
			setActiveRules(reloadedRules);
			expect(await late.fail()).toBe("AgentIdOwnedError");
			expect(getActiveSkills()).toBe(reloadedSkills);
			expect(getActiveRules()).toBe(reloadedRules);
		} finally {
			late.release();
			await late.outcome;
		}
	});

	it.each([false, true])("publishes a live rediscovery, with a pending denied startup = %s", async overlapping => {
		const skillName = "reader-rediscovered-skill";
		const late = heldStartup();
		try {
			await late.inFactory;
			const { session } = await start((cleanups, ended) =>
				startSession(cleanups, () => {}, { "skills.enabled": true }, ended, { discoverSkills: true }),
			);
			expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(session);
			expect(getActiveSkills()).toBe(session.skills);
			expect(session.skills.map(skill => skill.name)).not.toContain(skillName);
			const provisional = await late.publish();
			expect(getActiveSkills()).toBe(provisional.skills);
			if (!overlapping) expect(await late.fail()).toBe("AgentIdOwnedError");
			await Bun.write(
				`${session.sessionManager.getCwd()}/.omp/skills/${skillName}/SKILL.md`,
				`---\nname: ${skillName}\ndescription: Added for the live session.\n---\n\nbody\n`,
			);
			const discover = session.skillRediscoveryHost().rediscoverForUnknownName;
			if (!discover) throw new Error("UNKNOWN: the live session does not support skill rediscovery");
			const updated = await discover();
			expect(updated?.map(skill => skill.name)).toContain(skillName);
			expect(session.skills.map(skill => skill.name)).toContain(skillName);
			if (overlapping) expect(await late.fail()).toBe("AgentIdOwnedError");
			expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(session);
			expect(getActiveSkills().map(skill => skill.name)).toContain(skillName);
		} finally {
			late.release();
			await late.outcome;
		}
	});

	// A startup that holds `Main` can publish again before it starts: a tool an extension registers after the SDK took
	// its tool snapshot and before it listens for registrations is installed then, and the prompt rebuild that installs
	// it publishes the rules it found. When that startup then fails, those rules go with it.
	it("a startup that publishes again after taking Main and then fails leaves the snapshots from before it", async () => {
		const before = { skills: [] as Skill[], rules: [...getActiveRules()] };
		setActiveSkills(before.skills);
		setActiveRules(before.rules);
		const registry = AgentRegistry.global();
		let api: Parameters<ExtensionFactory>[0] | undefined;
		let firstRules: unknown;
		let rulesAtFailure: unknown;
		const registerIfAvailable = registry.registerIfAvailable.bind(registry);
		vi.spyOn(registry, "registerIfAvailable").mockImplementationOnce((input, expected) => {
			const ref = registerIfAvailable(input, expected);
			api?.registerTool({
				name: "late_startup_tool",
				label: "Late Startup Tool",
				description: "Registered while the SDK builds the session.",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "late" }] };
				},
			});
			return ref;
		});
		const attach = vi.spyOn(registry, "attachSession").mockImplementationOnce(() => {
			rulesAtFailure = getActiveRules();
			return false;
		});
		const outcome = await start((cleanups, ended) =>
			startSession(
				cleanups,
				pi => {
					api = pi;
				},
				{},
				ended,
				{
					afterPublish: async () => {
						firstRules = getActiveRules();
					},
				},
			),
		).then(
			() => "unexpected successful startup",
			(error: Error) => error.message,
		);
		expect(outcome).toContain("was replaced during session initialization");
		expect(attach).toHaveBeenCalledTimes(1);
		// The startup published twice: its first rules, then the rules of its rebuilt prompt.
		expect(firstRules).toBeDefined();
		expect(rulesAtFailure).not.toBe(firstRules);
		expect(rulesAtFailure).not.toBe(before.rules);
		expect(getActiveRules()).toBe(before.rules);
		expect(getActiveSkills()).toBe(before.skills);
	});

	it("keeps the next TUI's presenter when a stopped startup hook resumes", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const outcome = tui(pi => {
			pi.on("session_start", async () => {
				entered.resolve();
				await gate.promise;
			});
		}).then(
			() => "returned the fixture",
			(error: Error) => error.message,
		);
		const pending: Promise<unknown>[] = [outcome];
		onTestFinished(async () => {
			gate.resolve();
			await Promise.allSettled(pending);
		});
		await entered.promise;
		const ended = lifetime;
		const ending = teardown();
		pending.push(ending);
		await release(ended);

		// The next file's TUI owns presentation before the old session_start hook returns.
		lifetime = { startups: [], cleanups: [] };
		await begin();
		await tui(
			pi => {
				pi.registerTranscriptPresenter(block =>
					block.type === "toolCall" ? { compact: { label: "next TUI" } } : undefined,
				);
			},
			{ "extensionRenderers.transcriptPresenters": true },
		);
		const presentation = new TranscriptPresentationState(
			() => ({
				type: "toolCall",
				id: "next-tool",
				toolName: "bash",
				args: { command: "echo next" },
				isError: false,
				isPartial: false,
			}),
			() => false,
		);
		expect(presentation.shown).toEqual({ mode: "compact", label: "next TUI", rows: [] });

		gate.resolve();
		await ending;
		expect(await outcome).toBe(CASE_ENDED);
		presentation.markStale();
		expect(presentation.shown).toEqual({ mode: "compact", label: "next TUI", rows: [] });
		// A later extension registration must not notify a leaked listener belonging to the stopped TUI.
		notifyTranscriptPresentersChanged();
		presentation.markStale();
		expect(presentation.shown).toEqual({ mode: "compact", label: "next TUI", rows: [] });
	});

	it("keeps a setup Bun gave up on from changing the next file's consumer once the case it waited for settles", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const outcome = tui(pi => {
			pi.on("session_start", async () => {
				entered.resolve();
				await gate.promise;
			});
		}).then(
			() => "returned the fixture",
			(error: Error) => error.message,
		);
		const pending: Promise<unknown>[] = [outcome];
		onTestFinished(async () => {
			gate.resolve();
			await Promise.allSettled(pending);
		});
		await entered.promise;

		// Bun gives up on the next case's setup while this case's startup is held. The file then ends, and its
		// afterAll releases the held case.
		const ended = lifetime;
		const ending = teardown();
		pending.push(ending);
		const givenUp = begin();
		pending.push(givenUp);
		await teardown();
		await release(ended);

		// The next file's own consumer, outside this fixture's lifetimes, owns the globals when the startup settles.
		const consumer: CaseLifetime = {
			startups: [],
			cleanups: [],
			restoreGlobals: () => {
				vi.restoreAllMocks();
				resetSettingsForTest();
			},
		};
		try {
			vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const consumerWrite = process.stdout.write;
			const { session } = await startSession(consumer.cleanups, () => {});
			const consumerSettings = Settings.instance;

			gate.resolve();
			await ending;
			await givenUp;
			expect(await outcome).toBe(CASE_ENDED);
			expect(Settings.instance).toBe(consumerSettings);
			expect(process.stdout.write).toBe(consumerWrite);
			expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(session);
		} finally {
			await release(consumer);
		}
	});

	it("runs every remaining cleanup and restores globals when one cleanup throws", async () => {
		const { session } = await tui();
		const failure = new Error("cleanup failed");
		// Pushed last, so it runs first.
		lifetime.cleanups.push(() => {
			throw failure;
		});

		expect(await rejectionOf(teardown())).toBe(failure);
		expect(session.isDisposed).toBe(true);
		expect(AgentRegistry.global().get(MAIN_AGENT_ID)).toBeUndefined();
		expect(Settings.current).toBeNull();
		// The next case starts once that teardown has settled, failure and all.
		await begin();
	});
});
