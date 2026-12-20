/**
 * A session writes against one file it expects at its path, which storage measured and which the session changes
 * only by adopting what a storage call returned. Over real file storage another writer renames a file of the same
 * size over the session file at every boundary of every storage call a write of the session makes: before the call's
 * locked section, between storage's report of the file it left and the session's adoption of it, and after the call
 * returned. With no rename, the session's own writes read nothing back. With one, the next write reads the file back,
 * keeps the other writer's entry, and the file then holds exactly the entries the session holds.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, WRITE_CONFLICT_READ } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ExpectedFile,
	FileSessionStorage,
	type SessionFileIdentity,
	type SessionStorageMoveOptions,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, type FullDisk, installFullDisk } from "../helpers/refusing-session-stores";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** Padding another writer's rewrite takes its extra bytes from, so the file it leaves measures the session's. */
const PAD = "p".repeat(16 * 1024);
/** A record cut off mid-line: the next append republishes the whole file synchronously. */
const TORN_LINE = '{"type":"message"\n';

type Boundary = "before" | "report" | "after";

/** One boundary of a storage call that changes the session file, and the file it is about there. */
interface Pass {
	boundary: Boundary;
	call: string;
	file: string;
}

interface WriterOptions {
	flags?: "a" | "w";
	onError?: (err: Error) => void;
	expected?: () => ExpectedFile | undefined;
	onAppended?: (next: ExpectedFile) => void;
}

/**
 * File storage that records every boundary its file-changing calls pass and runs `inject` at the one numbered
 * `injectAt`; with `crossDevice`, a checked rename fails as one across two filesystems does, so a move copies. With
 * `held`, the next atomic write that landed returns to its caller only once `held.release` resolves. With
 * `lostAcknowledgement`, the next atomic write that landed fails, as a lost acknowledgement does, and the function
 * runs inside that failure's read-back: after the read, before the read-back's closing stat.
 */
class InjectingStorage extends FileSessionStorage {
	readonly passes: Pass[] = [];
	injectAt: number | undefined;
	inject: ((file: string) => void) | undefined;
	crossDevice = false;
	held: { landed: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	lostAcknowledgement: (() => void) | undefined;
	#duringReadBack: (() => void) | undefined;
	#readBackStats = 0;

	#pass(boundary: Boundary, call: string, file: string): void {
		const index = this.passes.push({ boundary, call, file }) - 1;
		if (index === this.injectAt) this.inject?.(file);
	}

