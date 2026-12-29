/**
 * A resume on a session store that takes no ownership lease (Redis, a module's store; any store with neither
 * `claimSession` nor `acquireSessionClaim`) is refused unless the call opts in: another omp process could write the
 * same session. Every top-level resume needs the opt-in, a journal this process created and left included. A store
 * no other process reaches (process memory, a private SQLite database) and a SQL store its caller built with claims
 * off (`SqlSessionStorage.create({ client })`, documented as behaving as before) are not refused. A subagent
 * transcript under a journal a live agent loop of this process holds on the same store goes on as its tree does.
 * One process; Redis (`OMP_TEST_REDIS_URL`, each store under a prefix of its own) is the shared store.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { getArchivedSessionsDir } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
	SessionStoreUnleasedError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, getConfigRootDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { transcript } from "./sql-session-lease-fixture";

// An agent session's start reads settings, models and extensions: on a loaded machine that takes longer than 5 s.
setDefaultTimeout(60_000);

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function refusal(id: string): string {
	return (
		`Session ${id} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
		`write the same session. To open it anyway, pass --allow-unleased-resume to the command that opens ` +
		`it, or set allowUnleasedResume to true in the RPC command, the ACP request's _meta or the SDK call. ` +
		`Each command that opens a session names the flag in its own help.`
	);
}

/**
 * A Redis store under a prefix of its own (or `prefix`): shared, and it takes no ownership lease. Its cleanup deletes
 * every key under the prefix, so the last of a prefix's stores to close leaves none.
 */
async function sharedStore(prefix = `omp-leaseless-resume:${crypto.randomUUID()}:`): Promise<RedisSessionStorage> {
	const client = new RedisClient(REDIS_URL);
	const storage = await RedisSessionStorage.create({ client, prefix });
	// The connection closes only once this store's own writes have landed: a manager's background flush that
	// outlives the case would otherwise fail on a closed client and be read as this case's failure.
	cleanups.push(async () => {
		await storage.drain().catch(() => undefined);
		await cleanupRedisPrefix(client, prefix);
	});
	return storage;
}

function scratch(): TempDir {
	const dir = TempDir.createSync("@omp-leaseless-resume-");
	cleanups.push(() => dir.remove());
	return dir;
}

async function stored(
	storage: SessionStorage,
	dir: string,
	id = Bun.randomUUIDv7(),
): Promise<{ id: string; file: string }> {
	const file = path.join(dir, "sessions", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(path.dirname(file));
	await storage.writeText(file, transcript(id, "stored", dir));
	await storage.drain();
	return { id, file };
}

/** An agent loop on `manager`, disposed at the end of the case; `allowUnleasedResume` is the SDK call's opt-in. */
async function agentOn(manager: SessionManager, cwd: string, allowUnleasedResume?: boolean) {
	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		allowUnleasedResume,
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		settings: Settings.isolated({ "compaction.enabled": false }),
	});
	cleanups.push(() => session.dispose());
	return session;
}

/** A turn with an answer, so the session is kept (a session with only a draft is dropped at `/new` or a reload). */
async function appendTurn(manager: SessionManager): Promise<void> {
	manager.appendMessage({ role: "user", content: "a turn", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "an answer" }],
		api: "openai-completions",
		provider: "loopback",
		model: "default-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.flush();
}

