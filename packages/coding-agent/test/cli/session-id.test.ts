/**
 * `omp --session-id <uuid>` resumes the session that holds an id the launcher chose, or starts a new
 * session under it. It refuses, before any model call, while another live omp process has that
 * session open; it refuses a value that is not a canonical UUID, and pairs with no other session
 * flag. `--resume <id>` opens the session whose id is exactly that id before one whose id or file
 * name merely starts with it, and a whole id opens only the session whose id is that id.
 */
import { afterAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { restartArgv } from "@oh-my-pi/pi-coding-agent/cli/flag-tables";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { findArchivedSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import {
	resolveResumableSession,
	resolveResumeTarget,
	type SessionContinuation,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { type SessionIdCreation, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const SESSION_ID = "019ea530-5e55-7000-8000-00000000c0de";
/** An id that starts with {@link SESSION_ID}: a prefix lookup for that id also matches it. */
const LONGER_ID = `${SESSION_ID}-later`;
/** The id of a session that continues {@link SESSION_ID} in a sibling file. */
const CONTINUATION_ID = "019ea530-5e55-7000-8000-00000000c0f1";
/** A second, unrelated session id. */
const OTHER_ID = "019ea530-5e55-7000-8000-00000000beef";
const EARLIER = new Date("2026-11-01T10:00:00.000Z");
const LATER = new Date("2026-11-02T10:00:00.000Z");
const OPEN_ELSEWHERE = `Session "${SESSION_ID}" is open in another running omp process.`;
const settings = () => Settings.isolated({ "marketplace.autoUpdate": "off" });

/**
 * A stored session with one exchange, named the way the session manager names its files: for its
 * id, or for `fileId` (a file whose name records one session while its header names another).
 */
async function storeSession(
	storage: SessionStorage,
	dir: string,
	id: string,
	cwd: string,
	at: Date,
	fileId = id,
): Promise<string> {
	storage.ensureDirSync(dir);
	const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${fileId}.jsonl`);
	const stamp = at.toISOString();
	const lines = [
		{ type: "session", version: 3, id, cwd, timestamp: stamp },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: stamp,
			message: { role: "user", content: "hello", timestamp: at.getTime() },
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: stamp,
			message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: at.getTime() },
		},
	];
	await storage.writeText(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

async function sqlStorage(): Promise<SqlSessionStorage> {
	return await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
}

/** The session files in `dir`, by name. */
function sessionFiles(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter(name => name.endsWith(".jsonl"))
		.sort();
}

/** `--session-id <id>` parsed for a launch whose session directory is `dir`. */
function sessionIdArgs(dir: string, id = SESSION_ID) {
	const parsed = parseArgs(["--session-id", id]);
	parsed.sessionDir = dir;
	return parsed;
}

/**
 * Run the real CLI entry point with `sessionDir` as its session store and a home of its own: the agent
 * directory, `HOME` and the XDG roots all point into one temporary directory, so the launch writes
 * nothing (presence records, logs, caches) under the developer's real home. Pass `home` to share one
 * home across launches, and `env` for extra variables.
 */
async function launch(
	args: string[],
	sessionDir: string,
	options: { home?: string; env?: Record<string, string> } = {},
): Promise<{ exitCode: number; stderr: string }> {
	using ownHome = TempDir.createSync("@omp-session-id-home-");
	const root = options.home ?? ownHome.path();
	const proc = Bun.spawn([process.execPath, cliEntry, "--no-extensions", "--session-dir", sessionDir, ...args], {
		cwd: sessionDir,
		env: {
			...process.env,
			HOME: root,
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			XDG_CONFIG_HOME: path.join(root, "config"),
			XDG_DATA_HOME: path.join(root, "data"),
			XDG_STATE_HOME: path.join(root, "state"),
			XDG_CACHE_HOME: path.join(root, "cache"),
			...options.env,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	return { exitCode, stderr };
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

/**
 * An OpenAI-compatible model for CLI launches whose agent directory is `agentDir` (model
 * `fake/fake-model`): it answers `pong`, and keeps the user messages of every request it gets.
 */
function startModel(agentDir: string): { requests: string[][]; [Symbol.dispose](): void } {
	const requests: string[][] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.endsWith("/models")) {
				return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
			}
			if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			const body = (await request.json()) as {
				messages?: Array<{ role?: string; content?: unknown }>;
				stream?: boolean;
			};
			requests.push((body.messages ?? []).filter(m => m.role === "user").map(m => messageText(m.content)));
			const base = { id: "chatcmpl-fake", created: 0, model: "fake-model" };
			const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
			if (!body.stream) {
				return Response.json({
					...base,
					object: "chat.completion",
					choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
					usage,
				});
			}
			const chunk = { ...base, object: "chat.completion.chunk" };
			const events = [
				{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] },
				{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				{ ...chunk, choices: [], usage },
			].map(event => `data: ${JSON.stringify(event)}\n\n`);
			return new Response(`${events.join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			"  fake:",
			`    baseUrl: http://127.0.0.1:${server.port}/v1`,
			"    auth: none",
			"    api: openai-completions",
			"    models:",
			"      - id: fake-model",
			"        name: Fake Model",
			"        reasoning: false",
			"",
		].join("\n"),
	);
	return { requests, [Symbol.dispose]: () => server.stop(true) };
}

/** Every file under `dir` whose name is `name`, at any depth. */
function findFiles(dir: string, name: string): string[] {
	return fs
		.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile() && entry.name === name)
		.map(entry => path.join(entry.parentPath, entry.name));
}

/** `run` with `OMP_SESSION_EXCLUSIVE` set to `exclusive`, or unset; the variable is put back after. */
async function withExclusive<T>(exclusive: string | undefined, run: () => Promise<T>): Promise<T> {
	const before = process.env.OMP_SESSION_EXCLUSIVE;
	if (exclusive === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
	else process.env.OMP_SESSION_EXCLUSIVE = exclusive;
	try {
		return await run();
	} finally {
		if (before === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
		else process.env.OMP_SESSION_EXCLUSIVE = before;
	}
}

describe("omp --session-id", () => {
	it("starts a new session under the given id", async () => {
		using dir = TempDir.createSync("@omp-session-id-new-");
		const manager = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings());
		if (!manager) throw new Error("--session-id selected no session: the flag was not applied");
		try {
			expect(manager.getHeader()?.id, "the new session's header id").toBe(SESSION_ID);
			const file = manager.getSessionFile();
			if (!file) throw new Error("the new session has no file");
			expect(path.basename(file)).toEndWith(`_${SESSION_ID}.jsonl`);
			// The header is written at once, so a later launch under the id finds the session.
			expect(await readSessionHeaderId(file), "the header written to the session file").toBe(SESSION_ID);
		} finally {
			await manager.close();
		}
	});

	it("resumes the stored session that holds the id, with its turns", async () => {
		using dir = TempDir.createSync("@omp-session-id-resume-");
		const stored = await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
		const manager = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings());
		if (!manager) throw new Error("--session-id selected no session");
		try {
			expect(manager.getSessionId()).toBe(SESSION_ID);
			expect(manager.getSessionFile()).toBe(stored);
			expect(manager.getEntries().map(entry => entry.id)).toEqual(["m1", "m2"]);
			expect(sessionFiles(dir.path()), "no new session file").toEqual([path.basename(stored)]);
		} finally {
			await manager.close();
		}
	});

	it("starts a new session when the only stored session's id merely starts with the id", async () => {
		using dir = TempDir.createSync("@omp-session-id-extends-");
		const other = await storeSession(new FileSessionStorage(), dir.path(), LONGER_ID, dir.path(), EARLIER);
		const manager = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings());
		if (!manager) throw new Error("--session-id selected no session");
		try {
			expect(manager.getSessionId()).toBe(SESSION_ID);
			expect(manager.getSessionFile()).not.toBe(other);
			expect(manager.getEntries()).toEqual([]);
			expect(sessionFiles(dir.path())).toHaveLength(2);
		} finally {
			await manager.close();
		}
	});

	it("resumes the session on a later launch, so the model sees the earlier turn", async () => {
		using home = TempDir.createSync("@omp-session-id-model-home-");
		using dir = TempDir.createSync("@omp-session-id-model-");
		using model = startModel(path.join(home.path(), "agent"));
		const run = (prompt: string) =>
			launch(["--session-id", SESSION_ID, "--model", "fake/fake-model", "-p", prompt], dir.path(), {
				home: home.path(),
				env: { PI_NO_TITLE: "1" },
			});

		const first = await run("Remember the word pineapple.");
		expect(first.exitCode, first.stderr).toBe(0);
		const [file] = sessionFiles(dir.path());
		if (!file) throw new Error("the first launch wrote no session file");
		expect(await readSessionHeaderId(path.join(dir.path(), file))).toBe(SESSION_ID);

		const second = await run("Which word did I ask you to remember?");
		expect(second.exitCode, second.stderr).toBe(0);
		expect(sessionFiles(dir.path()), "the second launch wrote to the same session").toEqual([file]);
		const resumed = model.requests.find(request => request.some(text => text.includes("Which word did I ask")));
		if (!resumed) throw new Error(`no model request carried the second prompt: ${JSON.stringify(model.requests)}`);
		expect(
			resumed.some(text => text.includes("Remember the word pineapple.")),
			"the second launch's request carries the first turn",
		).toBe(true);
	}, 60_000);

	it("refuses an id another live process owns while creating the session, before it writes anything", async () => {
		using dir = TempDir.createSync("@omp-session-id-claimed-");
		let refused: { exitCode: number; stderr: string; files: string[] } | undefined;
		// This test process plays the first launch. While it checks the store it owns the id and has
		// written nothing; a second launch under the id runs in that window.
		const creation = await SessionManager.createWithSessionId(dir.path(), dir.path(), SESSION_ID, async () => {
			const result = await launch(["--session-id", SESSION_ID, "-p", "hello"], dir.path());
			refused = { ...result, files: fs.readdirSync(dir.path()) };
			return false;
		});
		const owner = creation.status === "created" ? creation.manager : undefined;
		try {
			expect(owner?.getSessionId(), "the first launch got the id").toBe(SESSION_ID);
			expect(refused?.exitCode, refused?.stderr).toBe(1);
			expect(refused?.stderr).toContain(OPEN_ELSEWHERE);
			expect(refused?.files, "nothing was written while the second launch ran").toEqual([]);
		} finally {
			await owner?.close();
		}
	}, 30_000);

	it("refuses to resume a session another live process has open, and leaves its file alone", async () => {
		using dir = TempDir.createSync("@omp-session-id-open-");
		const owner = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings());
		if (!owner) throw new Error("--session-id selected no session");
		try {
			const [file] = sessionFiles(dir.path());
			if (!file) throw new Error("the owner wrote no session file");
			const before = fs.readFileSync(path.join(dir.path(), file), "utf8");

			const result = await launch(["--session-id", SESSION_ID, "-p", "hello"], dir.path());

			expect(result.exitCode, result.stderr).toBe(1);
			expect(result.stderr).toContain(OPEN_ELSEWHERE);
			expect(sessionFiles(dir.path()), "no sibling session was written").toEqual([file]);
			expect(fs.readFileSync(path.join(dir.path(), file), "utf8"), "the owner's file is unchanged").toBe(before);
		} finally {
			await owner.close();
		}
	}, 30_000);

	it("leaves the terminal's last-session record alone when it refuses an id", async () => {
		using home = TempDir.createSync("@omp-session-id-terminal-");
		using dir = TempDir.createSync("@omp-session-id-crumb-");
		// Zellij's pane outranks tmux's in the terminal identity, so an inherited one is cleared.
		const terminal = { ZELLIJ_PANE_ID: "", ZELLIJ_SESSION_NAME: "", TMUX_PANE: "%e0-session-id" };
		// A first launch in this terminal records its session (the run itself stops at model selection).
		await launch(["--session-id", OTHER_ID, "-p", "hello"], dir.path(), {
			home: home.path(),
			env: terminal,
		});
		const [crumb] = findFiles(home.path(), "tmux-%e0-session-id");
		if (!crumb) throw new Error("the first launch recorded no terminal breadcrumb");
		const before = fs.readFileSync(crumb, "utf8");

		const owner = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings());
		try {
			const refused = await launch(["--session-id", SESSION_ID, "-p", "hello"], dir.path(), {
				home: home.path(),
				env: terminal,
			});
			expect(refused.exitCode, refused.stderr).toBe(1);
			expect(refused.stderr).toContain(OPEN_ELSEWHERE);
			expect(fs.readFileSync(crumb, "utf8"), "the refused launch did not replace the terminal's record").toBe(
				before,
			);
		} finally {
			await owner?.close();
		}
	}, 30_000);

	it("looks the id up by the exact id in SQL storage, never by prefix", async () => {
		const storage = await sqlStorage();
		const dir = path.resolve("/sessions/session-id-held");
		await storeSession(storage, dir, LONGER_ID, "/work", LATER);
		// A session whose id only starts with the given id does not hold it.
		expect(await resolveResumableSession(SESSION_ID, "/work", dir, storage, { exactId: true })).toBeUndefined();

		await storeSession(storage, dir, SESSION_ID, "/work", EARLIER);
		const held = await resolveResumableSession(SESSION_ID, "/work", dir, storage, { exactId: true });
		expect(held?.session.id).toBe(SESSION_ID);
	});

	it("refuses a value that is no UUID", async () => {
		// Malformed, not lowercase (ids are minted lowercase, so an uppercase id would be a second spelling), empty.
		for (const value of ["not-a-uuid", SESSION_ID.toUpperCase(), ""]) {
			expect(() => parseArgs(["--session-id", value]), JSON.stringify(value)).toThrow(
				`Invalid --session-id value: ${JSON.stringify(value)}. Expected a UUID.`,
			);
		}
		expect(parseArgs(["--session-id", SESSION_ID]).sessionId).toBe(SESSION_ID);

		using dir = TempDir.createSync("@omp-session-id-invalid-");
		const result = await launch(["--session-id", "not-a-uuid", "-p", "hello"], dir.path());
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain('Invalid --session-id value: "not-a-uuid". Expected a UUID.');
		expect(fs.readdirSync(dir.path())).toEqual([]);
	}, 30_000);

	it("refuses an invalid value before another session flag acts", async () => {
		using dir = TempDir.createSync("@omp-session-id-invalid-fork-");
		const source = await storeSession(new FileSessionStorage(), dir.path(), LONGER_ID, dir.path(), EARLIER);
		const before = fs.readdirSync(dir.path()).sort();
		const result = await launch(["--session-id", "not-a-uuid", "--fork", source, "-p", "hello"], dir.path());
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain('Invalid --session-id value: "not-a-uuid". Expected a UUID.');
		expect(fs.readdirSync(dir.path()).sort(), "the fork wrote no session").toEqual(before);
	}, 30_000);

	it("refuses the flag with no value instead of starting a session under a minted id", async () => {
		expect(() => parseArgs(["-p", "hello", "--session-id"])).toThrow("--session-id requires a UUID.");

		using dir = TempDir.createSync("@omp-session-id-missing-");
		const result = await launch(["-p", "hello", "--session-id"], dir.path());
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain("--session-id requires a UUID.");
		expect(fs.readdirSync(dir.path()), "no session file was written").toEqual([]);
	}, 30_000);

	it("refuses --session-id with --resume, --continue, --fork, --no-session and ACP mode", async () => {
		using dir = TempDir.createSync("@omp-session-id-pairs-");
		const other = await storeSession(new FileSessionStorage(), dir.path(), LONGER_ID, dir.path(), EARLIER);
		const before = fs.readdirSync(dir.path()).sort();
		// One row per option `--session-id` refuses; `-r`/`--session` and `-c` parse to `--resume` and `--continue`.
		// ACP mode starts a session per client request, so the id would name none of them.
		const shapes: Array<{ args: string[]; names: string }> = [
			{ args: ["--resume", other], names: "--resume" },
			{ args: ["--restore", other], names: "--restore" },
			{ args: ["--continue"], names: "--continue" },
			{ args: ["--fork", other], names: "--fork" },
			{ args: ["--no-session"], names: "--no-session" },
			{ args: ["--from-claude"], names: "--from-claude" },
			{ args: ["--from-codex"], names: "--from-codex" },
			{ args: ["--mode", "acp"], names: "--mode acp" },
		];
		for (const shape of shapes) {
			const label = shape.args.join(" ");
			const result = await launch(["--session-id", SESSION_ID, ...shape.args, "-p", "hello"], dir.path());
			expect(result.exitCode, `${label}: ${result.stderr}`).toBe(2);
			expect(result.stderr, label).toContain(`--session-id cannot be combined with ${shape.names}`);
			expect(fs.readdirSync(dir.path()).sort(), label).toEqual(before);
		}
	}, 120_000);

	it("is dropped from a relaunch, which restores the session instead", () => {
		expect(restartArgv(["--session-id", SESSION_ID, "--model", "m"], SESSION_ID)).toEqual([
			"--model",
			"m",
			"--restore",
			SESSION_ID,
		]);
	});

	for (const clock of ["distinct milliseconds", "the same millisecond"] as const) {
		it(`lets only one of two concurrent launches under an id go on in SQL storage, at ${clock}`, async () => {
			const storage = await sqlStorage();
			const dir = path.resolve("/sessions/session-id-race");
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(storage);
			// At the same millisecond both launches name the same session file, `<time>_<id>.jsonl`.
			if (clock === "the same millisecond") setSystemTime(LATER);
			const isHeld = async () =>
				(await resolveResumableSession(SESSION_ID, "/work", dir, storage, { exactId: true })) !== undefined;
			let second: SessionIdCreation | undefined;
			try {
				const first = await SessionManager.createWithSessionId("/work", dir, SESSION_ID, async () => {
					const held = await isHeld();
					// The competing launch runs whole between this launch's check and its first write.
					second = await SessionManager.createWithSessionId("/work", dir, SESSION_ID, isHeld);
					return held;
				});
				const creations = [first, second];
				const accepted = creations.flatMap(creation => (creation?.status === "created" ? [creation.manager] : []));
				try {
					expect(accepted, "exactly one launch keeps the id").toHaveLength(1);
					// The other is refused, not sent to resume a session another launch is creating.
					expect(creations.map(creation => creation?.status).sort()).toEqual(["created", "owned-elsewhere"]);
					await storage.refresh?.();
					const holders = storage
						.listFilesSync(dir, "*.jsonl")
						.filter(file => file.endsWith(`_${SESSION_ID}.jsonl`));
					expect(holders, "one stored session holds the id").toHaveLength(1);
				} finally {
					for (const manager of accepted) await manager.close();
				}
			} finally {
				setSystemTime();
				setDefaultSessionStorage(previous);
			}
		});
	}

	it("resumes a session another launch stored under the id after the lookup, and writes no second one", async () => {
		using dir = TempDir.createSync("@omp-session-id-stored-between-");
		const create = SessionManager.createWithSessionId.bind(SessionManager);
		let stored: string | undefined;
		// The other launch stores the session after this launch's first lookup found none, before the
		// check this launch makes once it holds the id.
		const between = spyOn(SessionManager, "createWithSessionId").mockImplementation(async (...args) => {
			stored = await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
			return await create(...args);
		});
		let manager: SessionManager | undefined;
		try {
			manager = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings());
			if (!stored) throw new Error("the launch found the id held before the other launch stored it");
			expect(manager?.getSessionFile()).toBe(stored);
			expect(manager?.getEntries().map(entry => entry.id)).toEqual(["m1", "m2"]);
			expect(sessionFiles(dir.path()), "no second session named for the id").toEqual([path.basename(stored)]);
		} finally {
			between.mockRestore();
			await manager?.close();
		}
	});

	describe("on SQL storage with claims, as the CLI opens it", () => {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		afterAll(() => authStorage.close());

		/** A store over the SQLite database in `dir`, opened as the CLI opens it, and installed as the default. */
		async function cliStore(dir: TempDir) {
			const client = new SQL(`sqlite://${dir.join("sessions.db")}`);
			const storage = await SqlSessionStorage.create({ client, claims: true });
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(storage);
			return {
				storage,
				refresh: spyOn(storage, "refresh"),
				async [Symbol.asyncDispose]() {
					setDefaultSessionStorage(previous);
					await client.end();
				},
			};
		}

		/**
		 * The rest of the start: the agent takes `manager`'s session as the CLI start hands it over, and
		 * restores the advisor spend recorded beside it. Disposing the agent closes `manager`.
		 */
		async function startAgent(manager: SessionManager, dir: TempDir): Promise<void> {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected the bundled anthropic model");
			const { session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.join("agent"),
				sessionManager: manager,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "async.enabled": false, "compaction.enabled": false }),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				await session.advisorCostRestore;
			} finally {
				await session.dispose();
			}
		}

		it("starts a new session under the id loading its session directory before the lookup and once more in the check made once it holds the id", async () => {
			using dir = TempDir.createSync("@omp-session-id-sql-new-");
			await using store = await cliStore(dir);
			const sessionDir = path.resolve("/sessions/session-id-sql-new");
			const manager = await createSessionManager(sessionIdArgs(sessionDir), dir.path(), settings());
			if (!manager) throw new Error("--session-id selected no session");
			expect(manager.getSessionId()).toBe(SESSION_ID);
			expect(manager.getEntries()).toEqual([]);
			// The session ran no turn, so the advisor restore lists its transcripts from the index as it stands.
			await startAgent(manager, dir);
			// The store loads no row when it opens: the launch loads its session directory before the first lookup, and the
			// check made once it holds the id loads it again. The new session's advisor restore lists from that load.
			expect(store.refresh.mock.calls).toEqual([[{ dirs: [sessionDir] }], [{ dirs: [sessionDir] }]]);
		});

		it("resumes a session another process stored after the launch loaded its session directory, loading it once more", async () => {
			using dir = TempDir.createSync("@omp-session-id-sql-between-");
			await using store = await cliStore(dir);
			const otherClient = new SQL(`sqlite://${dir.join("sessions.db")}`);
			const other = await SqlSessionStorage.create({ client: otherClient });
			const sessionDir = path.resolve("/sessions/session-id-sql-between");
			const create = SessionManager.createWithSessionId.bind(SessionManager);
			let stored: string | undefined;
			const between = spyOn(SessionManager, "createWithSessionId").mockImplementation(async (...args) => {
				stored = await storeSession(other, sessionDir, SESSION_ID, dir.path(), EARLIER);
				await other.drain();
				return await create(...args);
			});
			try {
				const manager = await createSessionManager(sessionIdArgs(sessionDir), dir.path(), settings());
				if (!manager) throw new Error("--session-id selected no session");
				if (!stored) throw new Error("the launch found the id held before the other process stored it");
				expect(manager.getSessionFile()).toBe(stored);
				expect(manager.getEntries().map(entry => entry.id)).toEqual(["m1", "m2"]);
				// The check found it in the directory it loaded again, and the launch opened what the check found, reading
				// that file by its key. Changed: the open reads the file it opens anew (was
				// `[[{ dirs }], [{ dirs }]]`, the open loading the file only when no load held it).
				expect(store.refresh.mock.calls).toEqual([
					[{ dirs: [sessionDir] }],
					[{ dirs: [sessionDir] }],
					[{ paths: [stored] }],
				]);
				// The session has turns, whose process may have written advisor transcripts since the directory loaded:
				// the restore refreshes the advisor transcripts' key prefix in the session's own subdirectory. Changed:
				// it refreshed the whole subdirectory, subagent transcripts included, and it is the
				// fourth call, not the third (the open's keyed read above).
				await startAgent(manager, dir);
				expect(store.refresh).toHaveBeenCalledTimes(4);
				expect(store.refresh.mock.calls[3]).toEqual([
					{ prefixes: [path.join(stored.slice(0, -".jsonl".length), "__advisor")] },
				]);
				await store.storage.refresh();
				const named = store.storage
					.listFilesSync(sessionDir, "*.jsonl")
					.filter(file => file.endsWith(`_${SESSION_ID}.jsonl`));
				expect(named, "no second session named for the id").toEqual([stored]);
			} finally {
				between.mockRestore();
				await otherClient.end();
			}
		});
	});
});

