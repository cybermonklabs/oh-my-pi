/**
 * The session journal's one writer capability (`writer-lease.ts`), checked by type and at run time.
 *
 * The type rows are `// @ts-expect-error` lines that `bun run check:types` (the harness's `--check types`) compiles:
 * each line must fail to compile, so a journal write or a lifecycle transition without a lease, or a lease made
 * outside its module, turns the type check red. The run-time rows show what a revoked lease, a lease of another
 * journal and a claim the store did not confirm do, and that a lease's consent comes from the opt-in at its mint and
 * reaches the store only with the writes made under that lease.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	restoreArchivedSession,
	restoreArchivedSessionLocked,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	markUnleasedClaim,
	SessionLeaseLostError,
	SessionLeaseUnavailableError,
	type SessionStorage,
	type SessionStorageWriter,
	unleasedClaimError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	beginLeaseMove,
	beginSessionCreation,
	confirmWriterClaim,
	confirmWriterClaimNow,
	copyJournalForInspection,
	journalWrite,
	revokeLease,
	type SessionStorageReads,
	type SessionStore,
	WriterLease,
	WriterLeaseRevokedError,
	WriterLeaseSource,
} from "@oh-my-pi/pi-coding-agent/session/writer-lease";
import { TempDir } from "@oh-my-pi/pi-utils";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Never called: the type rows. Every `@ts-expect-error` line must fail to compile; one that compiles fails the type
 * check ("Unused '@ts-expect-error' directive").
 */
export function typeRows(storage: SessionStorage, store: SessionStore, manager: SessionManager, lease: WriterLease) {
	// A store with its journal writes withheld (what SessionManager holds) writes no journal directly.
	// @ts-expect-error the append writer opens only under a lease
	store.openWriter("a.jsonl", { flags: "a" });
	// @ts-expect-error a synchronous rewrite goes through journalWrite
	store.writeTextSync("a.jsonl", "");
	// @ts-expect-error a synchronous line rewrite goes through journalWrite
	store.writeLinesSync?.("a.jsonl", []);
	// @ts-expect-error an atomic rewrite goes through journalWrite
	store.writeTextAtomic("a.jsonl", "");
	// @ts-expect-error an atomic line rewrite goes through journalWrite
	store.writeLinesAtomic?.("a.jsonl", []);
	// @ts-expect-error the title slot goes through journalWrite
	store.updateSessionTitle("a.jsonl", { title: "t" });
	// @ts-expect-error a journal move goes through journalWrite
	store.rename("a.jsonl", "b.jsonl");
	// @ts-expect-error a journal move goes through journalWrite
	store.renameNoReplace?.("a.jsonl", "b.jsonl");
	// @ts-expect-error a journal delete goes through journalWrite
	store.deleteSessionWithArtifacts("a.jsonl");
	// @ts-expect-error a journal delete goes through journalWrite
	store.deleteSessionWithArtifactsIf?.("a.jsonl", () => true);
	// @ts-expect-error a whole-file write goes through journalWrite
	store.writeText("a.jsonl", "");
	// @ts-expect-error a removal goes through journalWrite
	store.unlink("a.jsonl");
	// @ts-expect-error the manager's store is one with its journal writes withheld
	manager.getStorage().openWriter("a.jsonl");
	// @ts-expect-error a lease's store is one with its journal writes withheld
	lease.storage.writeText("a.jsonl", "");
	// The one write function takes a lease.
	// @ts-expect-error no lease
	journalWrite(undefined, "id", "a.jsonl", { kind: "delete" });
	// @ts-expect-error a store is no lease
	journalWrite(storage, "id", "a.jsonl", { kind: "delete" });
	// Every lifecycle transition takes the lease: the start of an agent loop (the SDK start, a revive).
	// @ts-expect-error no lease
	manager.startAgentLoop();
	// @ts-expect-error a release is no lease
	manager.startAgentLoop(() => {});
	// @ts-expect-error an undefined lease
	manager.startAgentLoop(undefined);
	// An archive restore publishes under the lease of the session it restores, taken before anything moves.
	// @ts-expect-error no lease
	void restoreArchivedSessionLocked("a.jsonl.gz");
	// @ts-expect-error no lease
	void restoreArchivedSession("a.jsonl.gz");
	// Only writer-lease.ts makes a lease.
	// @ts-expect-error the constructor is private
	new WriterLease();
	// @ts-expect-error the constructor is private, with arguments too
	new WriterLease(Symbol("mint"), { storage, sessionId: "id", file: "a.jsonl", consent: undefined });
	// A lease's consent is the opt-in its mint was given, bound to its session; nothing sets it afterwards.
	// @ts-expect-error the consent is read-only
	lease.consent = "id";
	// @ts-expect-error the mint takes the opt-in, not a consent to copy
	void confirmWriterClaim(storage, { sessionId: "id", file: "a.jsonl", release: undefined }, { consent: "id" });
	// A write's key guard is the lease it goes under: there is no guard to hand a write, nor a store-wide one.
	// @ts-expect-error no guard field on a journal write
	void journalWrite(lease, "id", "a.jsonl", { kind: "text", content: "", guard: "id" });
	// @ts-expect-error no store-wide write guard
	storage.guardSessionWrites(() => undefined);
	// A store with its journal writes withheld is no SessionStorage, whose journal writes a helper could call.
	// @ts-expect-error a SessionStore is not a SessionStorage
	const _full: SessionStorage = store;
	const helper = (s: SessionStorage): Promise<void> => s.writeText("a.jsonl", "");
	// @ts-expect-error a helper typed SessionStorage cannot take the manager's store
	helper(manager.getStorage());
	// It is read where a store is read, and a manager built on it mints its leases through a WriterLeaseSource.
	const reads: (s: SessionStorageReads) => boolean = s => s.existsSync("a.jsonl");
	reads(store);
	reads(storage);
	reads(manager.getStorage());
	new WriterLeaseSource(manager.getStorage());
}