	#reported<T extends SessionStorageWriteOptions>(options: T | undefined, call: string, file: string): T | undefined {
		const onPublished = options?.onPublished;
		if (!options || !onPublished) return options;
		return {
			...options,
			onPublished: (next: ExpectedFile) => {
				this.#pass("report", call, file);
				onPublished(next);
			},
		};
	}

	override writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.#pass("before", "writeLinesSync", fpath);
		super.writeLinesSync(fpath, lines, this.#reported(options, "writeLinesSync", fpath));
		this.#pass("after", "writeLinesSync", fpath);
	}

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		this.#pass("before", "writeLinesAtomic", fpath);
		await super.writeLinesAtomic(fpath, lines, this.#reported(options, "writeLinesAtomic", fpath));
		this.#pass("after", "writeLinesAtomic", fpath);
		const during = this.lostAcknowledgement;
		if (during) {
			this.lostAcknowledgement = undefined;
			this.#duringReadBack = during;
			// The read-back stats the file before its read and again after it.
			this.#readBackStats = 2;
			throw new Error("the acknowledgement of the publish was lost");
		}
		const held = this.held;
		if (!held) return;
		this.held = undefined;
		held.landed.resolve();
		await held.release.promise;
	}

	override identifySync(fpath: string): SessionFileIdentity {
		if (this.#readBackStats > 0 && --this.#readBackStats === 0) {
			const during = this.#duringReadBack;
			this.#duringReadBack = undefined;
			during?.();
		}
		return super.identifySync(fpath);
	}

	/** Drop a `lostAcknowledgement` whose read-back ended before its closing stat. */
	settleReadBack(): void {
		this.#duringReadBack = undefined;
		this.#readBackStats = 0;
	}

	override async updateSessionTitle(fpath: string, update: SessionTitleUpdate, options?: SessionStorageWriteOptions) {
		this.#pass("before", "updateSessionTitle", fpath);
		await super.updateSessionTitle(fpath, update, this.#reported(options, "updateSessionTitle", fpath));
		this.#pass("after", "updateSessionTitle", fpath);
	}

	override async rename(from: string, to: string, options?: SessionStorageMoveOptions): Promise<void> {
		if (!options) return super.rename(from, to);
		this.#pass("before", "rename", from);
		if (this.crossDevice) throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
		await super.rename(from, to, {
			...options,
			onMoved: next => {
				this.#pass("report", "rename", to);
				options.onMoved(next);
			},
		});
		this.#pass("after", "rename", to);
	}

	override async moveAcrossDevices(
		from: string,
		to: string,
		options: SessionStorageMoveOptions & { maxCopies: number },
	) {
		this.#pass("before", "moveAcrossDevices", from);
		await super.moveAcrossDevices(from, to, {
			...options,
			onMoved: next => {
				this.#pass("report", "moveAcrossDevices", to);
				options.onMoved(next);
			},
		});
		this.#pass("after", "moveAcrossDevices", to);
	}

	override openWriter(fpath: string, options?: WriterOptions): SessionStorageWriter {
		const onAppended = options?.onAppended;
		const writer = super.openWriter(
			fpath,
			onAppended
				? {
						...options,
						onAppended: next => {
							this.#pass("report", "append", fpath);
							onAppended(next);
						},
					}
				: options,
		);
		const appendSync = writer.appendSync?.bind(writer);
		if (appendSync) {
			writer.appendSync = line => {
				this.#pass("before", "append", fpath);
				appendSync(line);
				this.#pass("after", "append", fpath);
			};
		}
		return writer;
	}
}

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

function conflictReads(): number {
	return SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0;
}

/** The ids of the entries a full read of `file` finds, the header aside. */
function recordedIds(file: string): string[] {
	return parseSessionContent(fs.readFileSync(file, "utf8"))
		.entries.filter(entry => entry.type !== "session")
		.map(entry => entry.id);
}

function renameOver(file: string, content: string): void {
	const staged = `${file}.another-writer`;
	fs.writeFileSync(staged, content);
	fs.renameSync(staged, file);
}

/**
 * Another writer's rewrite of `file`, renamed over it: every entry it holds, then one of the other writer's own, at
 * the size the file had, the padding giving up the bytes. With `flipSlot`, a file with a title slot comes back
 * without one, and one without comes back with one. Returns the other writer's entry id.
 */
function renameAnotherWritersFileOver(file: string, flipSlot: boolean, id: string): void {
	const current = fs.readFileSync(file, "utf8");
	const line = `${JSON.stringify({ type: "message", id, parentId: null, timestamp: TIMESTAMP, message: userTurn("another writer's turn") })}\n`;
	let body = current;
	if (flipSlot) {
		body = parseTitleSlotFromContent(current)
			? current.slice(current.indexOf("\n") + 1)
			: serializeTitleSlot({ title: "another writer's title", source: "user", updatedAt: TIMESTAMP }) + current;
	}
	const surplus = Buffer.byteLength(body) + Buffer.byteLength(line) - Buffer.byteLength(current);
	// The padding the session holds now, which an edit of the session's may have shortened.
	const pad = /"(p{64,})"/.exec(body)?.[1] ?? "";
	const padded = body.replace(
		JSON.stringify(pad),
		JSON.stringify(surplus >= 0 ? pad.slice(surplus) : pad + "p".repeat(-surplus)),
	);
	const content = padded + line;
	if (Buffer.byteLength(content) !== Buffer.byteLength(current)) throw new Error("The rewrite does not keep the size");
	renameOver(file, content);
}

/** A session in `dir` that another manager wrote and closed: a padding entry and one user turn. */
async function writtenSession(dir: TempDir): Promise<string> {
	const creator = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await creator.ensureOnDisk();
	creator.appendCustomEntry("a-pad", { pad: PAD });
	creator.appendMessage(userTurn("first"));
	const file = creator.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	await creator.close();
	return file;
}

