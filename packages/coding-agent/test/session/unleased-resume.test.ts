/**
 * A resume whose ownership lease cannot be taken is refused (file storage and SQLite, whose lease is an OS lock in
 * the owners directory). The lock call fails when that directory is not one this user owns and nobody else can
 * enter: the claim then counts as held so a new session is never moved off its file, but a session opened from the
 * store (`--resume`, `--continue`, an RPC or ACP open or switch, the SDK) stops with an error that names the reason
 * and the directory. A directory this user owns whose only fault is its group or other mode bits is set back to
 * 0700 first. One process: the owners directory is `PI_TEST_SESSION_OWNERS_DIR`.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { claimRestoreLease, restoreArchivedSession } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	SessionLeaseUnavailableError,
	type SessionStorage,
	unleasedClaimError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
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
		`Session ownership lease directory ${owners} is not a private directory owned by this user. ` +
		`Make ${owners} a directory this user owns with mode 0700, then open this session again.`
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
async function agentOn(manager: SessionManager, cwd: string, disposeAtEnd = true) {
	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		settings: Settings.isolated({ "compaction.enabled": false }),
	});
	if (disposeAtEnd) cleanups.push(() => session.dispose());
	return session;
}

describe("the owners directory of the session leases", () => {
	it("sets a directory this user owns back to 0700 and takes the lease", () => {
		const { dir, owners } = scratch();
		fs.mkdirSync(owners);
		fs.chmodSync(owners, 0o755);
		const id = Bun.randomUUIDv7();
		const release = new FileSessionStorage().claimSession(id, dir.join("s.jsonl"), { writer: true });
		expect(release).toBeFunction();
		cleanups.push(() => release?.());
		expect({
			mode: (fs.statSync(owners).mode & 0o777).toString(8),
			unleased: release ? unleasedClaimError(release) : "no claim",
			held: isSessionLeaseHeld(id),
		}).toEqual({ mode: "700", unleased: undefined, held: true });
	});

	it("counts a claim it cannot take as held, records why, and no capture writer is verified under it", () => {
		const { dir, owners } = scratch();
		unusable(dir, owners);
		const id = Bun.randomUUIDv7();
		const file = dir.join("s.jsonl");
		const storage = new FileSessionStorage();
		const release = storage.claimSession(id, file, { writer: true });
		expect(release).toBeFunction();
		if (!release) return;
		const error = unleasedClaimError(release);
		expect(error).toBeInstanceOf(SessionLeaseUnavailableError);
		expect(error?.message).toBe(refusal(id, owners));
		expect(storage.hasVerifiedCaptureWriter(id, file, release)).toBe(false);
		// A symlink is never set back to 0700.
		expect(fs.lstatSync(owners).isSymbolicLink()).toBe(true);
		release();
	});
});

describe("a resume on file storage whose lease cannot be taken", () => {
	it("is refused when it is claimed, at every step that claims it, and nothing stays claimed", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		await expect(manager.claimOpenedSession()).rejects.toThrow(refusal(id, owners));
		expect(() => manager.isOwnedElsewhere()).toThrow(refusal(id, owners));
		expect(() => manager.claimForWriting()).toThrow(refusal(id, owners));
		await expect(agentOn(manager, dir.path())).rejects.toThrow(refusal(id, owners));
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
		// Once the directory can be used, the same manager takes the lease.
		fs.unlinkSync(owners);
		manager.claimForWriting();
		expect(isSessionLeaseHeld(id)).toBe(true);
	});

	it("gives back, when a startup fails, the claim of a sibling a startup write moved the session to", async () => {
		const { dir } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		// Another writer holds the session (a second claim of this process stands in for another process).
		const other = new FileSessionStorage().claimSession(id, file, { writer: true });
		cleanups.push(() => other?.());
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const undo = manager.claimForWriting();
		manager.appendMessage({ role: "user", content: "a startup write", timestamp: Date.now() });
		await manager.flush();
		const sibling = manager.getSessionId();
		expect(sibling).not.toBe(id);
		expect(isSessionLeaseHeld(sibling)).toBe(true);
		undo();
		expect(isSessionLeaseHeld(sibling)).toBe(false);
	});

	it("does not refuse a brand-new session, whose claim still counts as held", async () => {
		const { dir, owners } = scratch();
		unusable(dir, owners);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		manager.appendMessage({ role: "user", content: "a turn", timestamp: Date.now() });
		await manager.flush();
		// A reload reads the session this manager already has: no resume either.
		await session.reload();
		expect(session.sessionManager.getSessionId()).toBe(manager.getSessionId());
	});

	it("refuses a switch to a stored session and stays on the session it had", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		await expect(session.switchSession(file)).rejects.toThrow(refusal(id, owners));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
	});

	it("refuses before a startup write rewrites the journal (workspace roots)", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const extraRoot = dir.join("extra-root");
		fs.mkdirSync(extraRoot);
		await expect(
			createAgentSession({
				cwd: dir.path(),
				sessionManager: manager,
				additionalDirectories: [extraRoot],
				toolNames: [],
				enableMCP: false,
				enableLsp: false,
				disableExtensionDiscovery: true,
				settings: Settings.isolated({ "compaction.enabled": false }),
			}),
		).rejects.toThrow(refusal(id, owners));
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
	});

	it("refuses before a move relocates the journal (a resume from a removed directory)", async () => {
		const { dir, owners } = scratch();
		const goneCwd = dir.join("removed-worktree");
		const id = Bun.randomUUIDv7();
		const file = path.join(dir.join("old-sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const body = transcript(id, "stored", goneCwd);
		fs.writeFileSync(file, body);
		unusable(dir, owners);
		const target = dir.join("sessions");
		await expect(SessionManager.openRelocated(file, goneCwd, dir.path(), target)).rejects.toThrow(
			refusal(id, owners),
		);
		expect(fs.readFileSync(file, "utf8")).toBe(body);
		expect(fs.existsSync(target) ? fs.readdirSync(target).filter(name => name.includes(id)) : []).toEqual([]);
	});

	it("writes a sibling, never the journal, when a resume writes before any refusal", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		unusable(dir, owners);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		manager.appendMessage({ role: "user", content: "written without an entry point", timestamp: Date.now() });
		await manager.flush();
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
		expect(manager.getSessionId()).not.toBe(id);
		expect(fs.readFileSync(manager.getSessionFile() ?? "", "utf8")).toContain("written without an entry point");
	});

	it("does not refuse a fresh session under a launcher-named id, nor a clone of a new session", async () => {
		const { dir, owners } = scratch();
		unusable(dir, owners);
		const named = Bun.randomUUIDv7();
		const creation = await SessionManager.createWithSessionId(
			dir.path(),
			dir.join("sessions"),
			named,
			async () => false,
		);
		expect(creation.status).toBe("created");
		if (creation.status !== "created") return;
		const manager = creation.manager;
		cleanups.push(() => manager.close());
		manager.claimForWriting();
		expect(manager.isOwnedElsewhere()).toBe(false);
		const clone = manager.cloneCurrentSession();
		cleanups.push(() => clone.close());
		expect(clone.isOwnedElsewhere()).toBe(false);
	});

	it("keeps the outgoing session's lease when a switch is refused", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		const outgoing = manager.getSessionId();
		expect(isSessionLeaseHeld(outgoing)).toBe(true);
		// The directory moves aside and a symlink takes its place: the outgoing lease stays held in the moved one.
		const moved = `${owners}.moved`;
		fs.renameSync(owners, moved);
		fs.symlinkSync(moved, owners);
		try {
			await expect(session.switchSession(file)).rejects.toThrow(refusal(id, owners));
		} finally {
			fs.unlinkSync(owners);
			fs.renameSync(moved, owners);
		}
		expect({ id: manager.getSessionId(), held: isSessionLeaseHeld(outgoing) }).toEqual({ id: outgoing, held: true });
	});

	it("refuses a switch whose load reads another session than the one it claimed", async () => {
		const { dir, owners } = scratch();
		const probed = Bun.randomUUIDv7();
		const loaded = Bun.randomUUIDv7();
		const file = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${probed}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, transcript(probed, "probed", dir.path()));
		/** Takes the probed session's claim, as held, and puts another session at its path right then. */
		class SwappingStorage extends FileSessionStorage {
			override claimSession(
				sessionId: string,
				sessionPath: string,
				options?: Parameters<FileSessionStorage["claimSession"]>[2],
			): (() => void) | null {
				if (sessionId !== probed) return super.claimSession(sessionId, sessionPath, options);
				fs.writeFileSync(file, transcript(loaded, "loaded", dir.path()));
				return () => {};
			}
		}
		const storage = new SwappingStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		const moved = `${owners}.moved`;
		fs.renameSync(owners, moved);
		fs.symlinkSync(moved, owners);
		try {
			await expect(session.switchSession(file)).rejects.toThrow(refusal(loaded, owners));
		} finally {
			fs.unlinkSync(owners);
			fs.renameSync(moved, owners);
		}
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(loaded, "loaded", dir.path()));
	});

	it("refuses a direct claimed switch whose load reads another session, on a manager no agent loop owns", async () => {
		const { dir, owners } = scratch();
		const probed = Bun.randomUUIDv7();
		const loaded = Bun.randomUUIDv7();
		const file = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${probed}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, transcript(probed, "probed", dir.path()));
		/** Takes the probed session's claim, as held, and puts another session at its path right then. */
		class SwappingStorage extends FileSessionStorage {
			override claimSession(
				sessionId: string,
				sessionPath: string,
				options?: Parameters<FileSessionStorage["claimSession"]>[2],
			): (() => void) | null {
				if (sessionId !== probed) return super.claimSession(sessionId, sessionPath, options);
				fs.writeFileSync(file, transcript(loaded, "loaded", dir.path()));
				return () => {};
			}
		}
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), new SwappingStorage());
		cleanups.push(() => manager.close());
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		unusable(dir, owners);
		// No agent loop owns this manager, so its adoption claims nothing and refuses nothing, and the public call has
		// no rollback: the session the load read must be judged before this manager takes it.
		await expect(manager.setSessionFile(file, { claim: {} })).rejects.toThrow(refusal(loaded, owners));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
	});

	it("refuses a switch whose session was held at the probe and whose lease cannot be taken at the load", async () => {
		const { dir, owners } = scratch();
		const id = Bun.randomUUIDv7();
		const file = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, transcript(id, "held", dir.path()));
		// Another writer holds the session when the switch claims it (a second claim of this process stands in for
		// another process), so the switch takes no claim of its own and asks for none again; the holder lets go and
		// the owners directory becomes one this user cannot use while the target loads, so the claim the session
		// would go on under, taken after the load, holds no lease. The header id stays the same throughout.
		const other = { release: new FileSessionStorage().claimSession(id, file, { writer: true }) };
		expect(other.release).toBeFunction();
		const moved = `${owners}.moved`;
		class LettingGoStorage extends FileSessionStorage {
			override async readText(readPath: string): Promise<string> {
				const text = await super.readText(readPath);
				if (path.resolve(readPath) === path.resolve(file) && other.release) {
					other.release();
					other.release = null;
					fs.renameSync(owners, moved);
					fs.symlinkSync(moved, owners);
				}
				return text;
			}
		}
		const storage = new LettingGoStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		manager.appendMessage({ role: "user", content: "before the switch", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		expect(fs.existsSync(before.file ?? "")).toBe(true);
		try {
			await expect(session.switchSession(file)).rejects.toThrow(refusal(id, owners));
		} finally {
			if (fs.lstatSync(owners).isSymbolicLink()) {
				fs.unlinkSync(owners);
				fs.renameSync(moved, owners);
			}
			other.release?.();
		}
		// The switch's caller rolled it back onto the session it had, and the target is as it was.
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "held", dir.path()));
		// The rollback re-claimed the session it went back to while the directory was unusable, so that claim holds
		// no lease and another process can take the journal. This one writes it no further: its next write goes to a
		// sibling, and the journal the other process holds stays as it was.
		const own = before.file ?? "";
		const ownBytes = fs.readFileSync(own, "utf8");
		const elsewhere = new FileSessionStorage().claimSession(before.id, own, { writer: true });
		expect(elsewhere).toBeFunction();
		cleanups.push(() => elsewhere?.());
		manager.appendMessage({ role: "user", content: "after the rollback", timestamp: Date.now() });
		await manager.flush();
		expect(fs.readFileSync(own, "utf8")).toBe(ownBytes);
		expect(manager.getSessionFile()).not.toBe(own);
		expect(fs.readFileSync(manager.getSessionFile() ?? "", "utf8")).toContain("after the rollback");
	});

	it("names the lock, and no remedy it cannot give, when the lease fails inside a directory it can use", () => {
		const { dir, owners } = scratch();
		fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
		const id = Bun.randomUUIDv7();
		// A stray directory at the lock's own name: the lock call fails inside an owners directory with nothing
		// wrong with it, so "make it a directory you own with mode 0700" would be no remedy at all.
		fs.mkdirSync(path.join(owners, `${id}.lock`));
		const release = new FileSessionStorage().claimSession(id, dir.join("s.jsonl"), { writer: true });
		expect(release).toBeFunction();
		if (!release) return;
		const error = unleasedClaimError(release);
		release();
		expect(error?.message).toStartWith(
			`Session ${id} cannot be resumed: its ownership lease cannot be taken: ${path.join(owners, `${id}.lock`)}: `,
		);
		expect(error?.message).not.toContain("mode 0700");
	});

	it("changes nothing when a direct switch with no claim of its own is refused", async () => {
		const { dir, owners } = scratch();
		const storage = new FileSessionStorage();
		const { id, file } = await storedSession(dir, storage);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		await agentOn(manager, dir.path());
		manager.appendMessage({ role: "user", content: "before the switch", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		unusable(dir, owners);
		// The public call takes no claim and has no rollback of its own, so the refusal must come before the load:
		// a throw after the adoption would leave this manager on the session it was refused.
		await expect(manager.setSessionFile(file)).rejects.toThrow(refusal(id, owners));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		expect(fs.readFileSync(file, "utf8")).toBe(transcript(id, "stored", dir.path()));
	});

	it("writes a freshly created journal no further when the rollback's claim holds no lease", async () => {
		const { dir, owners } = scratch();
		const id = Bun.randomUUIDv7();
		const target = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, transcript(id, "the switch target", dir.path()));
		// The session rolled back to is one this manager created in this run, so it has no partial history behind
		// it: the case where a second writer's appends and this one's interleave in a journal neither can lease.
		const held = { release: new FileSessionStorage().claimSession(id, target, { writer: true }) };
		expect(held.release).toBeFunction();
		cleanups.push(() => held.release?.());
		const moved = `${owners}.moved`;
		class BreakingStorage extends FileSessionStorage {
			override async readText(readPath: string): Promise<string> {
				const text = await super.readText(readPath);
				if (path.resolve(readPath) === path.resolve(target) && held.release) {
					held.release();
					held.release = null;
					fs.renameSync(owners, moved);
					fs.symlinkSync(moved, owners);
				}
				return text;
			}
		}
		const storage = new BreakingStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		manager.appendMessage({ role: "user", content: "before the switch", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const own = { id: manager.getSessionId(), file: manager.getSessionFile() ?? "" };
		const ownBytes = fs.readFileSync(own.file, "utf8");
		// Another process takes that journal while the switch runs; its lease is one this process cannot re-take,
		// since the owners directory is unusable from the load on and stays so through the write below.
		try {
			await expect(session.switchSession(target)).rejects.toThrow(refusal(id, owners));
			const elsewhere = new FileSessionStorage().claimSession(own.id, own.file, { writer: true });
			manager.appendMessage({ role: "user", content: "after the rollback", timestamp: Date.now() });
			await manager.flush();
			elsewhere?.();
		} finally {
			if (fs.lstatSync(owners).isSymbolicLink()) {
				fs.unlinkSync(owners);
				fs.renameSync(moved, owners);
			}
		}
		// The write after the rollback went to a sibling, not into the journal this process can no longer hold.
		expect(fs.readFileSync(own.file, "utf8")).toBe(ownBytes);
		expect(manager.getSessionFile()).not.toBe(own.file);
		expect(fs.readFileSync(manager.getSessionFile() ?? "", "utf8")).toContain("after the rollback");
	});
});

/** Restore `archive` the way `omp gc --restore` does: under the session's writer lease, taken for the restore. */
async function restoreUnderLease(archive: string, agentDir: string): Promise<void> {
	const held = await claimRestoreLease(archive, agentDir);
	try {
		await restoreArchivedSession(held.lease, archive, agentDir);
	} finally {
		held.release();
	}
}

describe("an archived session whose lease cannot be taken", () => {
	it("is refused before its transcript is published and its archive copy dropped", async () => {
		const { dir, owners } = scratch();
		const agentDir = dir.join("agent");
		const id = Bun.randomUUIDv7();
		const name = `2026-11-17T00-00-00-000Z_${id}.jsonl`;
		const archive = path.join(agentDir, "archive", "sessions", "-project-", `${name}.gz`);
		const live = path.join(agentDir, "sessions", "-project-", name);
		fs.mkdirSync(path.dirname(archive), { recursive: true });
		fs.writeFileSync(archive, Bun.gzipSync(Buffer.from(transcript(id, "archived", dir.path()))));
		const archived = fs.readFileSync(archive);
		unusable(dir, owners);
		await expect(restoreUnderLease(archive, agentDir)).rejects.toThrow(refusal(id, owners));
		expect({ live: fs.existsSync(live), archive: fs.readFileSync(archive).equals(archived) }).toEqual({
			live: false,
			archive: true,
		});
	});

	it("is refused when its name carries no session id, by the id its own transcript holds", async () => {
		const { dir, owners } = scratch();
		const agentDir = dir.join("agent");
		const id = Bun.randomUUIDv7();
		// An archive the restore accepts whose name carries no session id: the live path it publishes to is
		// `named-by-hand.jsonl`, so only the transcript's own header says which session this is.
		const archive = path.join(agentDir, "archive", "sessions", "-project-", "named-by-hand.jsonl.gz");
		const live = path.join(agentDir, "sessions", "-project-", "named-by-hand.jsonl");
		fs.mkdirSync(path.dirname(archive), { recursive: true });
		fs.writeFileSync(archive, Bun.gzipSync(Buffer.from(transcript(id, "archived", dir.path()))));
		const archived = fs.readFileSync(archive);
		unusable(dir, owners);
		await expect(restoreUnderLease(archive, agentDir)).rejects.toThrow(refusal(id, owners));
		expect({ live: fs.existsSync(live), archive: fs.readFileSync(archive).equals(archived) }).toEqual({
			live: false,
			archive: true,
		});
	});

	it("keeps its lease from the publication to the removal, so no other process takes the session between them", async () => {
		const { dir } = scratch();
		const agentDir = dir.join("agent");
		const id = Bun.randomUUIDv7();
		const name = `2026-11-17T00-00-00-000Z_${id}.jsonl`;
		const archive = path.join(agentDir, "archive", "sessions", "-project-", `${name}.gz`);
		const live = path.join(agentDir, "sessions", "-project-", name);
		fs.mkdirSync(path.dirname(archive), { recursive: true });
		fs.writeFileSync(archive, Bun.gzipSync(Buffer.from(transcript(id, "archived", dir.path()))));
		// What another process would meet at the moment the archive copy is dropped: the transcript is at its live
		// path by then, so a claim granted there would let that process write the session this restore is opening.
		const atRemoval: Array<{ live: boolean; taken: boolean }> = [];
		// The removal takes the archive off its name (a rename to a private name) and drops it there, or, before
		// round 8, removed the name: either is the moment of removal.
		const atArchive = (target: unknown) => {
			if (path.resolve(String(target)) !== path.resolve(archive)) return;
			const elsewhere = new FileSessionStorage().claimSession(id, live, { writer: true });
			atRemoval.push({ live: fs.existsSync(live), taken: elsewhere !== null });
			elsewhere?.();
		};
		const realRm = fsp.rm.bind(fsp);
		const realRename = fsp.rename.bind(fsp);
		const rm = spyOn(fsp, "rm").mockImplementation((async (target: string, options?: object) => {
			atArchive(target);
			return await realRm(target, options);
		}) as typeof fsp.rm);
		const rename = spyOn(fsp, "rename").mockImplementation((async (source: string, destination: string) => {
			atArchive(source);
			return await realRename(source, destination);
		}) as typeof fsp.rename);
		try {
			await restoreUnderLease(archive, agentDir);
		} finally {
			rm.mockRestore();
			rename.mockRestore();
		}
		expect(atRemoval).toEqual([{ live: true, taken: false }]);
		expect(fs.existsSync(live)).toBe(true);
	});
});

describe("a resume on SQLite whose lease cannot be taken", () => {
	it("is refused when the opened session is claimed, and a switch to it is refused", async () => {
		const { owners } = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const { id, file } = await storedSession(db.dir, storage);
		unusable(db.dir, owners);
		const opened = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		await expect(opened.claimOpenedSession()).rejects.toThrow(refusal(id, owners));
		expect(() => opened.claimForWriting()).toThrow(refusal(id, owners));
		await opened.close();

		const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), storage);
		const session = await agentOn(manager, db.dir.path(), false);
		try {
			const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
			await expect(session.switchSession(file)).rejects.toThrow(refusal(id, owners));
			expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
			expect((await db.row(file))?.content).toBe(transcript(id, "stored", db.dir.path()));
		} finally {
			await session.dispose();
		}
	}, 60_000);

	it("logs the lock refusal it records in the store's own words, and no driver field", async () => {
		const { owners } = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open();
		const { id, file } = await storedSession(db.dir, storage);
		unusable(db.dir, owners);
		const debug = spyOn(logger, "debug").mockImplementation(() => {});
		try {
			const opened = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			await expect(opened.claimOpenedSession()).rejects.toThrow(refusal(id, owners));
			await opened.close();
			const logged = debug.mock.calls.filter(
				([message]) => message === "SqlSessionStorage could not take a session lock",
			);
			// A control: the refused lock reached this log, so an empty check below cannot pass.
			expect(logged.length).toBeGreaterThan(0);
			for (const [, context] of logged) {
				expect(context).toMatchObject({ sessionId: id, message: expect.stringContaining(owners) });
				expect(context).not.toHaveProperty("error");
			}
		} finally {
			debug.mockRestore();
		}
	}, 60_000);

	it("is refused when another live process holds the session, before it touches either copy", async () => {
		const { dir } = scratch();
		const agentDir = dir.join("agent");
		const id = Bun.randomUUIDv7();
		const name = `2026-11-17T00-00-00-000Z_${id}.jsonl`;
		const archive = path.join(agentDir, "archive", "sessions", "-project-", `${name}.gz`);
		const live = path.join(agentDir, "sessions", "-project-", name);
		const liveArtifacts = live.slice(0, -".jsonl".length);
		fs.mkdirSync(path.dirname(archive), { recursive: true });
		fs.writeFileSync(archive, Bun.gzipSync(Buffer.from(transcript(id, "archived", dir.path()))));
		fs.mkdirSync(`${archive.slice(0, -".jsonl.gz".length)}.jsonl`, { recursive: true });
		fs.writeFileSync(
			path.join(`${archive.slice(0, -".jsonl.gz".length)}.jsonl`, "0-task.jsonl"),
			"archived output\n",
		);
		// The holder's own live files: the restore would publish over them and drop the archive copy.
		fs.mkdirSync(liveArtifacts, { recursive: true });
		fs.writeFileSync(path.join(liveArtifacts, "0-task.jsonl"), "new live process output\n");
		const archived = fs.readFileSync(archive);
		const holder = new FileSessionStorage().claimSession(id, live, { writer: true });
		expect(holder).toBeFunction();
		cleanups.push(() => holder?.());
		await expect(restoreUnderLease(archive, agentDir)).rejects.toThrow(
			`Session ${id} cannot be restored: another omp process holds it`,
		);
		expect({
			artifacts: fs.readFileSync(path.join(liveArtifacts, "0-task.jsonl"), "utf8"),
			archive: fs.readFileSync(archive).equals(archived),
		}).toEqual({ artifacts: "new live process output\n", archive: true });
	});

	it("is refused by the id its transcript holds however big that transcript is", async () => {
		const { dir, owners } = scratch();
		const agentDir = dir.join("agent");
		const id = Bun.randomUUIDv7();
		// Past one inflate chunk: the head reader stops early, which destroys its source, and the id it already read
		// must survive that. A few hundred bytes would pass whatever the reader did with the abort.
		const body =
			transcript(id, "archived", dir.path()) +
			`${JSON.stringify({ role: "user", content: "x".repeat(200), timestamp: 1 })}\n`.repeat(500);
		expect(body.length).toBeGreaterThan(64 * 1024);
		const archive = path.join(agentDir, "archive", "sessions", "-project-", "named-by-hand.jsonl.gz");
		const live = path.join(agentDir, "sessions", "-project-", "named-by-hand.jsonl");
		fs.mkdirSync(path.dirname(archive), { recursive: true });
		fs.writeFileSync(archive, Bun.gzipSync(Buffer.from(body)));
		const archived = fs.readFileSync(archive);
		unusable(dir, owners);
		await expect(restoreUnderLease(archive, agentDir)).rejects.toThrow(refusal(id, owners));
		expect({ live: fs.existsSync(live), archive: fs.readFileSync(archive).equals(archived) }).toEqual({
			live: false,
			archive: true,
		});
	});
});