/** A store that claims nothing and records the consent of the lease each journal write hands it. */
class RecordingStorage extends MemorySessionStorage {
	readonly consents: Array<{ write: string; consent: string | undefined }> = [];

	override writeText(file: string, content: string, lease?: WriterLease): Promise<void> {
		this.consents.push({ write: "text", consent: lease?.consent });
		return super.writeText(file, content);
	}

	override openWriter(
		file: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
		lease?: WriterLease,
	): SessionStorageWriter {
		this.consents.push({ write: "open-writer", consent: lease?.consent });
		return super.openWriter(file, options);
	}
}

/** A file-storage session journal at a scratch path, its claim, and the lease the claim gives. */
function claimed() {
	const dir = TempDir.createSync("@writer-lease-");
	cleanups.push(() => dir.removeSync());
	const storage = new FileSessionStorage();
	const sessionId = Bun.randomUUIDv7();
	const file = path.join(dir.path(), `2026-12-28T00-00-00-000Z_${sessionId}.jsonl`);
	const release = storage.claimSession(sessionId, file, { writer: true });
	if (!release) throw new Error("the scratch session's claim was refused");
	cleanups.push(release);
	const lease = confirmWriterClaimNow(storage, { sessionId, file, release });
	if (!lease) throw new Error("file storage's answer is final: its claim gives a lease at once");
	return { storage, sessionId, file, release, lease };
}