describe.skipIf(!REDIS_URL)("a resume on a store that takes no ownership lease", () => {
	it("is refused at every step that takes the session, with nothing written", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		await expect(manager.claimOpenedSession({ entryPoint: true })).rejects.toThrow(refusal(id));
		expect(() => manager.claimForWriting({ entryPoint: true })).toThrow(refusal(id));
		await expect(agentOn(manager, dir.path())).rejects.toThrow(SessionStoreUnleasedError);
		expect(await storage.readText(file)).toBe(transcript(id, "stored", dir.path()));
	});

	it("refuses the command's own resume, and lands it with --allow-unleased-resume", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const storageBefore = defaultSessionStorage();
		cleanups.push(() => setDefaultSessionStorage(storageBefore));
		setAgentDir(dir.join("agent"));
		cleanups.push(() => setAgentDir(path.join(getConfigRootDir(), "agent")));
		const cwd = dir.join("project");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const id = Bun.randomUUIDv7();
		const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		storage.ensureDirSync(sessionDir);
		await storage.writeText(file, transcript(id, "stored", cwd));
		await storage.drain();
		setDefaultSessionStorage(storage);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off", "compaction.enabled": false });
		// `omp --resume <id>` itself, through the command's own session resolution: this is the entry point the
		// flag exists for, and the one `main.ts` marks. Nothing else in this file reaches it.
		const refused = await createSessionManager(parseArgs(["--resume", id]), cwd, settings).then(
			manager => `opened ${manager?.getSessionId()}`,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(refused).toBe(refusal(id));
		expect(await storage.readText(file)).toBe(transcript(id, "stored", cwd));
		const landed = await createSessionManager(parseArgs(["--resume", id, "--allow-unleased-resume"]), cwd, settings);
		cleanups.push(() => landed?.close());
		expect(landed?.getSessionId()).toBe(id);
	});

	it("writes nothing when the refused resume would have relocated the session first", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const storageBefore = defaultSessionStorage();
		cleanups.push(() => setDefaultSessionStorage(storageBefore));
		setAgentDir(dir.join("agent"));
		cleanups.push(() => setAgentDir(path.join(getConfigRootDir(), "agent")));
		const cwd = dir.join("project");
		fs.mkdirSync(cwd, { recursive: true });
		// The session's recorded directory is gone, so the command offers to move it here. The move rewrites the
		// journal's cwd: accepting it must not write before the store has been judged.
		const goneCwd = dir.join("removed-worktree");
		const sessionDir = SessionManager.getDefaultSessionDir(goneCwd, undefined, storage);
		const id = Bun.randomUUIDv7();
		const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		storage.ensureDirSync(sessionDir);
		const before = transcript(id, "stored", goneCwd);
		await storage.writeText(file, before);
		await storage.drain();
		setDefaultSessionStorage(storage);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off", "compaction.enabled": false });
		const refused = await createSessionManager(
			parseArgs(["--resume", id, "--session-dir", sessionDir]),
			cwd,
			settings,
			async () => "accepted",
		).then(
			manager => `opened ${manager?.getSessionId()} at ${manager?.getSessionFile()}`,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect(refused).toBe(refusal(id));
		expect(await storage.readText(file)).toBe(before);
	});

	it("refuses a custom-entry append aimed at a journal no loop of this process holds", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const records = [{ customType: "task_launch_discarded", data: { agentId: "Worker" } }];
		// The workpool records a discarded spawn in a session its manager has left. On a store that takes no
		// ownership lease nothing keeps a second omp process off that journal, and this path claimed nothing at
		// all: it answered as if it held a lease. The caller treats "refused" as it treats a session another
		// process owns.
		const outcome = await SessionManager.appendCustomEntriesToFile(id, file, records, storage);

		expect(outcome).toBe("refused");
		expect(await storage.readText(file)).toBe(transcript(id, "stored", dir.path()));

		// The control: a journal a live loop of this process holds takes the same append.
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		manager.claimForWriting();
		expect(await SessionManager.appendCustomEntriesToFile(id, file, records, storage)).toBe("appended");
	});

	it("refuses a resumed session's workspace-root rewrite before any entry point claimed it", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const root = dir.join("extra-root");
		fs.mkdirSync(root, { recursive: true });
		// A subagent revive writes the reopened header's workspace roots before the loop it builds claims the
		// session. Nothing has judged the resume yet, so the rewrite is refused and the journal stays as it was.
		await expect(manager.setAdditionalDirectories([root])).rejects.toThrow(refusal(id));
		expect(await storage.readText(file)).toBe(transcript(id, "stored", dir.path()));
		// The refused call changed nothing of this manager either, so a later write cannot carry the root it
		// refused to persist.
		expect(manager.getAdditionalDirectories()).toEqual([]);

		// The control: a caller that took the session for writing, as the SDK does before it merges its roots,
		// writes them.
		manager.claimForWriting();
		await manager.setAdditionalDirectories([root]);
		await manager.flush();
		await storage.drain();
		expect(await storage.readText(file)).toContain(root);
	});

	it("keeps the opt-in an SDK call gave, so the session it resumed can move", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const goneCwd = dir.join("removed-worktree");
		const id = Bun.randomUUIDv7();
		const file = path.join(dir.join("old-sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		storage.ensureDirSync(path.dirname(file));
		await storage.writeText(file, transcript(id, "stored", goneCwd));
		await storage.drain();
		// The open takes no opt-in; the SDK call does, and the move after it is this process's own resume.
		const manager = await SessionManager.open(file, undefined, storage, { initialCwd: goneCwd });
		cleanups.push(() => manager.close());
		await agentOn(manager, goneCwd, true);
		await manager.moveTo(dir.path(), dir.join("sessions"));
		expect(manager.getSessionFile()?.startsWith(dir.join("sessions"))).toBe(true);
		expect(manager.getSessionId()).toBe(id);
	});

	it("goes on with the opt-in, given to the open or to the SDK call", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const opened = await SessionManager.open(file, path.dirname(file), storage, {
			suppressBreadcrumb: true,
			allowUnleasedResume: true,
		});
		cleanups.push(() => opened.close());
		await opened.claimOpenedSession();
		opened.claimForWriting({ entryPoint: true });
		await opened.close();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path(), true);
		expect(session.sessionManager.getSessionId()).toBe(id);
	});

	it("binds the opt-in to the session it opened: a switch to another session needs its own", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const first = await stored(storage, dir.path());
		const second = await stored(storage, dir.path());
		const manager = await SessionManager.open(first.file, path.dirname(first.file), storage, {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path(), true);
		await expect(session.switchSession(second.file, { keepModel: true })).rejects.toThrow(refusal(second.id));
		expect(manager.getSessionId()).toBe(first.id);
		expect(await session.switchSession(second.file, { allowUnleasedResume: true, keepModel: true })).toBe(true);
		expect(manager.getSessionId()).toBe(second.id);
	});

	it("counts only an exemption it knows: a store that names another one is refused", async () => {
		const dir = scratch();
		for (const [exemption, refused] of [
			["bogus", true],
			["private-store", false],
			["claims-off", false],
		] as const) {
			const storage = await sharedStore();
			Object.defineProperty(storage, "leaseExemption", { value: exemption });
			const { id, file } = await stored(storage, dir.path());
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			cleanups.push(() => manager.close());
			if (refused) expect(() => manager.claimForWriting({ entryPoint: true })).toThrow(refusal(id));
			else manager.claimForWriting({ entryPoint: true });
		}
	});

	it("refuses an entry-point switch whose load reads another session than the one its probe judged", async () => {
		const dir = scratch();
		const prefix = `omp-leaseless-resume:${crypto.randomUUID()}:`;
		const target = await sharedStore(prefix);
		// Another process's store on the same prefix.
		const elsewhere = await sharedStore(prefix);
		const other = Bun.randomUUIDv7();
		// After the switch's header probe, another process puts another session at the path: the load reads that one.
		const swap: { file?: string } = {};
		const storage = new Proxy(target, {
			get(store, property) {
				const value = Reflect.get(store, property, store);
				if (typeof value !== "function") return value;
				if (property !== "readStoredSlices" && property !== "readTextSlices") return value.bind(store);
				return async (file: string, ...rest: unknown[]) => {
					const read = await value.call(store, file, ...rest);
					if (swap.file === file) {
						swap.file = undefined;
						await elsewhere.writeText(file, transcript(other, "put there meanwhile", dir.path()));
						await elsewhere.drain();
					}
					return read;
				};
			},
		});
		// No agent loop: one would record its exit in the journal the other process has overwritten.
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		await appendTurn(manager);
		const mine = { id: manager.getSessionId(), file: manager.getSessionFile() ?? "" };
		swap.file = mine.file;
		// `entryPoint` is what `AgentSession.switchSession` passes for an RPC or ACP request, the TUI's picker and
		// an extension. A reload of the journal this manager has is no resume, so the probe consents to it; the
		// session the load finds there instead is a resume, and the check behind the probe is the only one left to
		// refuse it.
		await expect(manager.setSessionFile(mine.file, { claim: {}, entryPoint: true })).rejects.toThrow(refusal(other));
		expect(swap.file).toBeUndefined();
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(mine);
	});

	it("does not refuse a brand-new session or a reload of it", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		manager.appendMessage({ role: "user", content: "a turn", timestamp: Date.now() });
		await manager.flush();
		await session.reload();
		expect(session.sessionManager.getSessionId()).toBe(manager.getSessionId());
	});

	it("refuses a switch back to a journal this process created and left, unless the switch opts in", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		await appendTurn(manager);
		const first = { id: manager.getSessionId(), file: manager.getSessionFile() ?? "" };
		await session.newSession();
		const second = { id: manager.getSessionId(), file: manager.getSessionFile() };
		await expect(session.switchSession(first.file)).rejects.toThrow(refusal(first.id));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(second);
		// The transcript's model is not one this test's registry has: keep the current one.
		expect(await session.switchSession(first.file, { allowUnleasedResume: true, keepModel: true })).toBe(true);
		expect(manager.getSessionId()).toBe(first.id);
	});

	it("does not refuse a store no other process reaches, nor a SQL store built from a client alone", async () => {
		const dir = scratch();
		const memory = new MemorySessionStorage();
		const inMemory = await stored(memory, dir.path());
		const fromMemory = await SessionManager.open(inMemory.file, path.dirname(inMemory.file), memory);
		cleanups.push(() => fromMemory.close());
		fromMemory.claimForWriting({ entryPoint: true });
		const client = new SQL(`sqlite://${dir.join("sessions.db")}`);
		cleanups.push(() => client.end());
		const sql = await SqlSessionStorage.create({ client });
		const inSql = await stored(sql, dir.path());
		const fromSql = await SessionManager.open(inSql.file, path.dirname(inSql.file), sql);
		cleanups.push(() => fromSql.close());
		await fromSql.claimOpenedSession();
		fromSql.claimForWriting({ entryPoint: true });
		expect({ memory: memory.leaseExemption, sql: sql.leaseExemption }).toEqual({
			memory: "private-store",
			sql: "claims-off",
		});
	});

	it("leaves no opt-in behind when the startup that gave it never reached its agent loop", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		// A launch that opted in and then failed before its loop existed gives its claim back; a later call with no
		// opt-in of its own must be refused rather than inherit that one.
		const undo = manager.claimForWriting({ allowUnleasedResume: true, entryPoint: true });
		undo();
		expect(() => manager.claimForWriting({ entryPoint: true })).toThrow(refusal(id));
	});

	it("registers no writer for a store that leases, so its registry does not grow", async () => {
		const dir = scratch();
		const leasing = new FileSessionStorage();
		const before = SessionManager.writerRegistrations;
		for (let round = 0; round < 3; round++) {
			const manager = SessionManager.create(dir.path(), dir.join("sessions"), leasing);
			manager.claimForWriting({ entryPoint: true });
			await manager.close();
		}
		// A store that leases needs no registry: the refusal never reads it, and nothing would sweep what it added.
		expect(SessionManager.writerRegistrations).toBe(before);
		// A store that takes no lease does register, so the count means something.
		const leaseless = SessionManager.create(dir.path(), dir.join("sessions"), await sharedStore());
		cleanups.push(() => leaseless.close());
		leaseless.claimForWriting({ entryPoint: true });
		expect(SessionManager.writerRegistrations).toBe(before + 1);
	});

	it("names no command that may reject this store, and each command names the flag itself", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id } = await stored(storage, dir.path());
		const message = refusal(id);
		// `omp session unpack` is refused outright on a store whose sessions are not on disk, so naming it as the
		// remedy would promise what that command cannot do for this store.
		expect(message).not.toContain("omp session unpack");
		expect(message).toContain("pass --allow-unleased-resume to the command that opens it");
		expect(message).toContain("names the flag in its own help");
	});

	it("refuses a person's or an agent's switch, and leaves the session that switch had", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		await appendTurn(manager);
		const mine = { id: manager.getSessionId(), file: manager.getSessionFile() };
		// The switch an RPC or ACP request, the TUI's picker and an extension all take: this is where the refusal
		// has to bite, since narrowing it to the entry points is the whole rule.
		await expect(session.switchSession(file, { keepModel: true })).rejects.toThrow(refusal(id));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(mine);
		expect(await storage.readText(file)).toBe(transcript(id, "stored", dir.path()));
		expect(await session.switchSession(file, { allowUnleasedResume: true, keepModel: true })).toBe(true);
		expect(manager.getSessionId()).toBe(id);
	});

	it("refuses an entry-point switch before it loads the target at all", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const reads: string[] = [];
		const watched = new Proxy(storage, {
			get(store, property) {
				const value = Reflect.get(store, property, store);
				if (typeof value !== "function") return value;
				if (property !== "readStoredSlices" && property !== "readTextSlices") return value.bind(store);
				return async (readPath: string, ...rest: unknown[]) => {
					reads.push(readPath);
					return await value.call(store, readPath, ...rest);
				};
			},
		}) as typeof storage;
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), watched);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		await appendTurn(manager);
		reads.length = 0;
		// The refusal comes from the header probe: one read of the target's head and no load of its body, so nothing
		// is adopted. The late check behind it covers only a session that appears after a probe this call consented to.
		await expect(session.switchSession(file, { keepModel: true })).rejects.toThrow(refusal(id));
		expect(reads.filter(readPath => readPath === file)).toHaveLength(1);
		expect(manager.getSessionFile()).not.toBe(file);
	});

	it("lets a program resume a session in process and keeps its appends in that journal", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		// A program that built its own storage object and opens a session through `SessionManager`: not the
		// two-process case the refusal exists for, and nobody to tell, so it resumes and writes where it resumed.
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		// Both steps a program takes to own what it opened: neither is the command's own resume.
		await manager.claimOpenedSession();
		manager.claimForWriting();
		manager.appendMessage({ role: "user", content: "a library append", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		expect(manager.getSessionId()).toBe(id);
		expect(manager.getSessionFile()).toBe(file);
		expect(await storage.readText(file)).toContain("a library append");
	});

	it("lets a program switch in process, where an entry point would be refused", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		await agentOn(manager, dir.path());
		await appendTurn(manager);
		await manager.setSessionFile(file);
		manager.appendMessage({ role: "user", content: "after the library switch", timestamp: Date.now() });
		await manager.flush();
		expect(manager.getSessionId()).toBe(id);
		expect(manager.getSessionFile()).toBe(file);
	});
});