describe("omp --resume <id>", () => {
	it("resumes an exact id from SQL storage with --resume", async () => {
		const storage = await sqlStorage();
		const dir = path.resolve("/sessions/session-id-resume");
		await storeSession(storage, dir, SESSION_ID, "/work", EARLIER);
		// Newer, so the listing puts it first; its id starts with the one asked for.
		await storeSession(storage, dir, LONGER_ID, "/work", LATER);

		const match = await resolveResumableSession(SESSION_ID, "/work", dir, storage);
		expect(match?.session.id).toBe(SESSION_ID);
	});

	it("finds no session for a whole id when the only file named for it holds another session", async () => {
		using dir = TempDir.createSync("@omp-session-id-resume-name-");
		const storage = new FileSessionStorage();
		// The only file named for SESSION_ID holds another session (a copy, or a file replaced under that name).
		await storeSession(storage, dir.path(), OTHER_ID, dir.path(), EARLIER, SESSION_ID);
		for (const options of [{}, { exactId: true }]) {
			expect(
				await resolveResumableSession(SESSION_ID, dir.path(), dir.path(), storage, options),
				JSON.stringify(options),
			).toBeUndefined();
		}
	});

	it("resumes an exact id from file storage, never a newer session whose id starts with it", async () => {
		using dir = TempDir.createSync("@omp-session-id-resume-file-");
		await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
		await storeSession(new FileSessionStorage(), dir.path(), LONGER_ID, dir.path(), LATER);

		const parsed = parseArgs(["--resume", SESSION_ID]);
		parsed.sessionDir = dir.path();
		const manager = await createSessionManager(parsed, dir.path(), settings());
		if (!manager) throw new Error("--resume opened no session");
		try {
			expect(manager.getSessionId()).toBe(SESSION_ID);
		} finally {
			await manager.close();
		}
	});
});