describe("WriterLease", () => {
	it("writes under a current lease, and refuses every write once it is revoked, writing nothing", async () => {
		const { sessionId, file, lease } = claimed();
		await journalWrite(lease, sessionId, file, { kind: "text", content: "first\n" });
		expect(fs.readFileSync(file, "utf8")).toBe("first\n");
		const writer = journalWrite(lease, sessionId, file, { kind: "open-writer", options: { flags: "a" } });
		revokeLease(lease, "closed");
		expect(lease.revoked).toBeInstanceOf(WriterLeaseRevokedError);
		expect(() => journalWrite(lease, sessionId, file, { kind: "text-sync", content: "second\n" })).toThrow(
			WriterLeaseRevokedError,
		);
		await expect(journalWrite(lease, sessionId, file, { kind: "delete" }) as Promise<void>).rejects.toThrow(
			WriterLeaseRevokedError,
		);
		// The writer opened before the revocation checks the lease again at each append.
		await expect(writer.append("third\n")).rejects.toThrow(WriterLeaseRevokedError);
		if (writer.appendSync) expect(() => writer.appendSync?.("fourth\n")).toThrow(WriterLeaseRevokedError);
		await writer.close();
		expect(fs.readFileSync(file, "utf8")).toBe("first\n");
	});

	it("refuses a write to another session or another journal than the lease's", () => {
		const { sessionId, file, lease } = claimed();
		expect(() => journalWrite(lease, Bun.randomUUIDv7(), file, { kind: "text-sync", content: "x\n" })).toThrow(
			SessionLeaseLostError,
		);
		expect(() =>
			journalWrite(lease, sessionId, `${file}.other.jsonl`, { kind: "text-sync", content: "x\n" }),
		).toThrow(SessionLeaseLostError);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("is made by no one but confirmWriterClaim: a cast past the private constructor refuses at run time", () => {
		const Forged = WriterLease as unknown as new (key: symbol, init: object) => WriterLease;
		expect(() => new Forged(Symbol("WriterLease.mint"), {})).toThrow(TypeError);
	});

	it("gives no lease for a claim the store refused or counted held without its ownership lease", async () => {
		const storage = new FileSessionStorage();
		const sessionId = Bun.randomUUIDv7();
		const file = path.join(TempDir.createSync("@writer-lease-").path(), `${sessionId}.jsonl`);
		expect(confirmWriterClaimNow(storage, { sessionId, file, release: null })).toBeUndefined();
		await expect(confirmWriterClaim(storage, { sessionId, file, release: null })).rejects.toThrow(
			SessionLeaseLostError,
		);
		const unleased = markUnleasedClaim(() => {}, sessionId, new Error("the owners directory is not private"));
		expect(confirmWriterClaimNow(storage, { sessionId, file, release: unleased })).toBeUndefined();
		await expect(confirmWriterClaim(storage, { sessionId, file, release: unleased })).rejects.toThrow(
			SessionLeaseUnavailableError,
		);
	});

	it("leases a session whose id this process minted, provisionally, and only for the attempt that minted it", async () => {
		const dir = TempDir.createSync("@writer-lease-attempt-");
		cleanups.push(() => dir.removeSync());
		const owners = dir.join("owners");
		const previous = process.env.PI_TEST_SESSION_OWNERS_DIR;
		// A symlink is no private directory this user owns, so the ownership lease cannot be taken at all.
		fs.mkdirSync(dir.join("outside"), { recursive: true, mode: 0o700 });
		fs.symlinkSync(dir.join("outside"), owners);
		process.env.PI_TEST_SESSION_OWNERS_DIR = owners;
		cleanups.push(() => {
			if (previous === undefined) delete process.env.PI_TEST_SESSION_OWNERS_DIR;
			else process.env.PI_TEST_SESSION_OWNERS_DIR = previous;
		});
		const storage = new FileSessionStorage();
		const creation = beginSessionCreation();
		const sessionId = creation.sessionId;
		const file = path.join(dir.path(), `2026-12-29T00-00-00-000Z_${sessionId}.jsonl`);
		const release = storage.claimSession(sessionId, file, { writer: true });
		if (!release) throw new Error("a claim the store counts held without its lease was refused");
		cleanups.push(release);
		expect(unleasedClaimError(release)).toBeInstanceOf(SessionLeaseUnavailableError);
		// A journal that already holds a session is no session this process is creating: the store takes no hold
		// beside it, nothing was minted for it here, and such a claim gives no lease at all (a resume, a switch
		// target, a restore).
		const storedId = Bun.randomUUIDv7();
		const stored = path.join(dir.path(), `2026-12-29T00-00-00-000Z_${storedId}.jsonl`);
		const header = {
			type: "session",
			version: 3,
			id: storedId,
			timestamp: "2026-12-29T00:00:00.000Z",
			cwd: dir.path(),
		};
		fs.writeFileSync(stored, `${JSON.stringify(header)}\n`);
		const storedRelease = storage.claimSession(storedId, stored, { writer: true });
		if (!storedRelease) throw new Error("a claim the store counts held without its lease was refused");
		cleanups.push(storedRelease);
		expect(confirmWriterClaimNow(storage, { sessionId: storedId, file: stored, release: storedRelease })).toBe(
			undefined,
		);
		const lease = await confirmWriterClaim(storage, { sessionId, file, release }, { attempt: creation });
		expect(lease.basis).toBe("fresh-attempt");
		await journalWrite(lease, sessionId, file, { kind: "text", content: "fresh\n" });
		expect(fs.readFileSync(file, "utf8")).toBe("fresh\n");
		// A resume, a switch adoption, a restore and an archive refuse it while it is provisional.
		expect(() => lease.assertConfirmed(sessionId, file)).toThrow(SessionLeaseUnavailableError);
		// The same store confirms a claim at once where the owners directory can answer, and that lease is no
		// exception: a confirmed lease stands for a resume, a switch adoption, a restore and an archive.
		const ownersBack = dir.join("owners-usable");
		fs.mkdirSync(ownersBack, { recursive: true, mode: 0o700 });
		process.env.PI_TEST_SESSION_OWNERS_DIR = ownersBack;
		const { sessionId: otherId, file: otherFile, lease: confirmed } = claimed();
		expect(confirmed.basis).toBe("confirmed");
		expect(() => confirmed.assertConfirmed(otherId, otherFile)).not.toThrow();
	});

	it("leases a store that claims nothing with nothing to confirm", async () => {
		const storage = new MemorySessionStorage();
		const sessionId = Bun.randomUUIDv7();
		const lease = await confirmWriterClaim(storage, { sessionId, file: "/memory/a.jsonl", release: undefined });
		await journalWrite(lease, sessionId, "/memory/a.jsonl", { kind: "text", content: "x\n" });
		expect(await storage.readText("/memory/a.jsonl")).toBe("x\n");
	});

	it("starts an agent loop only under the lease of the manager's current session", async () => {
		const dir = TempDir.createSync("@writer-lease-");
		cleanups.push(() => dir.removeSync());
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		const other = SessionManager.create(dir.path(), dir.join("other"), storage);
		try {
			const lease = await manager.confirmWriterLease();
			const otherLease = await other.confirmWriterLease();
			expect(lease).toBeInstanceOf(WriterLease);
			// Another manager's lease is not this manager's.
			expect(() => manager.startAgentLoop(otherLease)).toThrow(SessionLeaseLostError);
			if (!(lease instanceof WriterLease)) throw new Error("a persisted manager is granted a lease");
			revokeLease(lease, "released");
			expect(() => manager.startAgentLoop(lease)).toThrow(WriterLeaseRevokedError);
		} finally {
			await manager.close();
			await other.close();
		}
	});

	it("carries the opt-in its mint was given as its consent, for its own session alone", async () => {
		const storage = new MemorySessionStorage();
		const sessionId = Bun.randomUUIDv7();
		const claim = { sessionId, file: "/memory/a.jsonl", release: undefined };
		const consentOf = async (allowUnleasedResume?: boolean | string) =>
			(await confirmWriterClaim(storage, claim, { allowUnleasedResume })).consent;
		expect({
			bare: await consentOf(true),
			own: await consentOf(sessionId),
			other: await consentOf(Bun.randomUUIDv7()),
			refused: await consentOf(false),
			none: await consentOf(),
			now: confirmWriterClaimNow(storage, claim, { allowUnleasedResume: true })?.consent,
		}).toEqual({
			bare: sessionId,
			own: sessionId,
			other: undefined,
			refused: undefined,
			none: undefined,
			now: sessionId,
		});
	});

	it("hands the store each write's own lease: two leases on one store and key never lend each other a consent", async () => {
		const storage = new RecordingStorage();
		const file = "/memory/a.jsonl";
		const a = Bun.randomUUIDv7();
		const b = Bun.randomUUIDv7();
		const leaseA = await confirmWriterClaim(
			storage,
			{ sessionId: a, file, release: undefined },
			{ allowUnleasedResume: a },
		);
		const leaseB = await confirmWriterClaim(
			storage,
			{ sessionId: b, file, release: undefined },
			{ allowUnleasedResume: b },
		);
		const none = await confirmWriterClaim(storage, { sessionId: b, file, release: undefined });
		const writerA = journalWrite(leaseA, a, file, { kind: "open-writer", options: { flags: "a" } });
		await journalWrite(leaseB, b, file, { kind: "text", content: "b\n" });
		await journalWrite(leaseA, a, file, { kind: "text", content: "a\n" });
		await journalWrite(none, b, file, { kind: "text", content: "b\n" });
		await writerA.close();
		expect(storage.consents).toEqual([
			{ write: "open-writer", consent: a },
			{ write: "text", consent: b },
			{ write: "text", consent: a },
			{ write: "text", consent: undefined },
		]);
	});
});

/** A file-storage session on disk, its manager's lease, the directory a move takes it to, and a fresh cwd. */
async function sessionOnDisk() {
	const dir = TempDir.createSync("@writer-lease-move-");
	cleanups.push(() => dir.removeSync());
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage());
	cleanups.push(() => manager.close().catch(() => {}));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	if (!file) throw new Error("a persisted manager names its session file");
	const lease = await manager.confirmWriterLease();
	if (!(lease instanceof WriterLease)) throw new Error("a persisted manager is granted a lease");
	const movedDir = dir.join("moved");
	fs.mkdirSync(movedDir);
	const cwd = dir.join("cwd-b");
	fs.mkdirSync(cwd);
	return { manager, file, lease, movedDir, cwd, before: fs.readFileSync(file, "utf8") };
}

/** Fail the rename of `file` as a move across devices does (EXDEV), running `onRename` first. */
function renameAcrossDevices(file: string, onRename: () => void = () => {}): void {
	const rename = fs.promises.rename.bind(fs.promises);
	const spy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
		if (from.toString() !== file) return rename(from, to);
		onRename();
		throw Object.assign(new Error("cross-device move"), { code: "EXDEV" });
	});
	cleanups.push(() => spy.mockRestore());
}