describe.skipIf(!REDIS_URL)("a subagent transcript on a store that takes no ownership lease", () => {
	/** A root journal held by an agent loop, and the path of a transcript under it. */
	async function heldRoot(storage: SessionStorage, dir: TempDir, resumeWithOptIn: boolean) {
		let manager: SessionManager;
		if (resumeWithOptIn) {
			const { file } = await stored(storage, dir.path());
			manager = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				allowUnleasedResume: true,
			});
		} else {
			manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		}
		cleanups.push(() => manager.close());
		manager.claimForWriting();
		const rootFile = manager.getSessionFile() ?? "";
		return { manager, childDir: rootFile.slice(0, -".jsonl".length) };
	}

	/**
	 * A transcript a writer of this thread creates under `childDir`, as a subagent's session does: the tree's consent
	 * covers it, at its key, for as long as the key holds it.
	 */
	async function child(storage: SessionStorage, childDir: string): Promise<{ id: string; file: string }> {
		const created = SessionManager.create(childDir, childDir, storage);
		created.claimForWriting({ entryPoint: true });
		await appendTurn(created);
		const result = { id: created.getSessionId(), file: created.getSessionFile() ?? "" };
		await created.close();
		return result;
	}

	/** A transcript another omp process stored under `childDir`: no writer of this thread created it. */
	async function foreignChild(storage: SessionStorage, childDir: string): Promise<{ id: string; file: string }> {
		const id = Bun.randomUUIDv7();
		const file = path.join(childDir, `0-task.jsonl`);
		storage.ensureDirSync(childDir);
		await storage.writeText(file, transcript(id, "child", childDir));
		await storage.drain();
		return { id, file };
	}

	for (const resumeWithOptIn of [false, true]) {
		it(`goes on while its root is held (${resumeWithOptIn ? "resumed with the opt-in" : "created here"}), and after this process leaves the root`, async () => {
			const dir = scratch();
			const storage = await sharedStore();
			const root = await heldRoot(storage, dir, resumeWithOptIn);
			const sub = await child(storage, root.childDir);
			const revived = await SessionManager.open(sub.file, undefined, storage, { suppressBreadcrumb: true });
			cleanups.push(() => revived.close());
			revived.claimForWriting({ entryPoint: true });
			await revived.close();
			// `/new`: the root goes on in a fresh session, and the agent registry keeps the subagents of the session
			// it left (`registry/persisted-agents.ts`), so a transcript under the left tree is still one this
			// process wrote. This case asked for a refusal until the Agent Hub's own revive of such a subagent was
			// measured against it: that refusal named `--allow-unleased-resume`, which no subagent build can pass.
			await root.manager.newSession();
			const after = await SessionManager.open(sub.file, undefined, storage, { suppressBreadcrumb: true });
			cleanups.push(() => after.close());
			expect(() => after.claimForWriting({ entryPoint: true })).not.toThrow();
			await after.close();
		});
	}

	// The Agent Hub's own case: `/new`, then a message to a subagent of the session just left, which
	// `AgentsApi.ensureLive(id, { parentSessionFile })` revives from the earlier transcript. Both halves are here,
	// because a fix that merely stopped refusing would pass the first and destroy the member: the consent is the
	// tree's, and it must not stretch to a tree this process never wrote.
	it("revives a subagent of the session this process left, and still refuses one of a tree it never wrote", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const root = await heldRoot(storage, dir, false);
		const own = await child(storage, root.childDir);
		const foreignRoot = await stored(storage, dir.path());
		const foreign = await foreignChild(storage, foreignRoot.file.slice(0, -".jsonl".length));
		await root.manager.newSession();

		const mine = await SessionManager.open(own.file, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => mine.close());
		expect(() => mine.claimForWriting({ entryPoint: true })).not.toThrow();
		expect({ id: mine.getSessionId(), file: mine.getSessionFile() }).toEqual({ id: own.id, file: own.file });
		await mine.close();

		const theirs = await SessionManager.open(foreign.file, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => theirs.close());
		expect(() => theirs.claimForWriting({ entryPoint: true })).toThrow(refusal(foreign.id));
	});

	it("is refused under a journal no agent loop of this process holds, beside one that holds another", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		// A root this process holds on the same store, which the transcript is not under.
		await heldRoot(storage, dir, false);
		const otherRoot = await stored(storage, dir.path());
		const sub = await foreignChild(storage, otherRoot.file.slice(0, -".jsonl".length));
		const revived = await SessionManager.open(sub.file, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => revived.close());
		expect(() => revived.claimForWriting({ entryPoint: true })).toThrow(refusal(sub.id));
	});

	it("does not borrow a held root's consent for a store other than the root's", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const root = await heldRoot(storage, dir, true);
		const otherStore = await sharedStore();
		const sub = await foreignChild(otherStore, root.childDir);
		const revived = await SessionManager.open(sub.file, undefined, otherStore, { suppressBreadcrumb: true });
		cleanups.push(() => revived.close());
		expect(() => revived.claimForWriting({ entryPoint: true })).toThrow(refusal(sub.id));
	});
});

