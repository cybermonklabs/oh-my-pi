/**
 * A switch of the interactive mode into a root that the switch reads from its newest compaction on: the to-do HUD's
 * state sync runs while the root's older history is not loaded, from the todo reload and from the observer timer
 * (`#flushObserverUiSync`). It must not throw, and the HUD must show the root's to-do list as the root left it (shown,
 * or dismissed), as it does for a root small enough to be read whole (the control), on file, SQLite and PostgreSQL.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import { createTodoHudStateData } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { fileCliDatabase } from "../helpers/file-cli-database";

const KiB = 1024;
const PHASES: TodoPhase[] = [
	{
		name: "Switch",
		tasks: [
			{ content: "SWITCH-TASK-ALPHA", status: "in_progress" },
			{ content: "SWITCH-TASK-BETA", status: "pending" },
		],
	},
];

type Backend = { name: "file" | "sqlite" | "postgres"; url: string | undefined };
const BACKENDS: Backend[] = [
	{ name: "file", url: "file" },
	{ name: "sqlite", url: "sqlite" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * A root with the to-do list (and the HUD choice `hud`), padding, a compaction keeping the last 24 padding messages,
 * and a last exchange: over 1 MiB for `read: "cut"`, so a switch reads it from its compaction on. With `olderRecord`,
 * the compaction's resume record is one an older build wrote (another reducer digest), which this build refuses.
 */
async function seedRoot(
	storage: SessionStorage,
	cwd: string,
	sessionDir: string,
	read: "cut" | "whole",
	hud?: "dismissed",
	olderRecord = false,
	phases: TodoPhase[] = PHASES,
): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
	manager.appendMessage(reply("planned"));
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases });
	if (hud)
		manager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, createTodoHudStateData(manager.getBranch(), phases, hud));
	const padded: string[] = [];
	for (let n = 0; n < (read === "cut" ? 400 : 40); n++) {
		const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
		padded.push(
			manager.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
		);
	}
	manager.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	manager.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
	manager.appendMessage(reply("the last answer"));
	const file = manager.getSessionFile()!;
	await manager.close();
	if (olderRecord) {
		const lines = (await storage.readText(file)).split("\n");
		const at = lines.findLastIndex(line => line.includes('"type":"compaction"'));
		const compaction = JSON.parse(lines[at]!) as { resume: { reducers: { digest: string } } };
		compaction.resume.reducers.digest = "digest-of-an-older-build";
		lines[at] = JSON.stringify(compaction);
		await storage.writeText(file, lines.join("\n"));
		await storage.drain?.();
	}
	return file;
}

/** A small session to switch to and back from. */
async function seedOther(storage: SessionStorage, cwd: string, sessionDir: string): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage({ role: "user", content: "another session", timestamp: Date.now() });
	const file = manager.getSessionFile()!;
	await manager.close();
	return file;
}