function open(file: string, storage: FileSessionStorage): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
}

function movedDirectory(dir: TempDir): string {
	const cwd = dir.join("moved");
	fs.mkdirSync(cwd, { recursive: true });
	return cwd;
}

/**
 * One kind of write of the session's own: `setup` gives the manager before it, `run` makes it, through `storage`, and
 * gives the manager that writes next. `flipSlot` makes the other writer's file differ from the session's in its title
 * slot. A held transcript's send (`held`) is made by a closed manager, which writes nothing after it. `wholePublishes`,
 * where given, is how many whole publishes the write and the next one make with no rename: an acknowledgement that
 * drops the record a later write left costs the next write another.
 */
interface Operation {
	setup(dir: TempDir, storage: InjectingStorage): Promise<SessionManager>;
	run(manager: SessionManager, dir: TempDir, storage: InjectingStorage): Promise<SessionManager>;
	flipSlot?: boolean;
	held?: boolean;
	others?: SessionManager[];
	wholePublishes?: number;
}

/** The session this manager wrote itself, through `storage`. */
async function ownSession(dir: TempDir, storage: InjectingStorage): Promise<SessionManager> {
	const manager = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendCustomEntry("a-pad", { pad: PAD });
	manager.appendMessage(userTurn("first"));
	await manager.flush();
	return manager;
}