describe.skipIf(!REDIS_URL)("a write aimed at a path on a store that takes no ownership lease", () => {
	it("vouches for the key its writer holds, not for another key of the store that resolves alike", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const storageBefore = defaultSessionStorage();
		cleanups.push(() => setDefaultSessionStorage(storageBefore));
		setDefaultSessionStorage(storage);
		const own = await stored(storage, dir.path());
		// A second key of the store whose path resolves to the first one's. Redis keeps keys as given, so these
		// are two sessions, and this one is another process's: its header names an id of its own.
		const twin = `${path.dirname(own.file)}/./${path.basename(own.file)}`;
		expect(path.resolve(twin)).toBe(path.resolve(own.file));
		const foreign = Bun.randomUUIDv7();
		await storage.writeText(twin, transcript(foreign, "stored", dir.path()));
		await storage.drain();

		const manager = await SessionManager.open(own.file, path.dirname(own.file), storage, {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		manager.claimForWriting({ allowUnleasedResume: true, entryPoint: true });

		// The control: this writer does vouch for the key it holds, so a refusal below is about the key and not
		// about the gate being shut for everything.
		expect(SessionManager.holdsJournalForWriting(own.file, storage)).toBe(true);
		expect(SessionManager.holdsJournalForWriting(twin, storage)).toBe(false);
		expect(
			await SessionManager.appendCustomEntriesToFile(foreign, twin, [{ customType: "probe", data: {} }], storage),
		).toBe("refused");
		expect(await SessionManager.renameSessionTitle(twin, "a foreign title")).toBeNull();
		expect(await storage.readText(twin)).toBe(transcript(foreign, "stored", dir.path()));
	});
});

describe.skipIf(!REDIS_URL)("a fork of a session resumed with the opt-in", () => {
	it("keeps no consent for the session it forked off, so a switch back to it is refused", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const { id, file } = await stored(storage, dir.path());
		const manager = await SessionManager.open(file, path.dirname(file), storage, {
			suppressBreadcrumb: true,
			allowUnleasedResume: true,
		});
		cleanups.push(() => manager.close());
		await appendTurn(manager);
		// The control: while this manager holds the session its opt-in was for, reopening that session is allowed,
		// so the refusal below is the fork's doing and not a switch this manager could never make.
		await manager.setSessionFile(file, { entryPoint: true });
		expect(manager.getSessionId()).toBe(id);

		// A fork mints a new session; the opt-in that opened its source was for the source alone. This manager
		// took no writer claim, which is the path whose only leaseless check is the stored consent.
		const forked = await manager.fork();
		expect(forked).toBeDefined();
		expect(manager.getSessionId()).not.toBe(id);

		await expect(manager.setSessionFile(file, { entryPoint: true })).rejects.toThrow(refusal(id));
	});
});

