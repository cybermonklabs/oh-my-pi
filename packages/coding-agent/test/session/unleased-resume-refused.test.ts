/**
 * A resume whose ownership lease cannot be taken is refused, on file storage and on SQLite, whose lease is an OS lock
 * in the owners directory. The lock call fails when that directory is not one this user owns and nobody else can
 * enter. Before, the claim of a stored session counted as held without the lock, so every process that met the same
 * fault resumed the session too, and each appended to its journal. A new session was refused already: nothing on disk
 * tells two starts under one id apart. One process: the owners directory is `PI_TEST_SESSION_OWNERS_DIR`.
 *
 * On SQLite the claim reads the database file, so a session another process stored after this process loaded its
 * index is refused too.
 *
 * Controls: the same steps with a directory this user owns take the lease and go on; a key no store holds is claimed.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { openLeaseDb, transcript } from "./sql-session-lease-fixture";

// An agent session's start reads settings, models and extensions: on a loaded machine that takes longer than 5 s.
setDefaultTimeout(60_000);

const OWNERS_ENV = "PI_TEST_SESSION_OWNERS_DIR";
const ownersBefore = process.env[OWNERS_ENV];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	process.env[OWNERS_ENV] = ownersBefore;
});

/** A scratch dir, and the owners directory path the process uses from now on: `<scratch>/owners`. */
function scratch(): { dir: TempDir; owners: string } {
	const dir = TempDir.createSync("@omp-unleased-resume-");
	cleanups.push(() => dir.remove());
	const owners = dir.join("owners");
	process.env[OWNERS_ENV] = owners;
	return { dir, owners };
}

/**
 * Make `owners` a symlink to a private directory: no private directory this user owns is there. A directory already
 * at that path (one an agent loop took a lease in) moves aside and comes back at the end of the case, with the
 * leases it holds.
 */
function unusable(dir: TempDir, owners: string): void {
	if (fs.existsSync(owners)) {
		const moved = `${owners}.moved`;
		fs.renameSync(owners, moved);
		cleanups.push(() => {
			if (fs.lstatSync(owners).isSymbolicLink()) fs.unlinkSync(owners);
			fs.renameSync(moved, owners);
		});
		fs.symlinkSync(moved, owners);
		return;
	}
	const target = dir.join("owners-target");
	fs.mkdirSync(target, { mode: 0o700 });
	fs.symlinkSync(target, owners);
}

function refusal(id: string, owners: string): string {
	return (
		`Session ${id} cannot be resumed: its ownership lease cannot be taken: ` +
		`Session ownership lease directory ${owners} is not a private directory owned by this user.`
	);
}

/** A stored session at `<dir>/sessions/<ts>_<id>.jsonl` in `storage`. */
async function storedSession(dir: TempDir, storage: SessionStorage): Promise<{ id: string; file: string }> {
	const id = Bun.randomUUIDv7();
	const file = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	await storage.writeText(file, transcript(id, "stored", dir.path()));
	await storage.drain();
	return { id, file };
}

/** An agent loop on `manager`, disposed at the end of the case unless `disposeAtEnd` is false. */
async function agentOn(
	manager: SessionManager,
	cwd: string,
	options: { additionalDirectories?: string[]; disposeAtEnd?: boolean } = {},
) {
	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		additionalDirectories: options.additionalDirectories,
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		settings: Settings.isolated({ "compaction.enabled": false }),
	});
	if (options.disposeAtEnd !== false) cleanups.push(() => session.dispose());
	return session;
}