describe("a journal's move across devices", () => {
	it("copies only inside its lease's move to that key: a move elsewhere copies nothing, one there moves the journal", async () => {
		const { sessionId, file, lease } = claimed();
		await journalWrite(lease, sessionId, file, { kind: "text", content: "kept\n" });
		const movedDir = path.join(path.dirname(file), "moved");
		fs.mkdirSync(movedDir);
		const to = path.join(movedDir, path.basename(file));
		await expect(journalWrite(lease, sessionId, file, { kind: "move-across-devices", to })).rejects.toThrow(
			SessionLeaseLostError,
		);
		const settle = beginLeaseMove(lease, to);
		const elsewhere = path.join(movedDir, `${Bun.randomUUIDv7()}.jsonl`);
		await expect(
			journalWrite(lease, sessionId, file, { kind: "move-across-devices", to: elsewhere }),
		).rejects.toThrow(SessionLeaseLostError);
		expect(fs.readdirSync(movedDir)).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe("kept\n");
		await journalWrite(lease, sessionId, file, { kind: "move-across-devices", to });
		settle(true);
		expect(fs.existsSync(file)).toBe(false);
		expect(fs.readFileSync(to, "utf8")).toBe("kept\n");
	});

	it("under a lease revoked as its rename fails writes nothing at the destination and keeps the source", async () => {
		const { manager, file, lease, movedDir, cwd, before } = await sessionOnDisk();
		renameAcrossDevices(file, () => revokeLease(lease, "released"));
		await expect(manager.moveTo(cwd, movedDir)).rejects.toThrow(WriterLeaseRevokedError);
		expect(fs.readdirSync(movedDir)).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
		expect(manager.getSessionFile()).toBe(file);
	});

	it("under a lease revoked while its copy runs publishes nothing at the destination and keeps the source", async () => {
		const { manager, file, lease, movedDir, cwd, before } = await sessionOnDisk();
		renameAcrossDevices(file);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		let revokedInCopy = false;
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
			await copyFile(from, to, mode);
			if (from.toString() !== file) return;
			revokeLease(lease, "released");
			revokedInCopy = true;
		});
		cleanups.push(() => copySpy.mockRestore());
		await expect(manager.moveTo(cwd, movedDir)).rejects.toThrow(WriterLeaseRevokedError);
		expect(revokedInCopy).toBe(true);
		expect(fs.readdirSync(movedDir)).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
		expect(manager.getSessionFile()).toBe(file);
	});
});