/**
 * A session `gc --archive` packed into this case's own agent dir: its gzip in the archive, under the name the live
 * transcript had, and the transcript the store keeps at the live path a restore publishes it back to. `storedId`
 * puts another session at that path in the store instead. `neutralName` names the transcript without its session id,
 * so only the archive's header says which session it is.
 */
async function archivedSession(storage: SessionStorage, dir: TempDir, storedId?: string, neutralName = false) {
	setAgentDir(dir.join("agent"));
	cleanups.push(() => setAgentDir(path.join(getConfigRootDir(), "agent")));
	const id = Bun.randomUUIDv7();
	const name = neutralName ? "archive-without-id.jsonl" : `2026-11-17T00-00-00-000Z_${id}.jsonl`;
	const live = path.join(getSessionsDir(getAgentDir()), "--project--", name);
	const archive = path.join(getArchivedSessionsDir(getAgentDir()), "--project--", `${name}.gz`);
	fs.mkdirSync(path.dirname(archive), { recursive: true });
	fs.writeFileSync(archive, gzipSync(transcript(id, "archived", dir.path())));
	const storedText = transcript(storedId ?? id, "stored", dir.path());
	storage.ensureDirSync(path.dirname(live));
	await storage.writeText(live, storedText);
	await storage.drain();
	return { id, live, archive, storedText };
}