describe("a resume on file storage whose lease cannot be taken", () => {
	it("is refused when the agent loop claims it, writes nothing, and the same manager takes the lease later", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		expect(() => manager.claimForWriting()).toThrow(refusal(id, owners));
		await expect(agentOn(manager, dir.path())).rejects.toThrow(refusal(id, owners));
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
		// Once the directory can be used, the same manager takes the lease.
		fs.unlinkSync(owners);
		manager.claimForWriting();
		expect(isSessionLeaseHeld(id)).toBe(true);
	});

	it("control: with a directory this user owns, the same resume takes the lease and starts", async () => {
		const { dir } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		expect({ id: session.sessionManager.getSessionId(), held: isSessionLeaseHeld(id) }).toEqual({ id, held: true });
	});

	it("is refused before a startup write changes the journal (workspace roots)", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const extraRoot = dir.join("extra-root");
		fs.mkdirSync(extraRoot);
		await expect(agentOn(manager, dir.path(), { additionalDirectories: [extraRoot] })).rejects.toThrow(
			refusal(id, owners),
		);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
	});

	it("refuses a write of an SDK manager that never claimed it, and puts nothing into the journal", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		expect(() =>
			manager.appendMessage({ role: "user", content: "written without an entry point", timestamp: Date.now() }),
		).toThrow(refusal(id, owners));
		await manager.flush().catch(() => undefined);
		// The close's last write of the unsaved entry is refused the same way: it fails, and the journal stays.
		await manager.close().catch(() => undefined);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
	});

	it("refuses a switch to a stored session, and keeps the session it had and that session's lease", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		expect(isSessionLeaseHeld(before.id)).toBe(true);
		// The directory moves aside and a symlink takes its place: the outgoing lease stays held in the moved one.
		unusable(dir, owners);
		await expect(session.switchSession(file)).rejects.toThrow(refusal(id, owners));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
		expect(isSessionLeaseHeld(before.id)).toBe(true);
	});

	it("control: a switch to a stored session with a directory this user owns adopts it under its lease", async () => {
		const { dir } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		await session.switchSession(file);
		expect({ id: manager.getSessionId(), held: isSessionLeaseHeld(id) }).toEqual({ id, held: true });
	});
});

describe("a resume on SQLite whose lease cannot be taken", () => {
	it("is refused when the opened session is claimed, and a switch to it is refused", async () => {
		const { owners } = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const { id, file } = await storedSession(db.dir, storage);
		const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), storage);
		const session = await agentOn(manager, db.dir.path(), { disposeAtEnd: false });
		try {
			unusable(db.dir, owners);
			const opened = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			try {
				await expect(opened.claimOpenedSession()).rejects.toThrow(refusal(id, owners));
				expect(() => opened.claimForWriting()).toThrow(refusal(id, owners));
			} finally {
				await opened.close();
			}
			const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
			await expect(session.switchSession(file)).rejects.toThrow(refusal(id, owners));
			expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
			expect((await db.row(file))?.content).toBe(transcript(id, "stored", db.dir.path()));
		} finally {
			await session.dispose();
		}
	});

	it("is refused for a stored session whose header is longer than the first 64 KiB the claim reads", async () => {
		const { owners } = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const id = Bun.randomUUIDv7();
		const file = path.join(db.dir.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		const header = { type: "session", version: 3, id, timestamp: "2026-11-17T00:00:00.000Z", cwd: db.dir.path() };
		const body = `${JSON.stringify({ ...header, pad: "x".repeat(80 * 1024) })}\n`;
		await storage.writeText(file, body);
		await storage.drain();
		unusable(db.dir, owners);
		const opened = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		try {
			expect(opened.getSessionId()).toBe(id);
			await expect(opened.claimOpenedSession()).rejects.toThrow(refusal(id, owners));
		} finally {
			await opened.close();
		}
		expect((await db.row(file))?.content).toBe(body);
	});

	it("refuses a writer claim of a session another store stored after this store loaded its index", async () => {
		const { owners } = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const other = await db.open();
		const { id, file } = await storedSession(db.dir, other);
		unusable(db.dir, owners);
		expect(() => storage.claimSession?.(id, file, { writer: true })).toThrow(refusal(id, owners));
		expect((await db.row(file))?.content).toBe(transcript(id, "stored", db.dir.path()));
	});

	it("control: a writer claim of a key no store holds is taken under the same fault", async () => {
		const { dir, owners } = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const id = Bun.randomUUIDv7();
		const file = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		unusable(dir, owners);
		const release = storage.claimSession?.(id, file, { writer: true });
		expect(typeof release).toBe("function");
		release?.();
	});

	it("control: with a directory this user owns, the opened session is claimed", async () => {
		scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const { id, file } = await storedSession(db.dir, storage);
		const opened = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		try {
			await opened.claimOpenedSession();
			expect({ id: opened.getSessionId(), elsewhere: opened.isOwnedElsewhere() }).toEqual({ id, elsewhere: false });
		} finally {
			await opened.close();
		}
	});
});
