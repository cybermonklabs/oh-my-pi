/**
 * `omp --resume <id>` of a session that a resume reads from its newest compaction on, through the real CLI in a
 * terminal, with no extension and no custom tool, on file, SQLite and PostgreSQL storage. The interactive mode's
 * startup reads the to-do HUD's state and the Vibe workers to restore; the entries those come from lie before the
 * compaction's cut. The resume must start with a usable prompt, the to-do list and its HUD choice as the session left
 * them, and its Vibe worker parked, as the same session read whole does.
 *
 * Each CLI child runs with `test/helpers/history-reads-preload.ts`, which reports how it opened the session (from the
 * cut or whole), every call of a reader that needs the entries before the cut, and the agents it registered.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	USER_TODO_EDIT_CUSTOM_TYPE,
	TODO_HUD_STATE_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	encodeReducerState,
	type SessionReducerSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createTodoHudStateData } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";
import { SQL } from "bun";
import { type HistoryReadsReport, readHistoryReads } from "../helpers/history-reads-preload";
import { fileCliDatabase } from "../helpers/file-cli-database";

const SOURCE = path.resolve(import.meta.dir, "../../src");
const PRELOAD = path.resolve(import.meta.dir, "../helpers/history-reads-preload.ts");
const MODEL = { provider: "fixture", id: "fresh" };
/** The last reply of every session: the resumed transcript shows it once startup has run. */
const LAST_ANSWER = "LAST-ANSWER-4e1f";
const PHASES: TodoPhase[] = [
	{
		name: "Resume",
		tasks: [
			{ content: "HUD-TASK-ALPHA", status: "in_progress" },
			{ content: "HUD-TASK-BETA", status: "pending" },
		],
	},
];
/** The Vibe worker every session spawned before its cut, and that settled its first turn there. */
const WORKER = "ResumeWorker";
const KiB = 1024;

interface Store {
	name: "file" | "sqlite" | "postgres";
	/** Undefined: the store's server is not configured for this run. */
	url: string | undefined;
}