/** The archived session's copies on disk: the gzip, and the transcript a restore publishes. */
function onDisk(archived: { live: string; archive: string }): { archived: boolean; live: boolean } {
	return { archived: fs.existsSync(archived.archive), live: fs.existsSync(archived.live) };
}

describe.skipIf(!REDIS_URL)("a switch to a gc --archive copy on a store that takes no ownership lease", () => {
	/** A live agent loop on a session of its own, to switch from. */
	async function switcher(storage: SessionStorage, dir: TempDir) {
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		await appendTurn(manager);
		return { manager, session, mine: { id: manager.getSessionId(), file: manager.getSessionFile() } };
	}

	for (const optIn of ["without an opt-in", "with another session's opt-in"] as const) {
		it(`is refused ${optIn} before the restore moves either copy`, async () => {
			const dir = scratch();
			const storage = await sharedStore();
			const archived = await archivedSession(storage, dir);
			const { manager, session, mine } = await switcher(storage, dir);
			const allowUnleasedResume = optIn === "without an opt-in" ? undefined : Bun.randomUUIDv7();

			await expect(
				session.switchSession(archived.archive, { allowUnleasedResume, keepModel: true }),
			).rejects.toThrow(refusal(archived.id));
			expect(onDisk(archived)).toEqual({ archived: true, live: false });
			expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(mine);
			expect(await storage.readText(archived.live)).toBe(archived.storedText);
		});
	}

	it("is refused before the restore when the store holds another session at the live path", async () => {
		// The opt-in names the archived session, but the load reads the store at the live path, and the store
		// holds another session there: that one is judged before the restore too.
		const dir = scratch();
		const storage = await sharedStore();
		const other = Bun.randomUUIDv7();
		const archived = await archivedSession(storage, dir, other);
		const { manager, session, mine } = await switcher(storage, dir);

		await expect(
			session.switchSession(archived.archive, { allowUnleasedResume: archived.id, keepModel: true }),
		).rejects.toThrow(refusal(other));
		expect(onDisk(archived)).toEqual({ archived: true, live: false });
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(mine);
	});

	it("refuses to restore a different archive installed after consent was checked", async () => {
		const dir = scratch();
		const storage = await sharedStore();
		const archived = await archivedSession(storage, dir, undefined, true);
		const { manager, session, mine } = await switcher(storage, dir);
		const replacement = Bun.randomUUIDv7();
		const replacementGzip = gzipSync(transcript(replacement, "replacement archive", dir.path()));
		const lockPath = path.join(getAgentDir(), "gc.lock");
		const originalOpen = fsp.open;
		let swapped = false;
		const lock = spyOn(fsp, "open").mockImplementation(async (...args: Parameters<typeof originalOpen>) => {
			if (!swapped && args[0] === lockPath && args[1] === "wx") {
				swapped = true;
				const next = archived.archive + ".replacement";
				fs.writeFileSync(next, replacementGzip);
				fs.renameSync(next, archived.archive);
			}
			return originalOpen(...args);
		});
		try {
			const switching = session.switchSession(archived.archive, {
				allowUnleasedResume: archived.id,
				keepModel: true,
			});
			const outcome = await switching.then(
				() => "switched",
				() => "refused",
			);
			expect(swapped).toBe(true);
			const liveBody = fs.existsSync(archived.live) ? fs.readFileSync(archived.live, "utf8") : "";
			const seen = {
				outcome,
				sameSession: manager.getSessionId() === mine.id,
				...onDisk(archived),
				wroteReplacement: liveBody.includes(replacement),
			};
			expect(seen).toEqual({
				outcome: "refused",
				sameSession: true,
				archived: true,
				live: false,
				wroteReplacement: false,
			});
		} finally {
			lock.mockRestore();
		}
	});

	it("a store key replaced after preflight is refused before the archive is moved", async () => {
		const dir = scratch();
		const prefix = `review-archive-key:${crypto.randomUUID()}:`;
		const storage = await sharedStore(prefix);
		const other = await sharedStore(prefix);
		const archived = await archivedSession(storage, dir);
		const { manager, session, mine } = await switcher(storage, dir);
		const replacement = Bun.randomUUIDv7();
		const replacementBody = transcript(replacement, "replacement stored session", dir.path());
		const lockPath = path.join(getAgentDir(), "gc.lock");
		const originalOpen = fsp.open;
		let swapped = false;
		const lock = spyOn(fsp, "open").mockImplementation(async (...args: Parameters<typeof originalOpen>) => {
			if (!swapped && args[0] === lockPath && args[1] === "wx") {
				swapped = true;
				await other.writeText(archived.live, replacementBody);
				await other.drain();
			}
			return originalOpen(...args);
		});
		try {
			const switching = session.switchSession(archived.archive, {
				allowUnleasedResume: archived.id,
				keepModel: true,
			});
			const refused = await switching.then(
				() => false,
				(error: unknown) => error instanceof Error && error.message.includes(refusal(replacement)),
			);
			expect(swapped).toBe(true);
			const seen = {
				refused,
				sameSession: manager.getSessionId() === mine.id,
				...onDisk(archived),
				redisUnchanged: (await other.readText(archived.live)) === replacementBody,
			};
			expect(seen).toEqual({
				refused: true,
				sameSession: true,
				archived: true,
				live: false,
				redisUnchanged: true,
			});
		} finally {
			lock.mockRestore();
		}
	});

	it("restores and opens the archived session with the opt-in for it", async () => {
		// The control: the same switch with the opt-in restores, so the refusals above are about the opt-in.
		const dir = scratch();
		const storage = await sharedStore();
		const archived = await archivedSession(storage, dir);
		const { manager, session } = await switcher(storage, dir);

		expect(await session.switchSession(archived.archive, { allowUnleasedResume: archived.id, keepModel: true })).toBe(
			true,
		);
		expect(manager.getSessionId()).toBe(archived.id);
		expect(onDisk(archived)).toEqual({ archived: false, live: true });
	});

	it("the command line's resume of the archive path moves neither copy without the opt-in", async () => {
		// A guard: the command resolves the path in the configured store, which holds no `.gz` key, so it stops
		// before any restore.
		const dir = scratch();
		const storage = await sharedStore();
		const archived = await archivedSession(storage, dir);
		const storageBefore = defaultSessionStorage();
		cleanups.push(() => setDefaultSessionStorage(storageBefore));
		setDefaultSessionStorage(storage);
		const settings = Settings.isolated({ "marketplace.autoUpdate": "off", "compaction.enabled": false });
		const parsed = parseArgs(["--resume", archived.archive, "--session-dir", path.dirname(archived.live)]);
		const opened = await createSessionManager(parsed, dir.path(), settings, async () => "keep", {
			deferTransferChecks: true,
		}).then(
			manager => {
				cleanups.push(() => manager?.close());
				return manager?.getSessionId();
			},
			() => undefined,
		);

		expect(opened).toBeUndefined();
		expect(onDisk(archived)).toEqual({ archived: true, live: false });
	});
});