/** This file's PostgreSQL database, shared by its tests. */
const postgres = fileCliDatabase("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL);

/** The storage of `backend` a test writes its sessions through, and the one the session under test opens them with. */
async function openStores(backend: Backend, dir: TempDir, cleanup: AsyncDisposableStack) {
	if (backend.name === "file")
		return { writer: new FileSessionStorage(), storage: new FileSessionStorage(), done: async () => {} };
	const dsn = backend.name === "postgres" ? postgres.dsn : `sqlite://${dir.join("sessions.db")}`;
	const writeClient = new SQL(dsn);
	const writer = await SqlSessionStorage.create({ client: writeClient, claims: false });
	const client = new SQL(dsn);
	cleanup.defer(() => client.end());
	const storage = await SqlSessionStorage.create({ client });
	cleanup.defer(() => storage.drain());
	return {
		writer,
		storage,
		done: async () => {
			await writer.drain();
			await writeClient.end();
		},
	};
}

describe("a switch into a compacted root", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		await initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("@omp-switch-compacted-root-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	for (const backend of BACKENDS) {
		for (const [read, hud] of [
			["cut", undefined],
			["cut", "dismissed"],
			["whole", undefined],
		] as const) {
			const label = `${read === "cut" ? "read from its cut" : "read whole (the control)"}${hud ? `, HUD ${hud}` : ""}`;
			it.skipIf(!backend.url)(
				`on ${backend.name} storage, ${label}: the HUD sync does not throw and shows the root's HUD`,
				async () => {
					using dir = TempDir.createSync(`@omp-switch-${backend.name}-`);
					await using cleanup = new AsyncDisposableStack();
					const stores = await openStores(backend, dir, cleanup);
					const root = await seedRoot(stores.writer, dir.path(), dir.join("sessions"), read, hud);
					await stores.done();
					const run = await switchInto(stores.storage, dir, root);
					cleanup.defer(() => run.stop());
					const shown = JSON.stringify({ errors: run.errors, loaded: run.loadedAtSync, hud: run.hud }, null, 1);
					console.log(`${backend.name} ${label}: ${shown}`);
					// The control: the switch read the root the way the test meant, and the syncs ran before any history load.
					expect(run.loadedAtSync, shown).toBe(read === "whole");
					expect(run.errors, shown).toEqual([]);
					if (hud === "dismissed") {
						expect(run.hud, shown).not.toContain("SWITCH-TASK-ALPHA");
					} else {
						expect(run.hud, shown).toContain("SWITCH-TASK-ALPHA");
						expect(run.hud, shown).toContain("SWITCH-TASK-BETA");
					}
				},
				120_000,
			);
		}

		it.skipIf(!backend.url)(
			`on ${backend.name} storage, a root whose record an older build wrote: admitted before any reader sees it, read whole again on the switch back`,
			async () => {
				using dir = TempDir.createSync(`@omp-switch-older-${backend.name}-`);
				await using cleanup = new AsyncDisposableStack();
				const stores = await openStores(backend, dir, cleanup);
				const root = await seedRoot(stores.writer, dir.path(), dir.join("sessions"), "cut", undefined, true);
				const other = await seedOther(stores.writer, dir.path(), dir.join("sessions"));
				await stores.done();
				const run = await switchInto(stores.storage, dir, root, { owned: true, back: other });
				cleanup.defer(() => run.stop());
				const shown = JSON.stringify(
					{
						errors: run.errors,
						loaded: run.loadedAtSync,
						loadedOnReturn: run.loadedOnReturn,
						hud: run.hud,
					},
					null,
					1,
				);
				console.log(`${backend.name} older record: ${shown}`);
				// No reader met the refused record: the switch read the root whole before exposing it.
				expect(run.errors, shown).toEqual([]);
				expect(run.loadedAtSync, shown).toBe(true);
				expect(run.hud, shown).toContain("SWITCH-TASK-ALPHA");
				// Nothing wrote the record again: the switch back refuses it and reads the root whole again.
				expect(run.loadedOnReturn, shown).toBe(true);
			},
			120_000,
		);
	}

	/**
	 * An interactive mode on a small session of `storage`, switched into `root`; then the HUD's state sync runs from the
	 * observer timer and from the todo reload, and the status line's usage read, before anything loads the root's
	 * history. With `owned`, the session owns its journals as a writer (as `createAgentSession` makes it); with `back`,
	 * the session then switches to `back` and into `root` again, and reports whether that second switch read it whole.
	 * `settings` are the session's; `afterSwitch` runs right after the switch, before anything loads the root's history.
	 */
	async function switchInto(
		storage: SessionStorage,
		dir: TempDir,
		root: string,
		options: {
			owned?: boolean;
			back?: string;
			settings?: Settings;
			/** Runs right after the switch, before anything loads the root's history. */
			afterSwitch?: (mode: InteractiveMode, session: AgentSession) => Promise<void>;
			/** Runs after the first observer is registered and before the switch starts. */
			beforeSwitch?: (mode: InteractiveMode, session: AgentSession) => Promise<void>;
			/**
			 * Stop the status line's scheduled render from reading the session: a test that measures one reader (the
			 * first notification's) then has no second one, whose timer can read at any point of the switch.
			 */
			quietStatusLine?: boolean;
		} = {},
	) {
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "the session before the switch", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const eventBus = new EventBus();
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: options.settings ?? Settings.isolated(),
			modelRegistry,
		});
		if (options.owned) manager.claimForWriting();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, eventBus);
		const stop = async () => {
			mode.stop();
			await session.dispose();
		};
		const errors: string[] = [];
		const capture = (step: string, error: unknown) =>
			errors.push(`${step}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
		// The observer timer runs outside any await of the test: what it throws arrives as an uncaught error.
		const onUncaught = (error: unknown) => capture("observer timer", error);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUncaught);
		try {
			vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
			if (options.quietStatusLine) {
				vi.spyOn(mode.statusLine, "getBandTopBorder").mockReturnValue({ content: "", width: 0, revision: 0 });
				vi.spyOn(mode.statusLine, "render").mockReturnValue([]);
			}
			await mode.init();
			// The first thing that sees the session a switch adopts: the manager's notification of the new file, which
			// the status line follows. Its usage read must find no refused record.
			session.sessionManager.onSessionFileChanged(() => {
				try {
					session.sessionManager.getUsageStatistics();
				} catch (error) {
					capture("usage at the switch's notification", error);
				}
			});
			if (options.beforeSwitch) await options.beforeSwitch(mode, session);
			// The model stays: this run has no provider key to restore the root's model with.
			if (!(await session.switchSession(root, { keepModel: true }))) throw new Error("the switch was cancelled");
			const loadedAtSync = session.sessionManager.isHistoryLoaded();
			if (options.afterSwitch) await options.afterSwitch(mode, session);
			// A subagent's lifecycle change schedules the observer UI sync, whose timer (100 ms) re-syncs the HUD's state.
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "UnrelatedWorker",
				index: 0,
				agent: "task",
				description: "unrelated work",
				status: "completed",
				detached: true,
			});
			await Bun.sleep(300);
			try {
				await mode.reloadTodos();
			} catch (error) {
				capture("todo reload", error);
			}
			try {
				// What the status line's render reads (status-line/component.ts).
				session.sessionManager.getUsageStatistics();
			} catch (error) {
				capture("usage read", error);
			}
			const hud = Bun.stripANSI(mode.todoContainer.render(120).join("\n"));
			let loadedOnReturn: boolean | undefined;
			if (options.back) {
				await session.sessionManager.flush();
				if (!(await session.switchSession(options.back, { keepModel: true })))
					throw new Error("the switch back was cancelled");
				if (!(await session.switchSession(root, { keepModel: true }))) throw new Error("the return was cancelled");
				loadedOnReturn = session.sessionManager.isHistoryLoaded();
			}
			return { errors, loadedAtSync, loadedOnReturn, hud, stop };
		} catch (error) {
			await stop();
			throw error;
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUncaught);
		}
	}
	/**
	 * A switch admits the record before it loads the session, and its workspace probe and its drains await after that:
	 * a declaration bound, or a registered reducer's setting changed, while those run leaves the admitted record one
	 * this build refuses. The switch must read the session whole before its first observer, which reads usage.
	 */
	describe("a record this build refuses only during the switch (file storage)", () => {
		/**
		 * A host reducer whose identity follows a live setting, which every record's digest covers. The switch reads
		 * that identity twice: an admission before the load (`admissionRefusal`), and a last check right before the
		 * first notification (`#resumeRecordRefusal`). With `change`, the setting takes its new value right after the
		 * admission read, so the last check meets it; or from a microtask the last check's own read queues, which
		 * runs before the notification only if something awaits between them. Each case changes the setting once,
		 * at the read whose own stack names it, so no count of reads and no timer decides when it happens.
		 */
		const CHANGES = ["after the admission", "in a microtask of the last check", "none"] as const;
		let change: (typeof CHANGES)[number] = "none";
		let setting = 1;
		let changedAt: string | undefined;
		const raceReducer: SessionReducer<{ count: number }, number, void> = {
			id: "test.switch-race",
			version: 1,
			scope: "file",
			retains: "how many entries the session holds",
			init: () => ({ count: 0 }),
			step: state => {
				state.count++;
			},
			read: state => state.count,
			validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
		};
		registerSessionReducer(raceReducer, {
			settings: () => {
				if (change === "none" || changedAt) return setting;
				// The read that triggers a change still answers with the setting the record was built under: the
				// change is what the NEXT reader meets.
				const answer = setting;
				const stack = new Error().stack ?? "";
				if (change === "after the admission" && stack.includes("admissionRefusal")) {
					changedAt = "admission";
					setting = 2;
					// The last check, by either name: this build's `#resumeRecordRefusal`, or `admitHistory` on a build
					// that awaits it there, so the same probe runs red and green.
				} else if (
					change === "in a microtask of the last check" &&
					(stack.includes("resumeRecordRefusal") || stack.includes("admitHistory"))
				) {
					changedAt = "last check";
					queueMicrotask(() => {
						setting = 2;
					});
				}
				return answer;
			},
		});

		afterEach(() => {
			change = "none";
			setting = 1;
			changedAt = undefined;
		});

		/**
		 * The reader a stub cannot stand in for: the interactive mode's own scheduled render, which reads usage
		 * through the status line and throws where no caller catches it (the CLI's fatal handler takes it). It runs
		 * here while the switch reads the session whole, the read a changed declaration forces, with no
		 * `quietStatusLine`: the other cases stub that render so their assertion is about the first notification
		 * alone, and this one is what covers the reader every session has.
		 */
		it("a scheduled render during the read a changed declaration forces meets no refused record", async () => {
			using dir = TempDir.createSync("@omp-switch-render-");
			await using cleanup = new AsyncDisposableStack();
			const storage = new FileSessionStorage();
			const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut");
			let render: (() => void) | undefined;
			let renders = 0;
			let paused = false;
			let loadedAtRender: boolean | undefined;
			// The read the refusal forces is held open, and a render is asked for inside it: on a build that adopts
			// the cut first, that render reads a session whose record this build refuses.
			/** Hold the first read of the root after the change, and ask for a render inside it. */
			const holdOpen = (args: unknown[]) => {
				if (!changedAt || paused || args[0] !== root) return false;
				paused = true;
				render?.();
				return true;
			};
			const pausing = new Proxy(storage, {
				get(target, property) {
					const value = Reflect.get(target, property, target) as unknown;
					if (typeof value !== "function") return value;
					const call = value as (...a: unknown[]) => unknown;
					if (property === "readChunks") {
						return (...args: unknown[]) => {
							const chunks = call.apply(target, args) as AsyncIterable<Uint8Array>;
							if (!holdOpen(args)) return chunks;
							return (async function* held() {
								await Bun.sleep(300);
								yield* chunks;
							})();
						};
					}
					if (!String(property).startsWith("read")) return call.bind(target);
					return async (...args: unknown[]) => {
						if (holdOpen(args)) await Bun.sleep(300);
						return call.apply(target, args);
					};
				},
			}) as SessionStorage;
			const run = await switchInto(pausing, dir, root, {
				beforeSwitch: async (mode, session) => {
					change = "after the admission";
					render = () => {
						renders++;
						loadedAtRender = session.sessionManager.isHistoryLoaded();
						mode.ui.requestRender();
					};
				},
				afterSwitch: async () => {
					change = "none";
					setting = 1;
				},
			});
			cleanup.defer(() => run.stop());
			const shown = JSON.stringify(
				{ errors: run.errors, loaded: run.loadedAtSync, changedAt, paused, renders, loadedAtRender, hud: run.hud },
				null,
				1,
			);
			// Nothing threw: not the first notification's read, and not the render that ran while the switch read
			// the session whole. An uncaught render error arrives through the process handlers the harness holds.
			expect(run.errors, shown).toEqual([]);
			expect(changedAt, shown).toBe("admission");
			expect(paused, shown).toBe(true);
			// What the render met: a session that holds every entry. The switch reads the session whole before it
			// adopts anything of it, so no scheduled reader meets a cut whose record this build refuses.
			expect(loadedAtRender, shown).toBe(true);
			expect(run.loadedAtSync, shown).toBe(true);
			expect(run.hud, shown).toContain("SWITCH-TASK-ALPHA");
		}, 120_000);

		/**
		 * A declaration bound after the switch leaves the session on its cut with a record this build refuses, and
		 * every scheduled render then reads usage through a record that can answer nothing. The render must show
		 * what it last showed, not take the session down: an uncaught error of a render is fatal to the process.
		 */
		it("a render of a session whose record a later change refuses keeps the session alive", async () => {
			using dir = TempDir.createSync("@omp-switch-render-later-");
			await using cleanup = new AsyncDisposableStack();
			const storage = new FileSessionStorage();
			const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut");
			let rendered: string | undefined;
			let loadedAtRender: boolean | undefined;
			const run = await switchInto(storage, dir, root, {
				afterSwitch: async (mode, session) => {
					// Nothing refused the record during the switch: the session is on its cut, as a resume leaves it.
					expect(session.sessionManager.isHistoryLoaded()).toBe(false);
					setting = 2;
					loadedAtRender = session.sessionManager.isHistoryLoaded();
					rendered = Bun.stripANSI(mode.statusLine.getBandTopBorder(120).content);
					mode.ui.requestRender();
					await Bun.sleep(300);
					setting = 1;
				},
			});
			cleanup.defer(() => run.stop());
			const shown = JSON.stringify({ errors: run.errors, loadedAtRender, rendered, hud: run.hud }, null, 1);
			expect(run.errors, shown).toEqual([]);
			expect(loadedAtRender, shown).toBe(false);
			expect(rendered, shown).toBeString();
		}, 120_000);

		for (const changed of CHANGES) {
			it(
				changed === "none"
					? "keeps the root on its cut when nothing changes (the control)"
					: `the first notification reads no refused record, with the setting changed ${changed}`,
				async () => {
					using dir = TempDir.createSync("@omp-switch-race-");
					await using cleanup = new AsyncDisposableStack();
					const storage = new FileSessionStorage();
					const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut");
					const run = await switchInto(storage, dir, root, {
						// The stub isolates this case's assertion, which is about the first notification's read: the
						// status line's own render, on its timer, can read at any point of the switch. The case
						// above runs without it, and covers that render.
						quietStatusLine: true,
						beforeSwitch: async () => {
							change = changed;
						},
						// The change outlives the switch; the reads this test makes after it are of a session the
						// first notification already saw, so they read the setting its record was built under.
						afterSwitch: async () => {
							change = "none";
							setting = 1;
						},
					});
					cleanup.defer(() => run.stop());
					const shown = JSON.stringify(
						{ case: changed, errors: run.errors, loaded: run.loadedAtSync, changedAt, hud: run.hud },
						null,
						1,
					);
					// The first observer's read of the record did not throw: either the session is read whole first
					// (the last check caught the change before it), or the change has not reached any reader yet (a
					// microtask of that check, with no await between it and the notification).
					expect(run.errors, shown).toEqual([]);
					expect(run.hud, shown).toContain("SWITCH-TASK-ALPHA");
					// A change the last check meets refuses the record, so the switch reads the session whole; with no
					// change the session stays on its cut. A change a microtask of that check makes outlives the
					// switch, so a reader after the notification loads the history, as any later change leaves it.
					if (changed !== "in a microtask of the last check") {
						expect(run.loadedAtSync, shown).toBe(changed === "after the admission");
					}
					expect(changedAt, shown).toBe(
						changed === "none" ? undefined : changed === "after the admission" ? "admission" : "last check",
					);
				},
				120_000,
			);
		}
	});

	describe("the to-do HUD's writes on a root read from its cut (file storage)", () => {
		const CLOSED: TodoPhase[] = PHASES.map(phase => ({
			name: phase.name,
			tasks: phase.tasks.map(task => ({ content: task.content, status: "completed" as const })),
		}));
		const hudStates = (session: AgentSession) =>
			session.sessionManager
				.getBranchFromCut()
				.filter(entry => entry.type === "custom" && entry.customType === TODO_HUD_STATE_CUSTOM_TYPE)
				.map(entry => (entry as { data: { visibility: string; sourceEntryId: string } }).data);

		it("the auto-clear of a closed list records its dismissal without the older history", async () => {
			using dir = TempDir.createSync("@omp-switch-autoclear-");
			const warn = vi.spyOn(logger, "warn");
			const storage = new FileSessionStorage();
			const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut", undefined, false, CLOSED);
			let states: { visibility: string; sourceEntryId: string }[] = [];
			let loadedAfter: boolean | undefined;
			const run = await switchInto(storage, dir, root, {
				settings: Settings.isolated({ "tasks.todoClearDelay": 0 }),
				afterSwitch: async (mode, session) => {
					// The reload shows the closed list and schedules the auto-clear, which records the dismissal.
					await mode.reloadTodos();
					await Bun.sleep(400);
					states = hudStates(session);
					loadedAfter = session.sessionManager.isHistoryLoaded();
				},
			});
			try {
				const warned = warn.mock.calls.filter(call => String(call[0]).includes("TODO HUD"));
				const shown = JSON.stringify({ errors: run.errors, loaded: run.loadedAtSync, loadedAfter, states, warned });
				// The control: the root was read from its cut, and still is once the dismissal was written.
				expect(run.loadedAtSync, shown).toBe(false);
				expect(loadedAfter, shown).toBe(false);
				expect(run.errors, shown).toEqual([]);
				expect(warned, shown).toEqual([]);
				expect(
					states.map(state => state.visibility),
					shown,
				).toEqual(["dismissed"]);
			} finally {
				await run.stop();
			}
		}, 120_000);

		it("both reveal reads work without the older history", async () => {
			using dir = TempDir.createSync("@omp-switch-reveal-");
			const warn = vi.spyOn(logger, "warn");
			const storage = new FileSessionStorage();
			const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut", "dismissed");
			let first: { visibility: string; sourceEntryId: string }[] = [];
			let revealed: { visibility: string; sourceEntryId: string }[] = [];
			let snapshotId = "";
			let loadedAfter: boolean | undefined;
			const run = await switchInto(storage, dir, root, {
				afterSwitch: async (mode, session) => {
					await mode.reloadTodos();
					// The first read: the shown list is the newest snapshot, so the reveal is recorded at once.
					mode.setTodoExpanded(true);
					first = hudStates(session).filter(state => state.visibility === "revealed");
					// The second read: the shown list is no snapshot yet, so the reveal waits for persistence; its
					// snapshot is written while that wait is in flight, and the settled read must record it.
					const later: TodoPhase[] = [
						{ name: "Later", tasks: [{ content: "written while settling", status: "pending" }] },
					];
					mode.todoPhases = later;
					mode.setTodoExpanded(true);
					snapshotId = session.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: later });
					await Bun.sleep(300);
					revealed = hudStates(session).filter(state => state.visibility === "revealed");
					loadedAfter = session.sessionManager.isHistoryLoaded();
				},
			});
			try {
				const warned = warn.mock.calls.filter(call => String(call[0]).includes("TODO HUD"));
				const shown = JSON.stringify({
					errors: run.errors,
					loaded: run.loadedAtSync,
					loadedAfter,
					first,
					revealed,
					snapshotId,
					warned,
				});
				expect(run.loadedAtSync, shown).toBe(false);
				expect(loadedAfter, shown).toBe(false);
				expect(run.errors, shown).toEqual([]);
				expect(warned, shown).toEqual([]);
				// One reveal from each read: the first for the root's snapshot, the settled one for the new snapshot.
				expect(first.length, shown).toBe(1);
				expect(revealed.length, shown).toBe(2);
				expect(revealed.at(-1)?.sourceEntryId, shown).toBe(snapshotId);
			} finally {
				await run.stop();
			}
		}, 120_000);
	});
});