const OPERATIONS: Record<string, () => Operation> = {
	"an append": () => ({
		setup: ownSession,
		run: async manager => {
			manager.appendMessage(userTurn("appended"));
			await manager.flush();
			return manager;
		},
	}),
	"a synchronous rewrite": () => ({
		setup: async (dir, storage) => {
			const file = await writtenSession(dir);
			fs.appendFileSync(file, TORN_LINE);
			return open(file, storage);
		},
		run: async manager => {
			manager.appendMessage(userTurn("republishes past the torn record"));
			await manager.flush();
			return manager;
		},
	}),
	"an atomic rewrite": () => ({
		setup: ownSession,
		run: async manager => {
			await manager.rewriteEntries();
			return manager;
		},
	}),
	"the send of a held transcript": () => {
		let disk: FullDisk | undefined;
		return {
			held: true,
			setup: async (dir, storage) => {
				const file = await writtenSession(dir);
				const manager = await open(file, storage);
				disk = installFullDisk(fpath => fpath === file);
				manager.appendMessage(assistant("an answer the store refuses"));
				await manager.close().catch(() => undefined);
				disk.full = false;
				return manager;
			},
			run: async (manager, dir) => {
				// A close that lands sends each transcript the store refused.
				const other = SessionManager.create(dir.path(), dir.join("other"), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				other.appendMessage(assistant("another session's answer lands"));
				await other.close();
				return manager;
			},
		};
	},
	"a move on one filesystem": () => ({
		setup: ownSession,
		run: async (manager, dir) => {
			const cwd = movedDirectory(dir);
			await manager.moveTo(cwd, cwd);
			return manager;
		},
	}),
	"a move across filesystems": () => ({
		setup: ownSession,
		run: async (manager, dir, storage) => {
			storage.crossDevice = true;
			const cwd = movedDirectory(dir);
			await manager.moveTo(cwd, cwd);
			return manager;
		},
	}),
	"a handover to a clone, at the clone's writes": () => {
		const others: SessionManager[] = [];
		return {
			others,
			setup: ownSession,
			run: async manager => {
				const clone = manager.cloneCurrentSession();
				others.push(manager);
				clone.appendMessage(userTurn("the clone's turn"));
				await clone.rewriteEntries();
				return clone;
			},
		};
	},
	"a handover to a clone, at the original's writes": () => {
		const others: SessionManager[] = [];
		return {
			others,
			setup: ownSession,
			run: async manager => {
				others.push(manager.cloneCurrentSession());
				manager.appendMessage(userTurn("the original's turn"));
				await manager.rewriteEntries();
				return manager;
			},
		};
	},
	"a restore after a publish of its own": () => ({
		setup: ownSession,
		run: async manager => {
			const snapshot = manager.captureState();
			manager.appendMessage(userTurn("published, then rolled back"));
			await manager.rewriteEntries();
			manager.restoreState(snapshot);
			return manager;
		},
	}),
	"an atomic rewrite whose acknowledgement returns after a restore and a later rewrite of its own": () => ({
		wholePublishes: 2,
		setup: ownSession,
		run: async (manager, _dir, storage) => {
			const snapshot = manager.captureState();
			const held = { landed: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			storage.held = held;
			manager.appendMessage(userTurn("published by the rewrite whose acknowledgement waits"));
			const first = manager.rewriteEntries();
			await held.landed.promise;
			manager.restoreState(snapshot);
			await manager.rewriteEntries();
			held.release.resolve();
			await first;
			return manager;
		},
	}),
	"an atomic rewrite whose acknowledgement returns after a synchronous rewrite of its own at the size it left": () => {
		const turn = userTurn("published synchronously while the acknowledgement waits");
		let turnBytes = 0;
		return {
			setup: async (dir, storage) => {
				const manager = await ownSession(dir, storage);
				// The bytes such a turn takes in the file, measured on one recorded before.
				const file = manager.getSessionFile()!;
				const before = fs.statSync(file).size;
				manager.appendMessage(turn);
				await manager.flush();
				turnBytes = fs.statSync(file).size - before;
				return manager;
			},
			run: async (manager, _dir, storage) => {
				const held = { landed: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
				storage.held = held;
				const first = manager.rewriteEntries();
				await held.landed.promise;
				// An in-place edit gives up the bytes the next turn takes, so the synchronous rewrite that publishes both
				// leaves the file at the size the rewrite whose acknowledgement waits left it.
				const pad = manager.getEntries().find(entry => entry.type === "custom" && entry.customType === "a-pad")!;
				manager.updateEntryBody(pad.id, entry => {
					if (entry.type === "custom") entry.data = { pad: PAD.slice(turnBytes) };
				});
				manager.appendMessage(turn);
				manager.flushSync();
				held.release.resolve();
				await first;
				return manager;
			},
		};
	},
	"an atomic rewrite whose acknowledgement fails, with a synchronous rewrite of its own during the read-back": () => ({
		setup: ownSession,
		run: async (manager, _dir, storage) => {
			let ran = false;
			storage.lostAcknowledgement = () => {
				ran = true;
				// An entry recorded while the rewrite holds its fence is published by a synchronous rewrite.
				manager.appendMessage(userTurn("published synchronously during the read-back"));
			};
			await manager.rewriteEntries().catch((error: unknown) => {
				// Another writer's file renamed over the path after the publish holds nothing the read-back proves, so
				// the publish's failure stands, and the read-back ends before its closing stat.
				if (ran) throw error;
			});
			storage.settleReadBack();
			if (!ran && storage.injectAt === undefined) throw new Error("The read-back never reached its closing stat");
			return manager;
		},
	}),
	"a title change into the file's slot": () => ({
		flipSlot: true,
		setup: ownSession,
		run: async manager => {
			await manager.setSessionName("renamed by the session", "user");
			return manager;
		},
	}),
	"a title change in a file without a slot": () => ({
		flipSlot: true,
		setup: async (dir, storage) => {
			const file = await writtenSession(dir);
			const content = fs.readFileSync(file, "utf8");
			fs.writeFileSync(file, content.slice(content.indexOf("\n") + 1));
			return open(file, storage);
		},
		run: async manager => {
			await manager.setSessionName("renamed by the session", "user");
			return manager;
		},
	}),
};

interface Outcome {
	reads: number;
	foreignKept: boolean;
	fullReadIsTheSessions: boolean;
	notices: string[];
	/** Whole publishes the write and the next one made. */
	wholePublishes: number;
}

/** Run `name` with the other writer's rename at the boundary numbered `injectAt` of its storage calls, or none. */
async function drive(name: string, injectAt: number | undefined): Promise<{ outcome: Outcome; passes: Pass[] }> {
	using dir = TempDir.createSync("@omp-expected-file-");
	const operation = OPERATIONS[name]!();
	const storage = new InjectingStorage();
	const manager = await operation.setup(dir, storage);
	const notices: string[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice.reason));
	const start = storage.passes.length;
	const foreign = `another-writers-entry-${injectAt ?? "none"}`;
	storage.injectAt = injectAt === undefined ? undefined : start + injectAt;
	storage.inject = file => renameAnotherWritersFileOver(file, operation.flipSlot === true, foreign);
	const reads = conflictReads();
	const next = await operation.run(manager, dir, storage);
	const passes = storage.passes.slice(start);
	storage.crossDevice = false;
	/** Whether a full read of the session file gives exactly the entries the session holds, each once. */
	const fullReadIsTheSessions = (): boolean => {
		const stored = recordedIds(next.getSessionFile()!);
		const held = new Set(next.getEntries().map(entry => entry.id));
		return stored.length === held.size && stored.every(id => held.has(id)) && new Set(stored).size === stored.length;
	};
	let afterAppend = true;
	if (!operation.held) {
		next.appendMessage(userTurn("the next write"));
		await next.flush();
		afterAppend = fullReadIsTheSessions();
	}
	const wholePublishes = storage.passes
		.slice(start)
		.filter(
			pass => pass.boundary === "before" && (pass.call === "writeLinesSync" || pass.call === "writeLinesAtomic"),
		).length;
	if (!operation.held) {
		await next.rewriteEntries();
		await next.flush();
	}
	const stored = recordedIds(next.getSessionFile()!);
	const outcome: Outcome = {
		reads: conflictReads() - reads,
		foreignKept: stored.includes(foreign),
		fullReadIsTheSessions: operation.held === true || (afterAppend && fullReadIsTheSessions()),
		notices,
		wholePublishes,
	};
	await next.close().catch(() => undefined);
	if (next !== manager) await manager.close().catch(() => undefined);
	for (const other of operation.others ?? []) await other.close().catch(() => undefined);
	vi.restoreAllMocks();
	return { outcome, passes };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a session writes against the file storage last measured for it", () => {
	for (const name of Object.keys(OPERATIONS)) {
		it(`reads nothing back after ${name}, and reads back another writer's equal-size file renamed over it at each boundary of its storage calls`, async () => {
			const clean = await drive(name, undefined);
			const failures: string[] = [];
			const operation = OPERATIONS[name]!();
			const publishes = operation.wholePublishes;
			if (
				clean.outcome.reads !== 0 ||
				!clean.outcome.fullReadIsTheSessions ||
				clean.outcome.notices.length > 0 ||
				(publishes !== undefined && clean.outcome.wholePublishes !== publishes)
			) {
				failures.push(`no rename: ${JSON.stringify(clean.outcome)}`);
			}
			for (let at = 0; at < clean.passes.length; at++) {
				const { outcome } = await drive(name, at);
				const where = `${clean.passes[at]!.boundary} ${clean.passes[at]!.call} #${at}`;
				// A held transcript's send leaves another writer's file as it found it, and its closed manager writes
				// nothing more: it reads nothing back either way.
				const expected = clean.passes.length > 0 && !OPERATIONS[name]!().held;
				const kept = outcome.foreignKept && outcome.fullReadIsTheSessions;
				if (!kept || (expected && outcome.reads < 1)) failures.push(`${where}: ${JSON.stringify(outcome)}`);
			}
			// Every storage call that changed the file reported the file it left, which the session adopts.
			const unreported: string[] = [];
			let open: { call: string; reported: boolean } | undefined;
			for (const pass of clean.passes) {
				if (pass.boundary === "before") open = { call: pass.call, reported: false };
				else if (pass.boundary === "report" && open?.call === pass.call) open.reported = true;
				else if (pass.boundary === "after" && !(open?.call === pass.call && open.reported))
					unreported.push(pass.call);
			}
			expect({ boundaries: clean.passes.length > 0, unreported, failures }).toEqual({
				boundaries: true,
				unreported: [],
				failures: [],
			});
		});
	}
});