/** Plant two transcripts in the tree of the journal `file`: one at its top, one a level down. */
function plantTree(file: string): string[] {
	const dir = file.slice(0, -".jsonl".length);
	const children = [path.join(dir, "child.jsonl"), path.join(dir, "child", "grandchild.jsonl")];
	for (const child of children) {
		fs.mkdirSync(path.dirname(child), { recursive: true });
		fs.writeFileSync(child, `${path.basename(child)}\n`);
	}
	return children;
}

/** The transcripts under `dir`, relative to it, sorted; none when it is missing. */
function transcriptsUnder(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter(name => name.endsWith(".jsonl"))
		.sort();
}

describe("a session's transcript tree", () => {
	it("moves only inside its lease's move between the two trees: a lease revoked first moves nothing", async () => {
		const { sessionId, file, lease } = claimed();
		const children = plantTree(file);
		const to = path.join(path.dirname(file), "moved", path.basename(file));
		const toDir = to.slice(0, -".jsonl".length);
		const move = { kind: "tree-move", fromDir: file.slice(0, -".jsonl".length), toDir, pattern: "*.jsonl" } as const;
		await expect(journalWrite(lease, sessionId, file, move)).rejects.toThrow(SessionLeaseLostError);
		expect(transcriptsUnder(toDir)).toEqual([]);
		const settle = beginLeaseMove(lease, to);
		revokeLease(lease, "released");
		await expect(journalWrite(lease, sessionId, file, move)).rejects.toThrow(WriterLeaseRevokedError);
		settle(false);
		expect(transcriptsUnder(toDir)).toEqual([]);
		for (const child of children) expect(fs.readFileSync(child, "utf8")).toBe(`${path.basename(child)}\n`);
		// A current lease inside its move moves the tree.
		const other = claimed();
		plantTree(other.file);
		const otherTo = path.join(path.dirname(other.file), "moved", path.basename(other.file));
		const otherFromDir = other.file.slice(0, -".jsonl".length);
		const otherToDir = otherTo.slice(0, -".jsonl".length);
		const settleOther = beginLeaseMove(other.lease, otherTo);
		const moved = await journalWrite(other.lease, other.sessionId, other.file, {
			kind: "tree-move",
			fromDir: otherFromDir,
			toDir: otherToDir,
			pattern: "*.jsonl",
		});
		settleOther(false);
		expect(moved).toHaveLength(2);
		expect(transcriptsUnder(otherToDir)).toEqual(["child.jsonl", path.join("child", "grandchild.jsonl")]);
		expect(transcriptsUnder(otherFromDir)).toEqual([]);
	});

	it("copies only into a tree its lease covers: a lease revoked first copies nothing", async () => {
		const source = claimed();
		const sourceChildren = plantTree(source.file);
		const fromDir = source.file.slice(0, -".jsonl".length);
		const copy = (toDir: string) => ({ kind: "tree-copy", fromDir, toDir, pattern: "*.jsonl" }) as const;
		const { sessionId, file, lease } = claimed();
		const toDir = file.slice(0, -".jsonl".length);
		const elsewhere = path.join(path.dirname(file), "elsewhere");
		fs.mkdirSync(path.join(elsewhere, "child"), { recursive: true });
		fs.mkdirSync(path.join(toDir, "child"), { recursive: true });
		await expect(journalWrite(lease, sessionId, file, copy(elsewhere))).rejects.toThrow(SessionLeaseLostError);
		expect(transcriptsUnder(elsewhere)).toEqual([]);
		revokeLease(lease, "released");
		await expect(journalWrite(lease, sessionId, file, copy(toDir))).rejects.toThrow(WriterLeaseRevokedError);
		expect(transcriptsUnder(toDir)).toEqual([]);
		for (const child of sourceChildren) expect(fs.readFileSync(child, "utf8")).toBe(`${path.basename(child)}\n`);
		// A current lease copies into its own tree.
		const other = claimed();
		const otherDir = other.file.slice(0, -".jsonl".length);
		fs.mkdirSync(path.join(otherDir, "child"), { recursive: true });
		const copied = await journalWrite(other.lease, other.sessionId, other.file, copy(otherDir));
		expect(copied).toHaveLength(2);
		expect(transcriptsUnder(otherDir)).toEqual(["child.jsonl", path.join("child", "grandchild.jsonl")]);
	});
});