describe("a whole id whose file no longer holds its session", () => {
	/**
	 * Session `id`, stored at `at` in `dir`, that continues session `of` in a sibling file: its header
	 * names `of` in `continuationOf`, as an earlier build recorded a session moved off its file.
	 */
	async function storeContinuation(dir: string, id: string, of: string, at: Date): Promise<string> {
		const file = await storeSession(new FileSessionStorage(), dir, id, dir, at);
		const [header = "{}", ...rest] = fs.readFileSync(file, "utf8").split("\n");
		const continued = { ...JSON.parse(header), parentSession: of, continuationOf: of };
		fs.writeFileSync(file, [JSON.stringify(continued), ...rest].join("\n"));
		return file;
	}

	/** `--resume <SESSION_ID>` in `dir`, with `OMP_SESSION_EXCLUSIVE` set to `exclusive`, or unset. */
	async function resume(
		dir: string,
		exclusive: string | undefined,
	): Promise<{ manager?: SessionManager; error?: unknown }> {
		const parsed = parseArgs(["--resume", SESSION_ID]);
		parsed.sessionDir = dir;
		try {
			return { manager: await withExclusive(exclusive, () => createSessionManager(parsed, dir, settings())) };
		} catch (error) {
			return { error };
		}
	}

	for (const held of ["another session", "no session"] as const) {
		it(`opens the copy that continues it for --session-id, and nothing for --resume, when the file holds ${held}`, async () => {
			using dir = TempDir.createSync("@omp-session-id-replaced-");
			const named = path.join(dir.path(), `${EARLIER.toISOString().replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl`);
			if (held === "another session") {
				// A file replaced under the id's name: it holds another session's journal.
				await storeSession(new FileSessionStorage(), dir.path(), OTHER_ID, dir.path(), EARLIER, SESSION_ID);
			} else {
				// Conflict recovery leaves a file that no longer reads as a session as it found it.
				fs.writeFileSync(named, "not a session journal\n");
			}
			const continuation = await storeContinuation(dir.path(), CONTINUATION_ID, SESSION_ID, LATER);
			const files = [named, continuation];
			const stored = files.map(file => fs.readFileSync(file, "utf8"));
			expect(sessionFiles(dir.path())).toEqual(files.map(file => path.basename(file)));

			for (const exclusive of [undefined, "1"]) {
				const label = `OMP_SESSION_EXCLUSIVE=${exclusive ?? "(unset)"}`;
				const { manager, error } = await resume(dir.path(), exclusive);
				try {
					expect(manager?.getSessionId(), `${label}: the session --resume opened`).toBeUndefined();
					expect(error, label).toBeInstanceOf(SessionResolutionError);
					expect((error as Error).message, label).toBe(`Session "${SESSION_ID}" not found.`);
				} finally {
					await manager?.close();
				}
				expect(sessionFiles(dir.path()), `${label}: no session file was written`).toEqual(
					files.map(file => path.basename(file)),
				);
				expect(
					files.map(file => fs.readFileSync(file, "utf8")),
					`${label}: the session files are as they were`,
				).toEqual(stored);
			}

			const followed: SessionContinuation[] = [];
			const manager = await createSessionManager(sessionIdArgs(dir.path()), dir.path(), settings(), undefined, {
				onSessionContinuation: continued => followed.push(continued),
			});
			try {
				expect(manager?.getSessionFile()).toBe(continuation);
				expect(manager?.getSessionId()).toBe(CONTINUATION_ID);
				expect(manager?.getEntries().map(entry => entry.id)).toEqual(["m1", "m2"]);
				expect(followed.map(continued => ({ from: continued.from, to: continued.session.path }))).toEqual([
					{ from: named, to: continuation },
				]);
			} finally {
				await manager?.close();
			}
		});
	}
});

