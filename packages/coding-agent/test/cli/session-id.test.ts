/**
 * Launcher-chosen session ids use the current open-or-create path, reserve unwritten sessions,
 * and reject invalid input before session selection. A whole resume id opens only its own header id,
 * from a file named for it or a file whose name records no id, never a longer id or another named file;
 * among the archives named for it, the newest whose header holds it. A launch reads the session store's
 * index as it loaded it, and refreshes it once, in the check it makes after it claims a new id.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { restartArgv } from "@oh-my-pi/pi-coding-agent/cli/flag-tables";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, normalizeSessionIdArg, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getArchivedSessionsDir } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import {
	resolveExplicitSessionId,
	resolveResumableSession,
	type SessionContinuation,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionPaths from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistant, useTempAgentDir } from "../helpers/session-dirs-3";
import { withEnv } from "../helpers/Ucodingagen4";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const SESSION_ID = "019ea530-5e55-7000-8000-00000000c0de";
/** An id that starts with {@link SESSION_ID}: a prefix lookup for that id also matches it. */
const LONGER_ID = `${SESSION_ID}-later`;
/** The id of a sibling that continues SESSION_ID. */
const CONTINUATION_ID = "019ea530-5e55-7000-8000-00000000c0f1";
/** A second, unrelated session id. */
const OTHER_ID = "019ea530-5e55-7000-8000-00000000beef";
const EARLIER = new Date("2026-11-01T10:00:00.000Z");
const LATER = new Date("2026-11-02T10:00:00.000Z");
const settings = () => Settings.isolated({ "marketplace.autoUpdate": "off" });

