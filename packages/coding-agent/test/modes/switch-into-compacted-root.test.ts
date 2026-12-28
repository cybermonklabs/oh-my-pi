/**
 * A switch of the interactive mode into a root that the switch reads from its newest compaction on: the to-do HUD's
 * state sync runs while the root's older history is not loaded, from the todo reload and from the observer timer
 * (`#flushObserverUiSync`). It must not throw, and the HUD must show the root's to-do list as the root left it (shown,
 * or dismissed), as it does for a root small enough to be read whole (the control), on file, SQLite and PostgreSQL.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import { createTodoHudStateData } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { FooterComponent } from "@oh-my-pi/pi-tui/status-line/footer";
import * as statusLineHostModule from "@oh-my-pi/pi-tui/status-line/host";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { fileCliDatabase } from "../helpers/file-cli-database";
import { type LeaseDb, openLeaseDb, STILL, transcript, until, userTurn } from "../session/sql-session-lease-fixture";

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

/** How `call` ended: `"resolved"`, or the message it rejected with. */
async function outcome(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
}

/** `OMP_SESSION_EXCLUSIVE=1` until disposed, as a pod's launcher sets it for the whole process. */
function exclusive(): Disposable {
	const before = process.env.OMP_SESSION_EXCLUSIVE;
	process.env.OMP_SESSION_EXCLUSIVE = "1";
	return {
		[Symbol.dispose]() {
			if (before === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
			else process.env.OMP_SESSION_EXCLUSIVE = before;
		},
	};
}

/**
 * Hold `storage`'s release of its claims, which an exclusive stop awaits before it ends the process, until disposed:
 * `reached` turns true once a stop got there. The stop stays parked, so it never ends the test's process.
 */
function holdClaimRelease(storage: SqlSessionStorage): Disposable & { reached: boolean } {
	const own = Object.getOwnPropertyDescriptor(storage, "releaseHeldClaims");
	if (!own) throw new Error("the store has no release of its claims to hold");
	const hold = {
		reached: false,
		[Symbol.dispose]() {
			Object.defineProperty(storage, "releaseHeldClaims", own);
		},
	};
	Object.defineProperty(storage, "releaseHeldClaims", {
		value: () => {
			hold.reached = true;
			return new Promise<void>(() => {});
		},
	});
	return hold;
}

/** Let a second store take the lease of session `id` at `file` over. Returns the taker's release. */
async function takeOver(db: LeaseDb, id: string, file: string): Promise<() => void> {
	const taker = await db.open({ lease: STILL });
	for (let tries = 0; tries < 40; tries++) {
		await db.ageLease(id, 3_600_000);
		const release = await taker.acquireSessionClaim?.(id, file);
		if (release) return release;
	}
	throw new Error("the second store never took the lease over");
}

/** Each member a caller can reach on `target`: the methods and getters of its class chain, and its function fields. */
function entryPoints(target: object): Map<string, (on: object) => unknown> {
	const points = new Map<string, (on: object) => unknown>();
	for (
		let proto = Object.getPrototypeOf(target);
		proto && proto !== Object.prototype;
		proto = Object.getPrototypeOf(proto)
	) {
		for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
			if (name === "constructor" || points.has(name)) continue;
			const { get, value } = descriptor;
			if (get) points.set(name, on => get.call(on));
			else if (typeof value === "function") points.set(name, on => value.call(on, 120));
		}
	}
	for (const [name, value] of Object.entries(target)) {
		if (typeof value === "function" && !points.has(name)) points.set(name, on => Reflect.get(on, name).call(on, 120));
	}
	return points;
}

/**
 * Run `call` and record in `failures` what it throws, now or from the promise it returns, that is a read of history
 * the session does not hold. Any other failure (a member that takes no width) is not what the render rows measure.
 */