describe("an archived session and a full id", () => {
	/**
	 * Write the transcript of session `id`, started in `cwd`, where `gc --archive` leaves it under
	 * `agentDir`, in a file named for `nameId`. Returns the archive's path.
	 */
	async function archiveSession(
		agentDir: string,
		id: string,
		at: Date,
		{ nameId = id, cwd = "/work" }: { nameId?: string; cwd?: string } = {},
	): Promise<string> {
		const dir = path.join(agentDir, "archive", "sessions", "--work--");
		fs.mkdirSync(dir, { recursive: true });
		const stamp = at.toISOString();
		const header = JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: stamp });
		const file = path.join(dir, `${stamp.replace(/[:.]/g, "-")}_${nameId}.jsonl.gz`);
		fs.writeFileSync(file, gzipSync(`${header}\n`));
		return file;
	}

	async function withAgentDir<T>(run: (agentDir: string) => Promise<T>): Promise<T> {
		using dir = TempDir.createSync("@omp-session-id-archive-");
		const original = getAgentDir();
		setAgentDir(dir.path());
		try {
			return await run(dir.path());
		} finally {
			setAgentDir(original);
		}
	}

	it("resumes the archive holding a full id", async () => {
		await withAgentDir(async agentDir => {
			await archiveSession(agentDir, OTHER_ID, LATER);
			await archiveSession(agentDir, SESSION_ID, EARLIER);
			const match = await resolveResumableSession(SESSION_ID, "/work");
			expect(match?.scope).toBe("archive");
			expect(match?.session.id).toBe(SESSION_ID);
		});
	});

	it("counts an archived session as holding its id for --session-id", async () => {
		await withAgentDir(async agentDir => {
			await archiveSession(agentDir, LONGER_ID, LATER);
			expect(await resolveResumeTarget(SESSION_ID, "/work", undefined, { exactId: true })).toBeUndefined();
			await archiveSession(agentDir, SESSION_ID, EARLIER);
			expect(await resolveResumeTarget(SESSION_ID, "/work", undefined, { exactId: true })).toBeDefined();
		});
	});

	it("finds a full id's archive for gc --restore, and every archive a short prefix starts", async () => {
		await withAgentDir(async agentDir => {
			await archiveSession(agentDir, OTHER_ID, LATER);
			await archiveSession(agentDir, SESSION_ID, EARLIER);
			const found = (await findArchivedSessionFiles(SESSION_ID, agentDir)).map(file => path.basename(file));
			expect(found).toEqual([`${EARLIER.toISOString().replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl.gz`]);
			expect(await findArchivedSessionFiles(SESSION_ID.slice(0, 8), agentDir)).toHaveLength(2);
		});
	});

	it("matches a full id against archive names by prefix, as any other key", async () => {
		await withAgentDir(async agentDir => {
			// omp never mints an id that extends another; a full id is a key like any other here.
			await archiveSession(agentDir, LONGER_ID, LATER);
			const found = (await findArchivedSessionFiles(SESSION_ID, agentDir)).map(file => path.basename(file));
			expect(found).toEqual([`${LATER.toISOString().replace(/[:.]/g, "-")}_${LONGER_ID}.jsonl.gz`]);
		});
	});

	it("resumes no archive for a whole id whose archives hold another session or a longer id", async () => {
		await withAgentDir(async agentDir => {
			await archiveSession(agentDir, LONGER_ID, LATER);
			// An archive named for the id that holds another session.
			const dir = path.join(agentDir, "archive", "sessions", "--work--");
			const stamp = EARLIER.toISOString();
			const header = JSON.stringify({ type: "session", version: 3, id: OTHER_ID, cwd: "/work", timestamp: stamp });
			fs.writeFileSync(
				path.join(dir, `${stamp.replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl.gz`),
				gzipSync(`${header}\n`),
			);
			expect(await resolveResumableSession(SESSION_ID, "/work")).toBeUndefined();
			expect(await resolveResumableSession(SESSION_ID, "/work", undefined, { exactId: true })).toBeUndefined();
		});
	});

	it("takes an archive holding a whole id past a newer damaged one, and hands back the damaged one when none holds the id", async () => {
		/** An archive named for SESSION_ID, stored at `at`, that does not read as a session. */
		function archiveDamaged(agentDir: string, at: Date): string {
			const file = path.join(
				agentDir,
				"archive",
				"sessions",
				"--work--",
				`${at.toISOString().replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl.gz`,
			);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, gzipSync("not a session journal\n"));
			return file;
		}
		await withAgentDir(async agentDir => {
			archiveDamaged(agentDir, LATER);
			const holder = await archiveSession(agentDir, SESSION_ID, EARLIER);
			const match = await resolveResumableSession(SESSION_ID, "/work");
			expect([match?.scope, match?.session.path, match?.session.id]).toEqual(["archive", holder, SESSION_ID]);
		});
		await withAgentDir(async agentDir => {
			await archiveSession(agentDir, OTHER_ID, LATER, { nameId: SESSION_ID });
			const damaged = archiveDamaged(agentDir, EARLIER);
			for (const options of [{}, { exactId: true }]) {
				const match = await resolveResumableSession(SESSION_ID, "/work", undefined, options);
				expect([match?.scope, match?.session.path], JSON.stringify(options)).toEqual(["archive", damaged]);
			}
		});
	});

	for (const flag of ["--resume", "--session-id"] as const) {
		for (const exclusive of [undefined, "1"]) {
			it(`${flag} opens the older archive holding a whole id past a newer one named for it that holds another session, OMP_SESSION_EXCLUSIVE=${exclusive ?? "(unset)"}`, async () => {
				await withAgentDir(async agentDir => {
					// Both archives are named for SESSION_ID; only the older one holds it.
					const newer = await archiveSession(agentDir, OTHER_ID, LATER, { nameId: SESSION_ID, cwd: agentDir });
					await archiveSession(agentDir, SESSION_ID, EARLIER, { cwd: agentDir });
					const name = `${EARLIER.toISOString().replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl`;
					const manager = await withExclusive(exclusive, () =>
						createSessionManager(parseArgs([flag, SESSION_ID]), agentDir, settings()),
					);
					try {
						expect(manager?.getSessionId()).toBe(SESSION_ID);
						// Opening the archive brings it back to its own path.
						expect(manager?.getSessionFile()).toBe(path.join(getSessionsDir(), "--work--", name));
					} finally {
						await manager?.close();
					}
					const named = fs
						.readdirSync(getSessionsDir(), { recursive: true, encoding: "utf8" })
						.filter(file => file.endsWith(`_${SESSION_ID}.jsonl`));
					expect(named, "no new session file named for the id").toEqual([path.join("--work--", name)]);
					expect(fs.existsSync(newer), "the archive holding another session stays archived").toBe(true);
				});
			});
		}
	}
});