describe("a journal's copy for inspection", () => {
	for (const kind of ["file", "memory"] as const) {
		it(`copies a ${kind} journal into a private directory it made, and refuses a destination it did not make`, async () => {
			const dir = TempDir.createSync("@inspect-source-");
			cleanups.push(() => dir.removeSync());
			const storage: SessionStorage = kind === "file" ? new FileSessionStorage() : new MemorySessionStorage();
			const from = path.join(dir.path(), "live.jsonl");
			const body = '{"type":"session","id":"live"}\n{"type":"message"}\n';
			const sessionId = Bun.randomUUIDv7();
			const release = storage.claimSession?.(sessionId, from, { writer: true });
			cleanups.push(() => release?.());
			const lease = await confirmWriterClaim(storage, { sessionId, file: from, release });
			await journalWrite(lease, sessionId, from, { kind: "text", content: body });

			// A destination the copy did not make itself is refused, and nothing is written there.
			const foreign = path.join(dir.path(), "foreign", "copy.jsonl");
			fs.mkdirSync(path.dirname(foreign));
			await expect(copyJournalForInspection(storage, from, foreign)).rejects.toThrow(
				/private directory it made itself/,
			);
			expect(await storage.exists(foreign)).toBe(false);
			expect(fs.readdirSync(path.dirname(foreign))).toEqual([]);

			// With no destination the copy makes its own directory and lands there; a later copy may join it.
			const copy = await copyJournalForInspection(storage, from);
			if (!copy) throw new Error("the source journal exists");
			expect(path.dirname(copy.file)).toBe(copy.dir);
			expect(path.basename(copy.file)).toBe("live.jsonl");
			expect(await storage.readText(copy.file)).toBe(body);
			const second = await copyJournalForInspection(storage, from, path.join(copy.dir, "again.jsonl"));
			expect(second && (await storage.readText(second.file))).toBe(body);
			expect(await storage.readText(from)).toBe(body);

			// Removed, its directory is gone and takes no copy any more.
			await copy.remove();
			expect(fs.existsSync(copy.dir)).toBe(false);
			expect(await storage.exists(copy.file)).toBe(false);
			await expect(copyJournalForInspection(storage, from, path.join(copy.dir, "late.jsonl"))).rejects.toThrow(
				/private directory it made itself/,
			);
			expect(await copyJournalForInspection(storage, path.join(dir.path(), "gone.jsonl"))).toBeUndefined();
		});
	}
});