function recordHistoryFailure(failures: string[], label: string, call: () => unknown): void {
	const note = (error: unknown) => {
		if (error instanceof Error && error.name === "SessionHistoryNotLoadedError")
			failures.push(`${label}: ${error.message}`);
	};
	try {
		const result = call();
		if (result instanceof Promise) result.catch(note);
	} catch (error) {
		note(error);
	}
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
		/** Runs where the change after the admission lands: after the first read, before the read the change forces. */
		let onChange: (() => void) | undefined;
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
					onChange?.();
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
			onChange = undefined;
		});

		/**
		 * The whole read a refused record forces is judged as the first read is. Another writer replaces the root
		 * after the switch's first read and before that whole read: a header this build cannot read refuses the
		 * switch and leaves every byte of the file, and a header naming another project moves the switch there.
		 */
		for (const replacement of ["nothing (the control)", "a malformed header", "a header naming another project"]) {
			it(`a refused record's whole read is checked like the first: root replaced with ${replacement}`, async () => {
				using dir = TempDir.createSync("@omp-switch-replaced-");
				const storage = new FileSessionStorage();
				const projectA = dir.join("project-A");
				const projectB = dir.join("project-B");
				fs.mkdirSync(projectA);
				fs.mkdirSync(projectB);
				const root = await seedRoot(storage, projectA, dir.join("sessions"), "cut");
				const original = await storage.readText(root);
				const replaced =
					replacement === "a malformed header"
						? original.replace('"type":"session"', '"type":"badhead"')
						: replacement === "a header naming another project"
							? original.replace(`"cwd":${JSON.stringify(projectA)}`, `"cwd":${JSON.stringify(projectB)}`)
							: original;
				expect(replaced === original).toBe(replacement === "nothing (the control)");
				onChange = () => storage.writeTextSync(root, replaced);
				const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, {
					suppressBreadcrumb: true,
				});
				await manager.ensureOnDisk();
				const from = manager.getSessionFile();
				let notices = 0;
				manager.onSessionFileChanged(() => notices++);
				try {
					change = "after the admission";
					const result = await outcome(manager.setSessionFile(root, { admit: true }));
					const stored = await storage.readText(root);
					const shown = JSON.stringify({
						replacement,
						changedAt,
						result,
						notices,
						file: manager.getSessionFile() === from ? "the one it had" : manager.getSessionFile(),
						cwd: manager.getCwd(),
						recorded: manager.getRecordedCwd(),
						loaded: manager.isHistoryLoaded(),
						bytes: { replaced: replaced.length, stored: stored.length },
					});
					// The control that the switch read the root whole: the change refused its record at the last check.
					expect(changedAt, shown).toBe("admission");
					if (replacement === "a malformed header") {
						expect(result, shown).toContain("malformed");
						expect(notices, shown).toBe(0);
						expect(manager.getSessionFile(), shown).toBe(from);
						expect(stored === replaced, shown).toBe(true);
						return;
					}
					expect(result, shown).toBe("resolved");
					expect(manager.isHistoryLoaded(), shown).toBe(true);
					const project = replacement === "nothing (the control)" ? projectA : projectB;
					expect(manager.getRecordedCwd(), shown).toBe(project);
					expect(manager.getCwd(), shown).toBe(project);
					if (replacement !== "nothing (the control)") expect(stored === replaced, shown).toBe(true);
				} finally {
					await manager.close();
				}
			});
		}

		/**
		 * An exclusive stop of the session the switch leaves refuses the switch whichever read it lands in: the first
		 * read, or the whole read a refused record forces. Another store takes the left session's lease over, and a
		 * turn appended during the read meets that takeover and stops the session (OMP_SESSION_EXCLUSIVE=1); the
		 * switch must then open no other session, and the session keeps reporting the turn it could not save.
		 */
		for (const when of ["nothing stops it (the control)", "during the first read", "during the whole read"]) {
			it.skipIf(!process.env.OMP_TEST_SQL_POSTGRES_URL)(
				`an exclusive stop ${when} of a switch whose record the last check refuses`,
				async () => {
					using _exclusive = exclusive();
					await using db = await openLeaseDb("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL!);
					const writer = await db.open({ claims: false });
					const root = await seedRoot(writer, db.dir.path(), db.dir.join("sessions"), "cut");
					const leftId = "01a1f700-0000-7000-8000-000000000001";
					const left = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00Z_${leftId}.jsonl`);
					await writer.writeText(left, transcript(leftId, "before"));
					await writer.drain();
					const storage = await db.open({ lease: STILL });
					using hold = holdClaimRelease(storage);
					const manager = await SessionManager.open(left, path.dirname(left), storage, {
						suppressBreadcrumb: true,
					});
					await manager.claimOpenedSession();
					const release = when === "nothing stops it (the control)" ? () => {} : await takeOver(db, leftId, left);
					let injected: string | undefined;
					let held = false;
					const inject = async () => {
						if (when === "nothing stops it (the control)") return;
						manager.appendMessage(userTurn("a turn during the read"));
						await until(() => hold.reached, 5000, { what: "the exclusive stop" });
						held = manager.isExclusiveStopped();
					};
					const reads = storage as unknown as Record<string, (...args: unknown[]) => unknown>;
					for (const method of ["readText", "readChunks", "readTextFrom", "readStart", "readBytes", "readTail"]) {
						const own = reads[method];
						if (typeof own !== "function") continue;
						Object.defineProperty(storage, method, {
							configurable: true,
							value: (...args: unknown[]) => {
								// The first read of the root, or the first after the change that forces the whole read.
								if (injected || args[0] !== root || (!changedAt && when !== "during the first read")) {
									return own.apply(storage, args);
								}
								injected = method;
								if (method === "readChunks") {
									return (async function* () {
										await inject();
										yield* own.apply(storage, args) as AsyncIterable<Uint8Array>;
									})();
								}
								return inject().then(() => own.apply(storage, args));
							},
						});
					}
					change = "after the admission";
					const switched = await outcome(manager.setSessionFile(root, { claim: { waitMs: 0 }, admit: true }));
					const onFile = manager.getSessionFile();
					const flushed = await outcome(manager.flush());
					const closed = await outcome(manager.close());
					const rootRow = await db.row(root);
					release();
					const shown = JSON.stringify({
						when,
						injected,
						held,
						changedAt,
						switched,
						flushed,
						closed,
						stopped: hold.reached,
						on: onFile === left ? "the session left" : onFile === root ? "the root" : onFile,
						rootHasTurn: rootRow?.content.includes("a turn during the read"),
					});
					expect(injected, shown).toBeDefined();
					if (when === "nothing stops it (the control)") {
						expect(changedAt, shown).toBe("admission");
						expect(switched, shown).toBe("resolved");
						expect(onFile, shown).toBe(root);
						return;
					}
					if (when === "during the whole read") expect(changedAt, shown).toBe("admission");
					expect(held, shown).toBe(true);
					expect(switched, shown).toContain("opens no other session");
					expect(onFile, shown).toBe(left);
					expect(flushed, shown).toContain("stops");
					expect(closed, shown).toContain("stops");
					expect(rootRow?.content.includes("a turn during the read"), shown).toBe(false);
				},
				30_000,
			);
		}

		/**
		 * Every renderer entry point of the status bar, the footer and the preview, and every callback the bar installs
		 * in an editor, draws a session that answers no history read. The entry points come from the objects at run
		 * time, not from a list or the source: each method and getter of the class chain and each function field of an
		 * instance, called on a fresh instance, new and drawn once while the session answered. The session's own reads
		 * throw however a path reaches them (bound early, by bracket, or eagerly in a guard's argument): a record a
		 * later change refuses answers none of them.
		 */
		it("every renderer entry point and installed editor callback draws a session without history", async () => {
			using dir = TempDir.createSync("@omp-switch-render-paths-");
			await using cleanup = new AsyncDisposableStack();
			const storage = new FileSessionStorage();
			const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut");
			const thrown: string[] = [];
			const called: string[] = [];
			let footerKept: boolean | undefined;
			let otherFailure: string | undefined;
			const run = await switchInto(storage, dir, root, {
				afterSwitch: async (mode, session) => {
					const manager = session.sessionManager;
					expect(manager.isHistoryLoaded()).toBe(false);
					const kinds = [
						["bar", () => new StatusLineComponent(session, statusLineHost)],
						["footer", () => new FooterComponent(session, statusLineHost)],
					] as const;
					try {
						for (const [kind, create] of kinds) {
							const probe = create();
							const points = entryPoints(probe);
							probe.dispose();
							for (const [name, point] of points) {
								for (const drawn of [false, true]) {
									const target = create();
									try {
										if (drawn) target.render(120);
										setting = 2;
										const label = `${drawn ? "a drawn" : "a new"} ${kind}.${name}`;
										called.push(label);
										recordHistoryFailure(thrown, label, () => point(target));
									} finally {
										setting = 1;
										if (name !== "dispose") target.dispose();
									}
								}
							}
						}
						type Attach = Parameters<StatusLineComponent["attachToEditor"]>;
						for (const statusAttachment of ["top-border", "top-band", "top-rule-chip", "none"] as const) {
							for (const drawn of [false, true]) {
								const bar = new StatusLineComponent(session, statusLineHost);
								let provider: ((width: number) => unknown) | undefined;
								const editor = {
									composerFacts: undefined as { describeComposerFacts(): unknown } | undefined,
									isAutocompleteActive: () => false,
									setTopBorderProvider: (next?: (width: number) => unknown) => {
										provider = next;
									},
									setTopBorder: () => {},
								};
								const style = { statusAttachment, bottomBar: "standalone", bottomBarGap: 0 };
								try {
									bar.attachToEditor(editor as unknown as Attach[0], style as unknown as Attach[1]);
									if (drawn) {
										provider?.(120);
										editor.composerFacts?.describeComposerFacts();
									}
									setting = 2;
									const label = `${drawn ? "a drawn" : "a new"} editor (${statusAttachment})`;
									called.push(label);
									recordHistoryFailure(thrown, `${label} top border`, () => provider?.(120));
									recordHistoryFailure(thrown, `${label} composer facts`, () =>
										editor.composerFacts?.describeComposerFacts(),
									);
								} finally {
									setting = 1;
									bar.dispose();
								}
							}
						}
						const footer = new FooterComponent(session, statusLineHost);
						try {
							const before = footer.render(120);
							setting = 2;
							// The state the row is about: the session answers none of these reads.
							let refused: unknown;
							try {
								manager.getUsageStatistics();
							} catch (error) {
								refused = error;
							}
							expect(refused instanceof Error ? refused.name : refused).toBe("SessionHistoryNotLoadedError");
							// What a render cannot read stands in from the last answer: the footer draws what it drew.
							footerKept = Bun.deepEquals(footer.render(120), before);
							// Every other failure is still thrown.
							const failing = vi.spyOn(manager, "getUsageStatistics").mockImplementation(() => {
								throw new Error("not a history read");
							});
							try {
								footer.render(120);
							} catch (error) {
								otherFailure = error instanceof Error ? error.message : String(error);
							} finally {
								failing.mockRestore();
							}
							// The mode's own scheduled render through the editor it installed, which no caller catches:
							// what it throws reaches run.errors. The TUI draws that frame on its own timer, which this
							// harness does not fake (as the cases below); a promise a member returned settles meanwhile.
							mode.ui.requestRender();
							await Bun.sleep(300);
						} finally {
							footer.dispose();
						}
					} finally {
						setting = 1;
					}
				},
			});
			cleanup.defer(() => run.stop());
			const shown = JSON.stringify({ thrown, errors: run.errors, footerKept, otherFailure, called });
			// The row is not blind: it called the entry points the guard is for (ANSI, Tern, the native preview, the
			// native footer and the ANSI one) and the editor callbacks, new and drawn.
			expect(called, shown).toEqual(
				expect.arrayContaining([
					"a new bar.render",
					"a drawn bar.describeComposerFacts",
					"a new bar.describePreview",
					"a new bar.getStandaloneTopBorder",
					"a new footer.describe",
					"a drawn footer.render",
					"a new editor (top-rule-chip)",
					"a drawn editor (top-band)",
				]),
			);
			expect(thrown, shown).toEqual([]);
			expect(run.errors, shown).toEqual([]);
			expect(footerKept, shown).toBe(true);
			expect(otherFailure, shown).toBe("not a history read");
		}, 120_000);

		/**
		 * What the guard answers a render (status-line/host's readSessionHistory). While the session is without its
		 * history, a refused read gets the last answer of the same journal at the same read and body revisions (and,
		 * for context use and the prompt cache, the same branch), or the neutral value: never another journal's (a
		 * copy under the same header id), another cut's (a new read revision), another branch's, nor any answer for a
		 * session that names no journal. Any other failure, and any failure of a session that holds its history, is
		 * thrown.
		 */
		it("the guard stands in only with the same journal's answer for the same entries", () => {
			// A namespace import: a build without the guard still loads this file, and only this row fails there.
			const { readSessionHistory } = statusLineHostModule;
			expect(typeof readSessionHistory, "status-line/host exports readSessionHistory").toBe("function");
			const first = {};
			const manager = {
				loaded: false,
				journal: first,
				readRevision: 1,
				bodyRevision: 0,
				leaf: "a",
				isHistoryLoaded() {
					return this.loaded;
				},
				getJournal() {
					return this.journal;
				},
				getLeafId() {
					return this.leaf;
				},
			};
			const refused = (): string => {
				throw new SessionHistoryNotLoadedError("read core.usage");
			};
			const attempt = (
				what: "usage" | "context",
				reader: () => string,
				on: Parameters<typeof readSessionHistory>[0] = manager,
			): string => {
				try {
					return readSessionHistory(on, what, reader, "none");
				} catch (error) {
					return `thrown ${error instanceof Error ? error.name : String(error)}`;
				}
			};
			const seen: Record<string, string> = {};
			seen.cold = attempt("usage", refused);
			seen.answered = attempt("usage", () => "the first journal's usage");
			seen.warm = attempt("usage", refused);
			seen.other = attempt("usage", () => {
				throw new Error("not a history read");
			});
			attempt("context", () => "branch a's context");
			seen.sameBranch = attempt("context", refused);
			manager.leaf = "b";
			seen.anotherBranch = attempt("context", refused);
			seen.usageOnAnotherBranch = attempt("usage", refused);
			manager.bodyRevision = 1;
			seen.rewritten = attempt("usage", refused);
			manager.bodyRevision = 0;
			manager.readRevision = 2;
			seen.anotherCut = attempt("usage", refused);
			manager.readRevision = 1;
			manager.journal = {};
			seen.anotherJournal = attempt("usage", refused);
			manager.journal = first;
			const adapter = { isHistoryLoaded: () => false };
			attempt("usage", () => "an adapter's usage", adapter);
			seen.noJournal = attempt("usage", refused, adapter);
			manager.loaded = true;
			seen.whole = attempt("usage", refused);
			expect(seen).toEqual({
				cold: "none",
				answered: "the first journal's usage",
				warm: "the first journal's usage",
				other: "thrown Error",
				sameBranch: "branch a's context",
				anotherBranch: "none",
				usageOnAnotherBranch: "the first journal's usage",
				rewritten: "none",
				anotherCut: "none",
				anotherJournal: "none",
				noJournal: "none",
				whole: "thrown SessionHistoryNotLoadedError",
			});
		});

		/**
		 * The guard on real sessions: what stands in for a refused usage read is the answer of the cut held, never
		 * the answer of another session or of an older cut at the same path and header id.
		 */
		for (const which of ["the same cut", "another session", "a new cut at the same path and id"] as const) {
			it(`the usage a render stands in with follows the loaded cut: ${which}`, async () => {
				using dir = TempDir.createSync("@omp-switch-guard-cut-");
				const storage = new FileSessionStorage();
				const root = await seedRoot(storage, dir.path(), dir.join("sessions"), "cut");
				const other =
					which === "another session" ? await seedRoot(storage, dir.path(), dir.join("sessions"), "cut") : root;
				const reader = await SessionManager.open(root, undefined, storage, { suppressBreadcrumb: true });
				const none = { input: 0, cost: 0 };
				const read = () => {
					const { input, cost } = reader.getUsageStatistics();
					return { input, cost };
				};
				const usage = () => statusLineHostModule.readSessionHistory(reader, "usage", read, none);
				const revision = reader.readRevision;
				try {
					expect(reader.isHistoryLoaded()).toBe(false);
					const before = usage();
					expect(before.input).toBeGreaterThan(0);
					if (which === "a new cut at the same path and id") {
						const writer = await SessionManager.open(root, undefined, storage, { suppressBreadcrumb: true });
						try {
							await writer.loadHistory("write a replacement compaction");
							const anchor = writer.appendMessage({ role: "user", content: "new cut", timestamp: Date.now() });
							const answer = reply("new bill");
							answer.usage.input = 902;
							answer.usage.cost.total = 7;
							writer.appendMessage(answer);
							writer.appendCompaction("new summary", undefined, anchor, 1000);
						} finally {
							await writer.close();
						}
					}
					if (which !== "the same cut") {
						await reader.setSessionFile(other, { admit: true });
						expect(reader.readRevision).toBeGreaterThan(revision);
					}
					expect(reader.isHistoryLoaded()).toBe(false);
					setting = 2;
					expect(() => reader.getUsageStatistics()).toThrow(SessionHistoryNotLoadedError);
					const during = usage();
					expect(during, JSON.stringify({ before, during })).toEqual(which === "the same cut" ? before : none);
				} finally {
					await reader.close();
				}
			});
		}

		/**
		 * A read from a compaction's cut reads the session's head, then its suffix: both must be of one revision of
		 * the file, on every attempt. Another writer replaces the file between the reads with one of the same size and
		 * header id but another cwd and other entries (twice, for strict open's retry); the session must hold the
		 * replacement's header and entries together, as a whole read of it would.
		 */
		const HEAD_CASES = [
			"a stable switch (the control)",
			"strict open",
			"default open",
			"an admitted switch",
			"strict open, replaced twice",
		] as const;
		for (const which of HEAD_CASES) {
			it(`a cut read binds the head to the suffix it read: ${which}`, async () => {
				using dir = TempDir.createSync("@omp-switch-cut-head-");
				const storage = new FileSessionStorage();
				const projects = ["project-a", "project-b", "project-c"].map(name => dir.join(name));
				for (const project of projects) fs.mkdirSync(project);
				const root = await seedRoot(storage, projects[0]!, dir.join("sessions"), "cut");
				const old = await storage.readText(root);
				const cwdOf = (cwd: string) => `"cwd":${JSON.stringify(cwd)}`;
				const replacements = [1, 2].map(n =>
					old.replace(cwdOf(projects[0]!), cwdOf(projects[n]!)).replace("the last answer", `the answer of ${n}`),
				);
				for (const replacement of replacements) {
					expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(old));
				}
				const writes =
					which === "a stable switch (the control)"
						? []
						: which === "strict open, replaced twice"
							? replacements
							: replacements.slice(0, 1);
				const read = storage.readChunks.bind(storage);
				let suffixReads = 0;
				const chunks = (file: string, from?: number, view?: "stored", max?: number) => {
					if (file === root && from && from > 0) {
						const next = writes[suffixReads++];
						if (next) storage.writeTextSync(root, next);
					}
					return view === "stored" ? read(file, from!, view, max) : read(file, from);
				};
				const spy = vi.spyOn(storage, "readChunks").mockImplementation(chunks as typeof storage.readChunks);
				let manager: SessionManager | undefined;
				try {
					if (which === "an admitted switch" || which === "a stable switch (the control)") {
						manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, {
							suppressBreadcrumb: true,
						});
						await manager.setSessionFile(root, { admit: true });
					} else {
						manager = await SessionManager.open(root, undefined, storage, {
							throwIfMissing: which !== "default open",
							suppressBreadcrumb: true,
						});
					}
					const last = writes.length;
					const answer = last === 0 ? "the last answer" : `the answer of ${last}`;
					const project = path.basename(projects[last]!);
					const tail = JSON.stringify(manager.getBranchFromCut().findLast(entry => entry.type === "message"));
					const seen = {
						suffixReads,
						answer: tail.includes(answer),
						recorded: path.basename(manager.getRecordedCwd() ?? ""),
						runtime: path.basename(manager.getCwd()),
					};
					// The control that each replacement landed in a suffix read.
					expect(suffixReads, JSON.stringify(seen)).toBeGreaterThanOrEqual(Math.max(1, last));
					expect(await storage.readText(root)).toBe(last === 0 ? old : replacements[last - 1]!);
					expect(seen).toEqual({ suffixReads, answer: true, recorded: project, runtime: project });
				} finally {
					spy.mockRestore();
					await manager?.close();
				}
			});
		}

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