/** A stored session with one exchange, named the way the session manager names its files. */
async function storeSession(
	storage: SessionStorage,
	dir: string,
	id: string,
	cwd: string,
	at: Date,
	nameId = id,
): Promise<string> {
	storage.ensureDirSync(dir);
	const file = path.join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${nameId}.jsonl`);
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
			message: assistant([{ type: "text", text: "hi" }], { timestamp: at.getTime() }),
		},
	];
	await storage.writeText(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

const clients: SQL[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(clients.splice(0).map(client => client.end()));
});

async function sqlStorage(): Promise<SqlSessionStorage> {
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	return await SqlSessionStorage.create({ client });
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
			PI_SESSION_ORIGIN: "",
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			XDG_CONFIG_HOME: path.join(root, "config"),
			XDG_DATA_HOME: path.join(root, "data"),
			XDG_STATE_HOME: path.join(root, "state"),
			XDG_CACHE_HOME: path.join(root, "cache"),
			...options.env,
		},
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	return { exitCode, stderr };
}

/** Every file under `dir` whose name is `name`, at any depth. */
function findFiles(dir: string, name: string): string[] {
	return fs
		.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile() && entry.name === name)
		.map(entry => path.join(entry.parentPath, entry.name));
}

describe("omp --session-id", () => {
	useTempAgentDir("omp-cli-session-id-");

	it("starts a new session under the given id", async () => {
		using dir = TempDir.createSync("@omp-session-id-new-");
		const parsed = parseArgs(["--session-id", SESSION_ID]);
		parsed.sessionDir = dir.path();
		const manager = await createSessionManager(parsed, dir.path(), settings());
		if (!manager) throw new Error("--session-id selected no session: the flag was not applied");
		try {
			expect(manager.getHeader()?.id, "the new session's header id").toBe(SESSION_ID);
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("the new session has no file");
			expect(path.basename(file)).toEndWith(`_${SESSION_ID}.jsonl`);
			expect(await readSessionHeaderId(file), "the header written to the session file").toBe(SESSION_ID);
		} finally {
			await manager.close();
		}
	});

	it("reserves the id when it creates the session, so a second launch under it is refused", async () => {
		using dir = TempDir.createSync("@omp-session-id-reserve-");
		const launchArgs = (): Args => {
			const parsed = parseArgs(["--session-id", SESSION_ID]);
			parsed.sessionDir = dir.path();
			return parsed;
		};
		const first = await createSessionManager(launchArgs(), dir.path(), settings());
		try {
			// The first launch has not written a turn yet; the id is already taken.
			await expect(createSessionManager(launchArgs(), dir.path(), settings())).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `Session id ${SESSION_ID} is already in use.`,
			});
			expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".jsonl"))).toEqual([]);
		} finally {
			await first?.close();
		}
	});

	it.each(["create", "fork"] as const)(
		"refuses a failed %s claim after a free-id probe without publishing a session or breadcrumb",
		async kind => {
			using dir = TempDir.createSync("@omp-session-id-lost-claim-");
			const source =
				kind === "fork"
					? await storeSession(new FileSessionStorage(), dir.path(), OTHER_ID, dir.path(), EARLIER)
					: undefined;
			const before = fs.readdirSync(dir.path()).sort();
			expect(await resolveExplicitSessionId(SESSION_ID, { sessionDir: dir.path(), resume: "never" })).toBe("create");
			const claim = vi.spyOn(FileSessionStorage.prototype, "claimSession").mockReturnValue(null);
			const breadcrumb = vi.spyOn(sessionPaths, "writeTerminalBreadcrumb").mockImplementation(() => {});
			const parsed = { ...parseArgs(["--session-id", SESSION_ID]), sessionDir: dir.path(), fork: source };

			await expect(createSessionManager(parsed, dir.path(), settings())).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `Session id ${SESSION_ID} is already in use.`,
				hint: expect.stringContaining("--session-id"),
			});
			expect(claim).toHaveBeenCalledTimes(1);
			expect(breadcrumb).not.toHaveBeenCalled();
			expect(fs.readdirSync(dir.path()).sort(), "no failed launch transcript was published").toEqual(before);
		},
	);

	it("refuses an id another live process has claimed, before that process writes anything", async () => {
		using dir = TempDir.createSync("@omp-session-id-claimed-");
		const owner = await createSessionManager(
			{ ...parseArgs(["--session-id", SESSION_ID]), sessionDir: dir.path() },
			dir.path(),
			settings(),
		);
		try {
			expect(owner?.getSessionId(), "the first launch got the id").toBe(SESSION_ID);
			const refused = await launch(["--session-id", SESSION_ID, "-p", "hello"], dir.path());
			expect(refused.exitCode, refused.stderr).toBe(1);
			expect(refused.stderr).toContain(`Session id ${SESSION_ID} is already in use.`);
			expect(fs.readdirSync(dir.path()), "neither launch wrote a session").toEqual([]);
		} finally {
			await owner?.close();
		}
	}, 30_000);

	it("leaves the terminal's last-session record alone when it refuses an id", async () => {
		using home = TempDir.createSync("@omp-session-id-terminal-");
		using dir = TempDir.createSync("@omp-session-id-crumb-");
		// Zellij's pane outranks tmux's in the terminal identity, so an inherited one is cleared.
		const terminal = { ZELLIJ_PANE_ID: "", ZELLIJ_SESSION_NAME: "", TMUX_PANE: "%e0-session-id" };
		// An invalid model stops the launch after session selection without making a model call.
		await launch(["--session-id", OTHER_ID, "--model", "invalid-provider/invalid-model", "-p", "hello"], dir.path(), {
			home: home.path(),
			env: terminal,
		});
		const [crumb] = findFiles(home.path(), "tmux-%e0-session-id");
		if (!crumb) throw new Error("the first launch recorded no terminal breadcrumb");
		const before = fs.readFileSync(crumb, "utf8");

		// A named fork is persistent and create-only, so a missed collision could replace the breadcrumb.
		const source = await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
		const refused = await launch(["--session-id", SESSION_ID, "--fork", source, "-p", "hello"], dir.path(), {
			home: home.path(),
			env: terminal,
		});
		expect(refused.exitCode, refused.stderr).toBe(1);
		expect(refused.stderr).toContain(`Session id ${SESSION_ID} is already in use.`);
		expect(fs.readFileSync(crumb, "utf8"), "the refused launch did not replace the terminal's record").toBe(before);
	}, 30_000);

	it("opens a stored id in file storage instead of creating another session", async () => {
		using dir = TempDir.createSync("@omp-session-id-held-");
		const file = await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
		const before = fs.readdirSync(dir.path()).sort();
		const parsed = { ...parseArgs(["--session-id", SESSION_ID]), sessionDir: dir.path() };
		const manager = await createSessionManager(parsed, dir.path(), settings());
		try {
			expect(manager?.getSessionFile()).toBe(file);
			expect(parsed.resume).toBe(SESSION_ID);
			expect(parsed.sessionId).toBeUndefined();
			expect(fs.readdirSync(dir.path()).sort(), "no extra session file was written").toEqual(before);
		} finally {
			await manager?.close();
		}
	});

	it("reopens the stored header id from current.jsonl instead of creating a duplicate", async () => {
		using dir = TempDir.createSync("@omp-session-id-renamed-");
		const storage = new FileSessionStorage();
		const original = await storeSession(storage, dir.path(), SESSION_ID, dir.path(), EARLIER);
		const renamed = path.join(dir.path(), "current.jsonl");
		await storage.rename(original, renamed);
		const before = fs.readdirSync(dir.path()).sort();
		const parsed = { ...parseArgs(["--session-id", SESSION_ID]), sessionDir: dir.path() };
		const manager = await createSessionManager(parsed, dir.path(), settings());
		try {
			expect(manager?.getSessionFile()).toBe(renamed);
			expect(manager?.getSessionId()).toBe(SESSION_ID);
			expect(manager?.getEntries().filter(entry => entry.type === "message")).toHaveLength(2);
			expect(fs.readdirSync(dir.path()).sort()).toEqual(before);
		} finally {
			await manager?.close();
		}
	});

	it.each(["fork", "no-session"] as const)("refuses a stored header id on the create-only %s path", async kind => {
		using dir = TempDir.createSync("@omp-session-id-header-collision-");
		const storage = new FileSessionStorage();
		const original = await storeSession(storage, dir.path(), SESSION_ID, dir.path(), EARLIER);
		await storage.rename(original, path.join(dir.path(), "current.jsonl"));
		const source = await storeSession(storage, dir.path(), OTHER_ID, dir.path(), LATER);
		const before = fs.readdirSync(dir.path()).sort();
		const parsed = {
			...parseArgs(["--session-id", SESSION_ID, ...(kind === "fork" ? ["--fork", source] : ["--no-session"])]),
			sessionDir: dir.path(),
		};

		await expect(createSessionManager(parsed, dir.path(), settings())).rejects.toMatchObject({
			name: "SessionResolutionError",
			message: `Session id ${SESSION_ID} is already in use.`,
		});
		expect(fs.readdirSync(dir.path()).sort()).toEqual(before);
	});

	it("finds renamed SQL headers through the supplied storage for resume and create-only collision checks", async () => {
		const storage = await sqlStorage();
		const dir = path.resolve("/sessions/session-id-header");
		const longer = await storeSession(storage, dir, LONGER_ID, "/work", LATER);
		await storage.rename(longer, path.join(dir, "longer.jsonl"));
		expect(await resolveExplicitSessionId(SESSION_ID, { sessionDir: dir, resume: "never" }, storage)).toBe("create");

		const original = await storeSession(storage, dir, SESSION_ID, "/work", EARLIER);
		const renamed = path.join(dir, "current.jsonl");
		await storage.rename(original, renamed);
		expect(await resolveExplicitSessionId(SESSION_ID, { sessionDir: dir, resume: "local" }, storage)).toBe("resume");
		expect((await resolveResumableSession(SESSION_ID, "/work", dir, storage))?.session.path).toBe(renamed);
		await expect(
			resolveExplicitSessionId(SESSION_ID, { sessionDir: dir, resume: "never" }, storage),
		).rejects.toMatchObject({ name: "SessionIdError", message: `Session id ${SESSION_ID} is already in use.` });
	});

	it("keeps local resume precedence and the explicit-directory boundary for renamed global headers", async () => {
		using dir = TempDir.createSync("@omp-session-id-global-header-");
		const storage = new FileSessionStorage();
		const localDir = sessionPaths.sessionDirForCwd(dir.path());
		const globalDir = sessionPaths.sessionDirForCwd(path.join(dir.path(), "other"));
		const original = await storeSession(storage, globalDir, SESSION_ID, dir.path(), EARLIER);
		await storage.rename(original, path.join(globalDir, "current.jsonl"));

		await expect(
			resolveExplicitSessionId(SESSION_ID, { sessionDir: localDir, resume: "local" }, storage),
		).rejects.toMatchObject({ name: "SessionIdError", message: `Session id ${SESSION_ID} is already in use.` });
		expect(await resolveExplicitSessionId(SESSION_ID, { sessionDir: localDir, resume: "global" }, storage)).toBe(
			"resume",
		);

		const localOriginal = await storeSession(storage, localDir, SESSION_ID, dir.path(), LATER);
		const localFile = path.join(localDir, "local.jsonl");
		await storage.rename(localOriginal, localFile);
		const manager = await createSessionManager(parseArgs(["--session-id", SESSION_ID]), dir.path(), settings());
		try {
			expect(manager?.getSessionFile()).toBe(localFile);
			expect(manager?.getSessionId()).toBe(SESSION_ID);
		} finally {
			await manager?.close();
		}
	});

	it("matches a stored SQL id exactly without selecting a longer id", async () => {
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

	it("refuses conflicting selectors, foreign imports and ACP mode before opening a session", async () => {
		using dir = TempDir.createSync("@omp-session-id-pairs-");
		const other = await storeSession(new FileSessionStorage(), dir.path(), LONGER_ID, dir.path(), EARLIER);
		const before = fs.readdirSync(dir.path()).sort();
		// One row per option `--session-id` refuses; `-r`/`--session` and `-c` parse to `--resume` and `--continue`.
		// ACP mode starts a session per client request, so the id would name none of them.
		const shapes: Array<{ args: string[]; names: string }> = [
			{ args: ["--resume", other], names: "--resume" },
			{ args: ["--restore", other], names: "--restore" },
			{ args: ["--continue"], names: "--continue" },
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

	it("is dropped from a relaunch, whose caller supplies --restore", () => {
		expect(restartArgv(["--session-id", SESSION_ID, "--model", "m"])).toEqual(["--model", "m"]);
	});

	it("resumes a session another launch stored under the id after the lookup, and writes no second one", async () => {
		using dir = TempDir.createSync("@omp-session-id-stored-between-");
		const create = SessionManager.createWithSessionId.bind(SessionManager);
		let stored: string | undefined;
		// The other launch stores the session after this launch's first lookup found none, before the
		// check this launch makes once it holds the id.
		vi.spyOn(SessionManager, "createWithSessionId").mockImplementation(async (...args) => {
			stored = await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
			return await create(...args);
		});
		const manager = await createSessionManager(
			{ ...parseArgs(["--session-id", SESSION_ID]), sessionDir: dir.path() },
			dir.path(),
			settings(),
		);
		try {
			if (!stored) throw new Error("the launch found the id held before the other launch stored it");
			expect(manager?.getSessionFile()).toBe(stored);
			expect(manager?.getEntries().map(entry => entry.id)).toEqual(["m1", "m2"]);
			expect(
				fs.readdirSync(dir.path()).filter(name => name.endsWith(".jsonl")),
				"no second session named for the id",
			).toEqual([path.basename(stored)]);
		} finally {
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
				refresh: vi.spyOn(storage, "refresh"),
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

		it("starts a new session under the id with one refresh of the index, in the check made once it holds the id", async () => {
			using dir = TempDir.createSync("@omp-session-id-sql-new-");
			await using store = await cliStore(dir);
			const sessionDir = path.resolve("/sessions/session-id-sql-new");
			const manager = await createSessionManager(
				{ ...parseArgs(["--session-id", SESSION_ID]), sessionDir },
				dir.path(),
				settings(),
			);
			if (!manager) throw new Error("--session-id selected no session");
			expect(manager.getSessionId()).toBe(SESSION_ID);
			expect(manager.getEntries()).toEqual([]);
			// The session ran no turn, so the advisor restore lists its transcripts from the index as it stands.
			await startAgent(manager, dir);
			// The store loaded its index when it opened; the lookups before the claim read that index.
			expect(store.refresh).toHaveBeenCalledTimes(1);
		});

		it("resumes a session another process stored after the store loaded its index, with one refresh", async () => {
			using dir = TempDir.createSync("@omp-session-id-sql-between-");
			await using store = await cliStore(dir);
			const otherClient = new SQL(`sqlite://${dir.join("sessions.db")}`);
			try {
				const other = await SqlSessionStorage.create({ client: otherClient });
				const sessionDir = path.resolve("/sessions/session-id-sql-between");
				const create = SessionManager.createWithSessionId.bind(SessionManager);
				let stored: string | undefined;
				vi.spyOn(SessionManager, "createWithSessionId").mockImplementation(async (...args) => {
					stored = await storeSession(other, sessionDir, SESSION_ID, dir.path(), EARLIER);
					await other.drain();
					return await create(...args);
				});
				const manager = await createSessionManager(
					{ ...parseArgs(["--session-id", SESSION_ID]), sessionDir },
					dir.path(),
					settings(),
				);
				if (!manager) throw new Error("--session-id selected no session");
				if (!stored) throw new Error("the launch found the id held before the other process stored it");
				expect(manager.getSessionFile()).toBe(stored);
				expect(manager.getEntries().map(entry => entry.id)).toEqual(["m1", "m2"]);
				expect(store.refresh).toHaveBeenCalledTimes(1);
				// The session has turns, whose process may have written advisor transcripts since the index loaded.
				await startAgent(manager, dir);
				expect(store.refresh).toHaveBeenCalledTimes(2);
				await store.storage.refresh();
				const named = store.storage
					.listFilesSync(sessionDir, "*.jsonl")
					.filter(file => file.endsWith(`_${SESSION_ID}.jsonl`));
				expect(named, "no second session named for the id").toEqual([stored]);
			} finally {
				await otherClient.end();
			}
		});
	});
});