const STORES: Store[] = [
	{ name: "file", url: "file" },
	{ name: "sqlite", url: "sqlite" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];

/** This file's PostgreSQL database, shared by its tests. */
const postgres = fileCliDatabase("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL);

/** The storage a test writes its session through, the environment that points the CLI at the same store, and its release. */
interface OpenedStore {
	storage: SessionStorage;
	env: Record<string, string>;
	/** Let go of the writer, so the CLI is the store's only client. */
	release(): Promise<void>;
	/** A new client of the store, to read what the CLI wrote once it exited. */
	reader(): Promise<SessionStorage>;
	[Symbol.asyncDispose](): Promise<void>;
}

async function openStore(store: Store, dir: TempDir): Promise<OpenedStore> {
	if (store.name === "file") {
		return {
			storage: new FileSessionStorage(),
			env: {},
			release: async () => {},
			reader: async () => new FileSessionStorage(),
			[Symbol.asyncDispose]: async () => {},
		};
	}
	const dsn = store.name === "postgres" ? postgres.dsn : `sqlite://${dir.join("sessions.db")}`;
	const dsnFile = dir.join("dsn");
	await Bun.write(dsnFile, `${dsn}\n`);
	const client = new SQL(dsn);
	const storage = await SqlSessionStorage.create({ client, claims: false });
	let released = false;
	const release = async () => {
		if (released) return;
		released = true;
		await storage.drain();
		await client.end();
	};
	const readers: SQL[] = [];
	return {
		storage,
		env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
		release,
		reader: async () => {
			const reading = new SQL(dsn);
			readers.push(reading);
			return SqlSessionStorage.create({ client: reading, claims: false });
		},
		[Symbol.asyncDispose]: async () => {
			await release();
			for (const reading of readers) await reading.end();
		},
	};
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/** What a seeded session is. */
interface SessionShape {
	/** `cut`: over 1 MiB, so a resume reads it from its compaction on; `whole`: small, so a resume reads it whole. */
	read: "cut" | "whole";
	/** The HUD choice recorded for the to-do list before the cut, if any. */
	hud?: "dismissed";
	/** Whether a Vibe worker spawned and settled its first turn before the cut. */
	worker: boolean;
	/** Whether every task of the to-do list is closed, so the HUD clears itself (`tasks.todoClearDelay`). */
	closed?: boolean;
	/**
	 * Damage done to the stored `core.vibe-lifecycle` state of the compaction's record: its branch order names a worker
	 * it holds no state of (`dangling`), its worker's branch state lacks the spawn (`malformed`), or a second scope of
	 * the same owner comes before the real one, which the read's first match answers from: an empty one (`duplicate`)
	 * or a copy of the real scope (`twin`).
	 */
	damage?: "dangling" | "malformed" | "duplicate" | "twin";
}

interface Seeded {
	id: string;
	file: string;
	/** The Vibe worker's transcript. */
	workerFile: string;
	/** The to-do list's snapshot entry, which a HUD choice names. */
	todoEntryId: string;
}

/** {@link PHASES} with every task completed. */
const CLOSED_PHASES: TodoPhase[] = PHASES.map(phase => ({
	name: phase.name,
	tasks: phase.tasks.map(task => ({ content: task.content, status: "completed" as const })),
}));

/**
 * A session in `sessionDir` of `storage`: the to-do list (and the HUD choice `shape` names), a Vibe worker spawned and
 * settled, padding, then a compaction keeping the last 24 padding messages, a request, and {@link LAST_ANSWER}.
 */
async function seed(storage: SessionStorage, cwd: string, sessionDir: string, shape: SessionShape): Promise<Seeded> {
	const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
	manager.appendModelChange(`${MODEL.provider}/${MODEL.id}`);
	await manager.ensureOnDisk();
	const sessionId = manager.getSessionId();
	manager.appendMessage(user("start the work"));
	manager.appendMessage(reply("planned"));
	const todoEntryId = manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
		phases: shape.closed ? CLOSED_PHASES : PHASES,
	});
	if (shape.hud) {
		const choice = createTodoHudStateData(manager.getBranch(), PHASES, shape.hud);
		if (!choice) throw new Error("The HUD choice names no to-do snapshot");
		manager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, choice);
	}
	if (shape.worker) {
		const lifecycle = { version: VIBE_LIFECYCLE_VERSION, id: WORKER, ownerId: "Main", parentSessionId: sessionId };
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
			...lifecycle,
			action: "spawn",
			cli: "fast",
			agent: "sonic",
			childSessionFile: `${WORKER}.jsonl`,
			createdAt: Date.now(),
		});
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...lifecycle, action: "turn-started", turn: 1 });
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...lifecycle, action: "turn-settled", turn: 1 });
	}
	const padded: string[] = [];
	const count = shape.read === "cut" ? 360 : 40;
	for (let n = 0; n < count; n++) {
		const text = `p${n} `.repeat(KiB);
		padded.push(manager.appendMessage(n % 2 === 0 ? user(text) : reply(text)));
	}
	manager.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	manager.appendMessage(user("the last request"));
	manager.appendMessage(reply(LAST_ANSWER));
	const file = manager.getSessionFile()!;
	await manager.close();
	const workerFile = path.join(file.slice(0, -".jsonl".length), `${WORKER}.jsonl`);
	// Only a session with a worker has its transcript: the roster scan at startup lists any transcript it finds.
	if (shape.worker) {
		const timestamp = new Date().toISOString();
		await storage.writeText(
			workerFile,
			`${[
				{ type: "session", version: 3, id: crypto.randomUUID(), timestamp, cwd },
				{
					type: "session_init",
					id: "init",
					parentId: null,
					timestamp,
					systemPrompt: "worker",
					tools: [],
					agent: "sonic",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
	}
	if (shape.damage) {
		const lines = (await storage.readText(file)).split("\n");
		const at = lines.findLastIndex(line => line.includes('"type":"compaction"'));
		const compaction = JSON.parse(lines[at]!) as { resume: { reducers: SessionReducerSnapshot } };
		const snapshot = compaction.resume.reducers;
		const state = decodeReducerState(snapshot, "core.vibe-lifecycle") as {
			scopes: {
				ownerId: string;
				parentSessionId: string;
				branchOrder: string[];
				tombstoneOrder: string[];
				workers: { id: string; onBranch?: unknown }[];
			}[];
		};
		const scope = state.scopes[0]!;
		if (shape.damage === "dangling") scope.branchOrder.push("GhostWorker");
		else if (shape.damage === "duplicate") {
			state.scopes.unshift({
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				workers: [],
				branchOrder: [],
				tombstoneOrder: [],
			});
		} else if (shape.damage === "twin") {
			state.scopes.unshift(structuredClone(scope));
		} else scope.workers.find(worker => worker.id === WORKER)!.onBranch = { turnCount: 1 };
		snapshot.states["core.vibe-lifecycle"] = encodeReducerState(state);
		lines[at] = JSON.stringify(compaction);
		await storage.writeText(file, lines.join("\n"));
	}
	// The control: a resume of this session reads it the way `shape` says. Unit S 5.1: on SQL storage (a storage that
	// compares tags) a resume from the cut also reads the entries before the cut, at the revision it adopts.
	const opened = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
	try {
		expect(opened.isHistoryLoaded(), "a resume of the seeded session reads it from its cut").toBe(
			shape.read === "whole" || storage.comparesTags === true,
		);
	} finally {
		await opened.close();
	}
	return { id: sessionId, file, workerFile, todoEntryId };
}

/** The CLI's home: a default model on a loopback port nothing answers, and no setup, update check or telemetry. */
async function writeHome(home: string, settings: Record<string, unknown> = {}): Promise<void> {
	const agentDir = path.join(home, ".omp", "agent");
	await Bun.write(
		path.join(agentDir, "models.yml"),
		JSON.stringify({
			providers: {
				[MODEL.provider]: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: MODEL.id,
							name: "Fresh",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 131072,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	await Bun.write(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			modelRoles: { default: `${MODEL.provider}/${MODEL.id}` },
			retry: { enabled: false, modelFallback: false },
			compaction: { enabled: false },
			startup: { showSplash: false, setupWizard: false, changelogMode: "hidden", checkUpdate: false },
			marketplace: { autoUpdate: "off" },
			telemetry: { otlpExportEnabled: false },
			...settings,
		}),
	);
}

/** What a resume in a terminal showed and did. */
interface Resumed {
	/** Undefined once the transcript showed {@link LAST_ANSWER}; else why it never did. */
	failure: string | undefined;
	/** The screen when the transcript showed {@link LAST_ANSWER} (or when the CLI exited). */
	screen: string;
	/** Everything the CLI wrote to the terminal. */
	output: string;
	/** The CLI's exit code after Ctrl+D at its prompt (or on its own). */
	exitCode: number | null;
	report: HistoryReadsReport | undefined;
}

/**
 * `omp --resume <id>` in a terminal, as a person runs it: its own home, the store `env` names, and no extension unless
 * `extensions` names the flags that load them. Waits for the resumed transcript, reads the screen, then presses Ctrl+D
 * at the prompt.
 */
async function resumeInTerminal(
	dir: TempDir,
	sessionDir: string,
	id: string,
	env: Record<string, string>,
	extensions: string[] = ["--no-extensions"],
): Promise<Resumed> {
	const home = dir.join("home");
	const reportFile = dir.join(`history-reads-${id}.json`);
	const screen = new VirtualTerminal({ cols: 200, rows: 60, scrollback: 400 });
	const decoder = new TextDecoder();
	const ready = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	let output = "";
	let visible = "";
	let screenWritten = Promise.resolve();
	const readScreen = () => {
		const buffer = screen.buffer.active;
		return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true).trimEnd())
			.filter(line => line)
			.join("\n");
	};
	await using terminal = new Bun.Terminal({
		cols: 200,
		rows: 60,
		data(_terminal, data) {
			output += decoder.decode(data, { stream: true });
			const written = Promise.withResolvers<void>();
			screenWritten = written.promise;
			screen.write(data, () => {
				visible = readScreen();
				if (visible.includes(LAST_ANSWER)) ready.resolve();
				written.resolve();
			});
		},
		exit() {
			closed.resolve();
		},
	});
	const proc = Bun.spawn(
		[
			process.execPath,
			"--preload",
			PRELOAD,
			path.join(SOURCE, "cli.ts"),
			"--no-title",
			...extensions,
			"--no-skills",
			"--no-rules",
			"--no-lsp",
			"--no-prewalk",
			"--session-dir",
			sessionDir,
			"--resume",
			id,
		],
		{
			cwd: dir.path(),
			env: {
				PATH: process.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: process.env.TMPDIR,
				TERM: "xterm-256color",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				PI_NO_TITLE: "1",
				AWS_EC2_METADATA_DISABLED: "true",
				OMP_TEST_HISTORY_READS: reportFile,
				...env,
			},
			terminal,
		},
	);
	let failure: string | undefined;
	let shown = "";
	try {
		// Deadlines, not waits: a passing run never meets them; a CLI that hangs at startup still leaves its screen in
		// the failure, which the per-test timeout's kill would not.
		await Promise.race([
			ready.promise,
			proc.exited.then(code => {
				throw new Error(`the CLI exited (${code}) before its transcript showed the last answer`);
			}),
			Bun.sleep(45_000).then(() => {
				throw new Error("the transcript did not show the last answer within 45 s");
			}),
		]);
		await screenWritten;
		shown = readScreen();
		terminal.write("\x04");
		await Promise.race([proc.exited, Bun.sleep(20_000)]);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		await screenWritten;
		shown = readScreen();
	} finally {
		if (proc.exitCode === null) proc.kill();
		await proc.exited;
		terminal.close();
		await closed.promise;
		await screenWritten;
		screen.dispose();
	}
	return { failure, screen: shown, output, exitCode: proc.exitCode, report: await readHistoryReads(reportFile) };
}

/** Each recorded reader call on one line: the method, whether it met the cut, and its innermost frames by file:line. */
function readsOf(report: HistoryReadsReport | undefined): string[] {
	return (report?.reads ?? []).map(read => {
		const frames = read.frames.slice(0, 5).map(frame => frame.replace(/^at /, "").replace(/\(\/.*\/src\//, "("));
		const state = `${read.loaded ? "whole" : "from cut"}${read.reason ? ` "${read.reason}"` : ""}${read.threw ? " THREW" : ""}`;
		return `${read.method} [${state}] <- ${frames.join(" <- ")}`;
	});
}

/** A failure message with what the run showed. */
function evidence(store: string, run: Resumed): string {
	return [
		`${store}: ${run.failure ?? "ready"} (exit ${run.exitCode})`,
		`screen:\n${run.screen.split("\n").slice(-40).join("\n")}`,
		`reads:\n${readsOf(run.report).join("\n")}`,
		`agents: ${JSON.stringify(run.report?.registered)}`,
		`loads: ${JSON.stringify(run.report?.transcriptLoads)}`,
	].join("\n");
}

/** A run of the CLI on a session seeded as `shape`, with the settings `settings` adds to its home. */
async function run(store: Store, shape: SessionShape, settings?: Record<string, unknown>) {
	using dir = TempDir.createSync(`@omp-resume-from-cut-${store.name}-`);
	await writeHome(dir.join("home"), settings);
	const sessionDir = dir.join("sessions");
	await using opened = await openStore(store, dir);
	const seeded = await seed(opened.storage, dir.path(), sessionDir, shape);
	await opened.release();
	const resumed = await resumeInTerminal(dir, sessionDir, seeded.id, opened.env);
	const reader = await opened.reader();
	const stored = (await reader.readText(seeded.file))
		.split("\n")
		.filter(line => line.startsWith("{"))
		.map(line => JSON.parse(line) as { type?: string; customType?: string; data?: unknown });
	const shown = evidence(store.name, resumed);
	console.log(shown);
	return { seeded, resumed, stored, shown };
}

/**
 * Checks every run makes: the CLI started, gave a usable prompt (Ctrl+D at it exits 0), read the session the way the
 * seed meant (the control), no reader met the cut, and nothing read the history before startup ended: the only
 * history load is the transcript replay's, after init.
 */
function expectStarted({ resumed, shown }: Awaited<ReturnType<typeof run>>, read: "cut" | "whole"): void {
	expect(resumed.failure, shown).toBeUndefined();
	expect(resumed.exitCode, shown).toBe(0);
	expect(resumed.screen, shown).not.toContain("Cannot walk a branch");
	expect(resumed.report?.transcriptLoads[read === "cut" ? "partial" : "full"], shown).toBe(1);
	expect(
		resumed.report?.reads.filter(entry => entry.threw),
		shown,
	).toEqual([]);
	const loads = resumed.report?.reads.filter(entry => entry.method === "loadHistory") ?? [];
	expect(
		loads.filter(entry => !entry.frames.some(frame => frame.includes("#renderInitialMessages"))),
		shown,
	).toEqual([]);
}

function expectTasksShown({ resumed, shown }: Awaited<ReturnType<typeof run>>): void {
	expect(resumed.screen, shown).toContain("HUD-TASK-ALPHA");
	expect(resumed.screen, shown).toContain("HUD-TASK-BETA");
}

for (const store of STORES) {
	describe.skipIf(!store.url)(`omp --resume of a compacted session on ${store.name} storage`, () => {
		it("read from its cut, no Vibe worker: starts with a usable prompt and its to-do HUD", async () => {
			const result = await run(store, { read: "cut", worker: false });
			expectStarted(result, "cut");
			expectTasksShown(result);
			expect(
				result.resumed.report?.registered.filter(agent => agent.kind === "sub"),
				result.shown,
			).toEqual([]);
		}, 120_000);

		for (const read of ["cut", "whole"] as const) {
			it(`read ${read === "cut" ? "from its cut" : "whole (the control)"}, a Vibe worker: starts with a usable prompt, its to-do HUD and its worker parked`, async () => {
				const result = await run(store, { read, worker: true });
				expectStarted(result, read);
				expectTasksShown(result);
				// The worker, parked under the main agent with its transcript, by the Vibe restore (the roster scan at
				// startup may register the same transcript too).
				const restored = (result.resumed.report?.registered ?? [])
					.filter(agent => agent.id === WORKER)
					.map(({ frames, ...agent }) => ({
						...agent,
						byVibe: frames.some(frame => frame.includes("rehydrate")),
					}));
				expect(restored, result.shown).toContainEqual({
					id: WORKER,
					kind: "sub",
					status: "parked",
					parentId: "Main",
					sessionFile: result.seeded.workerFile,
					byVibe: true,
				});
			}, 120_000);
		}

		const damaged = {
			dangling: "naming a missing worker",
			malformed: "with a malformed worker",
			duplicate: "with an empty duplicate scope of the same owner",
			twin: "with the owner's scope twice",
		} as const;
		for (const damage of ["dangling", "malformed", "duplicate", "twin"] as const) {
			it(`read from its cut, a stored Vibe state ${damaged[damage]}: refused at admission, read whole, its worker parked`, async () => {
				const result = await run(store, { read: "cut", worker: true, damage });
				const { resumed, shown } = result;
				expect(resumed.failure, shown).toBeUndefined();
				expect(resumed.exitCode, shown).toBe(0);
				expect(resumed.report?.transcriptLoads.partial, shown).toBe(1);
				expect(
					resumed.report?.reads.filter(entry => entry.threw),
					shown,
				).toEqual([]);
				// The admission refused the record before startup read the worker: its history load is the first, at
				// admitHistory, for the refused states.
				const loads = resumed.report?.reads.filter(entry => entry.method === "loadHistory") ?? [];
				if (store.name === "file") {
					expect(loads[0]?.reason, shown).toBe("resume declarations or states changed");
					expect(
						loads[0]?.frames.some(frame => frame.includes("admitHistory")),
						shown,
					).toBe(true);
				} else {
					// Unit S 5.1: SQL storage read the entries before the cut at the open, so the admission loads none.
					expect(resumed.report?.transcriptLoads.history, shown).toBe(1);
					expect(loads, shown).toEqual([]);
				}
				expectTasksShown(result);
				const restored = (resumed.report?.registered ?? [])
					.filter(agent => agent.id === WORKER)
					.map(({ frames, ...agent }) => ({
						...agent,
						byVibe: frames.some(frame => frame.includes("rehydrate")),
					}));
				expect(restored, shown).toContainEqual({
					id: WORKER,
					kind: "sub",
					status: "parked",
					parentId: "Main",
					sessionFile: result.seeded.workerFile,
					byVibe: true,
				});
			}, 120_000);
		}

		it("read from its cut: keeps the to-do HUD dismissed, as the session left it", async () => {
			const result = await run(store, { read: "cut", worker: false, hud: "dismissed" });
			expectStarted(result, "cut");
			expect(result.resumed.screen, result.shown).not.toContain("HUD-TASK-ALPHA");
		}, 120_000);

		it("read from its cut, every task closed: the HUD clears itself and records the choice for the list's snapshot", async () => {
			const result = await run(
				store,
				{ read: "cut", worker: false, closed: true },
				{ tasks: { todoClearDelay: 0 } },
			);
			expectStarted(result, "cut");
			const choices = result.stored.filter(entry => entry.customType === TODO_HUD_STATE_CUSTOM_TYPE);
			expect(
				choices.map(entry => entry.data),
				result.shown,
			).toEqual([
				{ sourceEntryId: result.seeded.todoEntryId, fingerprint: expect.any(String), visibility: "dismissed" },
			]);
			// No reader walked past the cut (expectStarted); the dismissal named the list's snapshot entry, which the
			// to-do reducer's answer gives (the auto-clear can run before or after the transcript replay loads history).
		}, 120_000);
	});
}