describe("omp --resume <id>", () => {
	useTempAgentDir("omp-cli-resume-id-");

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
		await storeSession(storage, dir.path(), OTHER_ID, dir.path(), EARLIER, SESSION_ID);
		for (const options of [{}, { exactId: true }]) {
			expect(
				await resolveResumableSession(SESSION_ID, dir.path(), dir.path(), storage, options),
				JSON.stringify(options),
			).toBeUndefined();
		}
	});

	it("never resumes a session whose id only starts with a full id", async () => {
		const storage = await sqlStorage();
		const dir = path.resolve("/sessions/session-id-resume-absent");
		await storeSession(storage, dir, LONGER_ID, "/work", LATER);
		// A full id names one session; a short prefix still selects by prefix.
		expect(await resolveResumableSession(SESSION_ID, "/work", dir, storage)).toBeUndefined();
		const byPrefix = await resolveResumableSession(SESSION_ID.slice(0, 8), "/work", dir, storage);
		expect(byPrefix?.session.id).toBe(LONGER_ID);
	});

	it("resumes an exact id from file storage, never a newer session whose id starts with it", async () => {
		using dir = TempDir.createSync("@omp-session-id-resume-");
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
	useTempAgentDir("omp-cli-session-id-replaced-");

	async function storeContinuation(dir: string): Promise<string> {
		const file = await storeSession(new FileSessionStorage(), dir, CONTINUATION_ID, dir, LATER);
		const [header = "{}", ...rest] = (await Bun.file(file).text()).split("\n");
		await Bun.write(
			file,
			[
				JSON.stringify({ ...JSON.parse(header), parentSession: SESSION_ID, continuationOf: SESSION_ID }),
				...rest,
			].join("\n"),
		);
		return file;
	}

	for (const held of ["another session", "no session"] as const) {
		it(`opens the copy that continues it for --session-id, and nothing for --resume, when the file holds ${held}`, async () => {
			using dir = TempDir.createSync("@omp-session-id-replaced-");
			const named = path.join(dir.path(), `${EARLIER.toISOString().replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl`);
			if (held === "another session") {
				await storeSession(new FileSessionStorage(), dir.path(), OTHER_ID, dir.path(), EARLIER, SESSION_ID);
			} else {
				await Bun.write(named, "not a session journal\n");
			}
			const continuation = await storeContinuation(dir.path());
			const files = [named, continuation];
			const stored = await Promise.all(files.map(file => Bun.file(file).text()));
			const before = fs.readdirSync(dir.path()).sort();

			const attempt = createSessionManager(
				{ ...parseArgs(["--resume", SESSION_ID]), sessionDir: dir.path() },
				dir.path(),
				settings(),
			);
			await expect(attempt).rejects.toBeInstanceOf(SessionResolutionError);
			await expect(attempt).rejects.toMatchObject({ message: `Session "${SESSION_ID}" not found.` });
			expect(fs.readdirSync(dir.path()).sort(), "no session file was written").toEqual(before);
			expect(await Promise.all(files.map(file => Bun.file(file).text()))).toEqual(stored);

			const followed: SessionContinuation[] = [];
			const parsed = { ...parseArgs(["--session-id", SESSION_ID]), sessionDir: dir.path() };
			// Startup normalizes before manager selection; the selected continuation must survive that handoff.
			const normalizedSessionIdTarget = await normalizeSessionIdArg(parsed, dir.path());
			const manager = await createSessionManager(parsed, dir.path(), settings(), undefined, {
				normalizedSessionIdTarget,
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

	it("opens an existing whole id without following a newer continuation", async () => {
		using dir = TempDir.createSync("@omp-session-id-exact-continuation-");
		const file = await storeSession(new FileSessionStorage(), dir.path(), SESSION_ID, dir.path(), EARLIER);
		await storeContinuation(dir.path());
		const followed: SessionContinuation[] = [];
		for (const flag of ["--resume", "--session-id"]) {
			const manager = await createSessionManager(
				{ ...parseArgs([flag, SESSION_ID]), sessionDir: dir.path() },
				dir.path(),
				settings(),
				undefined,
				{ onSessionContinuation: continuation => followed.push(continuation) },
			);
			try {
				expect(manager?.getSessionFile(), flag).toBe(file);
				expect(manager?.getSessionId(), flag).toBe(SESSION_ID);
			} finally {
				await manager?.close();
			}
		}
		expect(followed).toEqual([]);
	});
});

describe("an archived session and a whole id", () => {
	const dirs = useTempAgentDir("omp-cli-session-id-archive-");

	/** Where `gc --archive` leaves the transcript of a session started at `at`, in a file named for `nameId`. */
	function archivePath(nameId: string, at: Date): string {
		const name = `${at.toISOString().replace(/[:.]/g, "-")}_${nameId}.jsonl.gz`;
		return path.join(getArchivedSessionsDir(), "--work--", name);
	}

	/** Archive the transcript of session `id`, started in `cwd`, in a file named for `nameId`. Returns its path. */
	async function archiveSession(
		id: string,
		at: Date,
		{ nameId = id, cwd = "/work" }: { nameId?: string; cwd?: string } = {},
	): Promise<string> {
		const file = archivePath(nameId, at);
		const header = JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: at.toISOString() });
		await Bun.write(file, gzipSync(`${header}\n`));
		return file;
	}

	/** An archive named for SESSION_ID, stored at `at`, that does not read as a session. */
	async function archiveDamaged(at: Date): Promise<string> {
		const file = archivePath(SESSION_ID, at);
		await Bun.write(file, gzipSync("not a session journal\n"));
		return file;
	}

	it("resumes no archive for a whole id whose archives hold another session or a longer id", async () => {
		await archiveSession(LONGER_ID, LATER);
		await archiveSession(OTHER_ID, EARLIER, { nameId: SESSION_ID });
		for (const options of [{}, { exactId: true }]) {
			expect(
				await resolveResumableSession(SESSION_ID, "/work", undefined, options),
				JSON.stringify(options),
			).toBeUndefined();
		}
	});

	it("takes an archive holding a whole id past a newer damaged one", async () => {
		await archiveDamaged(LATER);
		const holder = await archiveSession(SESSION_ID, EARLIER);
		const match = await resolveResumableSession(SESSION_ID, "/work");
		expect([match?.scope, match?.session.path, match?.session.id]).toEqual(["archive", holder, SESSION_ID]);
	});

	it("hands back a damaged archive named for a whole id when no archive holds it, so opening it reports why", async () => {
		await archiveSession(OTHER_ID, LATER, { nameId: SESSION_ID });
		const damaged = await archiveDamaged(EARLIER);
		for (const options of [{}, { exactId: true }]) {
			const match = await resolveResumableSession(SESSION_ID, "/work", undefined, options);
			expect([match?.scope, match?.session.path], JSON.stringify(options)).toEqual(["archive", damaged]);
		}
	});

	for (const flag of ["--resume", "--session-id"] as const) {
		for (const exclusive of [undefined, "1"]) {
			it(`${flag} opens the older archive holding a whole id past a newer one named for it that holds another session, OMP_SESSION_EXCLUSIVE=${exclusive ?? "(unset)"}`, async () => {
				// Both archives are named for SESSION_ID; only the older one holds it.
				const newer = await archiveSession(OTHER_ID, LATER, { nameId: SESSION_ID, cwd: dirs.cwd });
				await archiveSession(SESSION_ID, EARLIER, { cwd: dirs.cwd });
				const name = `${EARLIER.toISOString().replace(/[:.]/g, "-")}_${SESSION_ID}.jsonl`;
				const manager = await withEnv({ OMP_SESSION_EXCLUSIVE: exclusive }, () =>
					createSessionManager(parseArgs([flag, SESSION_ID]), dirs.cwd, settings()),
				);
				try {
					expect(manager?.getSessionId()).toBe(SESSION_ID);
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
		}
	}
});
