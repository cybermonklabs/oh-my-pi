/**
 * A SQL session store compares the revision of the row a manager last read or wrote before every later write of that
 * manager, not only before its first own write, and proves a refused write's row its own only by the bytes and the
 * title its pin holds: MW2a (the drop after an own write), MW2b (the rewrite `moveTo` makes after its rename), MW2c
 * (the drop after a move whose rename back was refused), MW2d (a rewrite after an own write and another store's title,
 * of the same stored bytes), MW3 and MW3r (a switch, to another file or to the same one, rolled back with
 * `restoreState`), MW3t (a reload of the same file, after another store's title, rolled back; MW3g the same, then a
 * read back of a row another store grew, which takes that store's title, and a whole write), MW4 (the send of a
 * transcript a refused close holds: it publishes only over the row the session's own writes left, else saves the
 * transcript to a sibling; MW4d and MW4n a clone's whose host holds no pin, whose pin knows no bytes or which holds
 * none; MW4t, MW4r and MW4u after another store's title; MW4p and MW4q after a close that read the row; MW4k a clone's
 * after another store's title; MW4x after another store removed the title; MW4s when the send's first write fails,
 * whose control is MWctl4; MW4h a copy's that finds another journal, when the sibling's first write fails or its claim
 * is refused), MW4y (the append of a copy with no pin, after another store's journal of the same length), MW5 (the
 * creation cleanup of `createWithSessionId` after a republish of the same bytes), MW6r (a create-only write queued
 * behind a delete that fails, by an owner that holds a pin from a read; it fails on SQL member 1, and passes before
 * it, with no pins; MW6 the same after an own write, a guard), MW7 and MW7t (the first append of a copy, after another
 * store's journal or the same session's rewrite and title), MW8 (a rewrite after another store wrote the same bytes
 * of a journal whose title is in its header only, which lands), MW9 (a rewrite after a read back and another store's
 * same bytes again, which lands) and MW9g (a rewrite after the session's own title and another store's same bytes and
 * title again, which lands), on SQLite, PostgreSQL and MySQL
 * (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`); MWT (MySQL only) the title update that runs again after its
 * first attempt committed. In each row another store changes the row without changing its length (or, in MW4b,
 * MW5, MW8, MW9 and MW9g, writes the same bytes again; in MW2d, MW3t and the MW4 title rows, sets only its title; in
 * MW3g, sets its title and then grows the row), and the row asserts the stored rows directly (`LeaseDb.row`). Each
 * row has a control with no other writer (MW4n's is MWctl4d; in MWctl3g the other store only grows the row).
 * The guards MWG2 (another store's append after an own write is kept, in the journal) and MWG6 (a create-only write
 * stays create-only after an own write) pass on the base too. Each stimulus uses only calls the base store has, so the
 * file runs on the base (where the rows fail) and on this change. No sleep or timer: each race is ordered by a wrapper
 * of the storage call it races, and awaits.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	joinSessionLines,
	type SessionStorage,
	SessionWriteConflictError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-sqlrev-every-write-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

/** A drop's outcome: `deleted`, `refused` (the store refused its base), or the error. */
function dropOutcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "deleted",
		(error: unknown) =>
			error instanceof SessionWriteConflictError ||
			(error instanceof Error && /^Cannot delete session .*Nothing was deleted\.$/.test(error.message))
				? "refused"
				: error instanceof Error
					? `${error.name}: ${error.message}`
					: String(error),
	);
}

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

const SEED_TURN = "the seed turn";
/** The peer's turn: the seed turn changed, of the same byte length. */
const PEER_TURN = "the peer turn";
/** The title another store sets on the row in MW2d. */
const PEER_TITLE = "a title another store set";

/** A session of one turn at `<sessions>/project/active.jsonl`, written through `writer`. */
async function seed(db: LeaseDb, writer: SqlSessionStorage, cwd: string) {
	const sessionDir = db.dir.join("sessions", "project");
	const file = path.join(sessionDir, "active.jsonl");
	await writer.writeText(file, transcript(Bun.randomUUIDv7(), SEED_TURN, cwd));
	await writer.drain();
	return { sessionDir, file };
}

/**
 * Another store's whole write of `file`: its stored bytes with the seed turn changed to the peer's, of the same byte
 * length. Its tag changes; its length does not. Returns the bytes it wrote, read back.
 */
async function peerRewrite(db: LeaseDb, writer: SqlSessionStorage, file: string): Promise<string> {
	const current = (await db.row(file))!;
	expect(current.content).toContain(SEED_TURN);
	const changed = current.content.replace(SEED_TURN, PEER_TURN);
	expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(current.content));
	await writer.refresh({ paths: [file] });
	await writer.writeText(file, changed);
	await writer.drain();
	expect((await db.row(file))?.content).toBe(changed);
	return changed;
}

/** What a row holds: `absent`, the peer's bytes (`peer`), or other bytes. */
function held(row: { content: string } | undefined, peer: string | undefined): string {
	if (row === undefined) return "absent";
	return peer !== undefined && row.content === peer ? "the peer's" : "other";
}

/**
 * Where a held send put `heldTurn`: the row at `file` (`the held send's` when it holds the turn, `the peer's` when it
 * holds exactly `peer`'s bytes, else `other`) and the sibling the child moved to (`none` while it still saves to
 * `file`), with the title each row holds.
 */
async function heldPlaces(
	db: LeaseDb,
	child: SessionManager,
	file: string,
	heldTurn: string,
	peer?: string,
): Promise<{ row: string; title: string | null; sibling: string; siblingTitle: string | null }> {
	const stored = await db.row(file);
	const at = child.getSessionFile();
	const moved = at !== undefined && at !== file ? await db.row(at) : undefined;
	return {
		row:
			stored === undefined
				? "absent"
				: stored.content.includes(heldTurn)
					? "the held send's"
					: peer !== undefined && stored.content === peer
						? "the peer's"
						: "other",
		title: stored?.title ?? null,
		sibling:
			at === file
				? "none"
				: moved === undefined
					? "absent"
					: moved.content.includes(heldTurn)
						? "the held turn"
						: "other",
		siblingTitle: moved?.title ?? null,
	};
}

/** The title the row holds before MW4k's clone: the host's. */
const HOST_TITLE = "the host's title";

/** Another store sets only `file`'s title, to {@link PEER_TITLE}; its stored bytes stay. Returns them, read back. */
async function peerTitle(
	db: LeaseDb,
	writer: SqlSessionStorage,
	file: string,
	updatedAt = "2026-12-31T00:00:09.000Z",
): Promise<string> {
	const before = (await db.row(file))!;
	await writer.refresh({ paths: [file] });
	await writer.updateSessionTitle(file, { title: PEER_TITLE, source: "user", updatedAt });
	await writer.drain();
	const titled = await db.row(file);
	if (titled?.title !== PEER_TITLE || titled.content !== before.content) {
		throw new Error(`UNKNOWN: the peer's title did not land alone (title ${titled?.title})`);
	}
	return titled.content;
}

/** Another session's write through `store`, which lands and sends the transcripts the store's refused closes hold. */
async function parentWrite(db: LeaseDb, cwd: string, store: SqlSessionStorage): Promise<string> {
	const parent = SessionManager.create(cwd, db.dir.join("sessions", "parent"), store, { suppressBreadcrumb: true });
	parent.appendMessage(reply("the parent's write lands"));
	const parentClose = await outcome(parent.close());
	await store.drain().catch(() => undefined);
	return parentClose;
}

/**
 * The faults a store's client injects ({@link faultyClient}): `down` refuses every call, as a pooler that is down
 * refuses it; `writesDown` refuses each write at its first statement ({@link WRITE_STATEMENT}: SQLite's
 * `BEGIN IMMEDIATE`, the locking read `FOR UPDATE` a PostgreSQL or MySQL write opens with, a statement that writes) and
 * serves the reads, so a close's write is refused before it compares anything and its read of the row returns it;
 * `conflictAfterCommitOf` (MySQL) answers the `COMMIT` of the next transaction that writes that path, once it ran, as a
 * deadlock victim: in `transaction()`, or on a reserved connection, where a journal write runs in
 * `START TRANSACTION ... COMMIT`. After that injection, `receiptReads` counts the reads of a receipt (a settle's) and
 * `titleUpdates` the title updates sent. `rowReads` counts the reads served while `writesDown` holds that name
 * `watchPath`. `beforeStatement` runs before each statement and may hold or refuse it.
 */
interface Faults {
	down: boolean;
	writesDown?: boolean;
	conflictAfterCommitOf?: string;
	refused: number;
	injected: number;
	receiptReads: number;
	titleUpdates: number;
	watchPath?: string;
	rowReads: number;
	beforeStatement?: (query: string, values: unknown[] | undefined) => Promise<void>;
}

/** A statement that writes: one that starts with INSERT, UPDATE or DELETE, after a `;`, or in a CTE `(INSERT …`. */
const WRITES = /(?:^|;)\s*(?:INSERT|UPDATE|DELETE)\b|\(\s*(?:INSERT|UPDATE|DELETE)\b/i;
/** A statement of a write: SQLite's `BEGIN IMMEDIATE`, a locking read `FOR UPDATE`, or a statement that {@link WRITES}. */
const WRITE_STATEMENT = new RegExp(`^\\s*BEGIN IMMEDIATE\\b|\\bFOR UPDATE\\b|${WRITES.source}`, "i");
/** A settle's read of a receipt's state and result. */
const RECEIPT_READ = /^\s*SELECT state, result FROM \S+_reqs\b/;
/** The store's title update (`DialectQueries.updateTitle`). */
const TITLE_UPDATE = /^\s*UPDATE \S+ SET title = /;

function faultyClient(client: SqlSessionStorageClient, faults: Faults): SqlSessionStorageClient {
	const refuse = (query?: string): void => {
		if (!faults.down && !(faults.writesDown && query !== undefined && WRITE_STATEMENT.test(query))) return;
		faults.refused++;
		throw Object.assign(new Error("Failed to connect"), {
			name: "PostgresError",
			code: "ERR_POSTGRES_CONNECTION_REFUSED",
		});
	};
	const guarded = (executor: SqlSessionStorageTransaction, wrote?: string[]): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			refuse(query);
			await faults.beforeStatement?.(query, Array.isArray(values) ? values : undefined);
			const result = await executor.unsafe(query, values);
			if (faults.injected > 0 && RECEIPT_READ.test(query)) faults.receiptReads++;
			if (faults.injected > 0 && TITLE_UPDATE.test(query)) faults.titleUpdates++;
			if (
				faults.writesDown &&
				faults.watchPath !== undefined &&
				/^\s*SELECT\b/i.test(query) &&
				Array.isArray(values) &&
				values.includes(faults.watchPath)
			) {
				faults.rowReads++;
			}
			if (wrote && WRITES.test(query) && Array.isArray(values)) {
				for (const value of values) if (typeof value === "string") wrote.push(value);
			}
			return result;
		},
	});
	// A transaction that wrote `conflictAfterCommitOf` and committed: its answer is a deadlock victim's.
	const afterCommit = (wrote: readonly string[]): void => {
		const target = faults.conflictAfterCommitOf;
		if (target === undefined || !wrote.includes(target)) return;
		faults.conflictAfterCommitOf = undefined;
		faults.injected++;
		throw Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), {
			name: "MySQLError",
			errno: 1213,
			code: "ER_LOCK_DEADLOCK",
			sqlState: "40001",
		});
	};
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: guarded(client).unsafe,
		async transaction(callback) {
			refuse();
			const wrote: string[] = [];
			await client.transaction(transaction => callback(guarded(transaction, wrote)));
			afterCommit(wrote);
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve
			? {
					async reserve() {
						refuse();
						const connection = await reserve();
						let wrote: string[] | undefined;
						return {
							async unsafe(query, values) {
								if (/^\s*START TRANSACTION\b/i.test(query)) wrote = [];
								const result = await guarded(connection, wrote).unsafe(query, values);
								const ended = /^\s*(?:COMMIT|ROLLBACK)\b/i.test(query) ? wrote : undefined;
								if (ended) wrote = undefined;
								if (ended && /^\s*COMMIT\b/i.test(query)) afterCommit(ended);
								return result;
							},
							release: () => connection.release(),
							close: () => connection.close(),
						};
					},
				}
			: {}),
	};
}

function newFaults(): Faults {
	return { down: false, refused: 0, injected: 0, receiptReads: 0, titleUpdates: 0, rowReads: 0 };
}

/** Run `after(dst)` once, right after the first rename onto `dst` through `store` returns (it committed). */
function afterRenameOnto(store: SqlSessionStorage, dst: string, after: () => Promise<void>): { renamed: boolean } {
	const seen = { renamed: false };
	for (const method of ["rename", "renameNoReplace"] as const) {
		const real: (src: string, dst: string, options?: { pinOwner?: object }) => Promise<unknown> =
			store[method].bind(store);
		Object.defineProperty(store, method, {
			configurable: true,
			value: async (from: string, to: string, options?: { pinOwner?: object }) => {
				await real(from, to, options);
				if (!seen.renamed && to === dst) {
					seen.renamed = true;
					await after();
				}
			},
		});
	}
	return seen;
}

/**
 * Run `before(file)` once, right before the first whole write of `file` through `store` while `armed()` holds, and
 * record the tag that write is compared against (`expectedTag` of its options; none on the base store).
 */
function beforeWholeWrite(
	store: SqlSessionStorage,
	file: string,
	armed: () => boolean,
	before: () => Promise<void>,
): { fired: boolean; expectedTag?: string } {
	const seen: { fired: boolean; expectedTag?: string } = { fired: false };
	const fire = async (target: string, options: { expectedTag?: string } | undefined): Promise<void> => {
		if (seen.fired || target !== file || !armed()) return;
		seen.fired = true;
		seen.expectedTag = options?.expectedTag;
		await before();
	};
	const realText = store.writeTextAtomic.bind(store);
	Object.defineProperty(store, "writeTextAtomic", {
		configurable: true,
		value: async (...args: Parameters<typeof realText>) => {
			await fire(args[0], args[2]);
			return realText(...args);
		},
	});
	const realLines = store.writeLinesAtomic.bind(store);
	Object.defineProperty(store, "writeLinesAtomic", {
		configurable: true,
		value: async (...args: Parameters<typeof realLines>) => {
			await fire(args[0], args[2]);
			return realLines(...args);
		},
	});
	return seen;
}

/**
 * Run `then` once, right after the creation's write of session `id` returns: the first whole write of a path named
 * for `id` other than `other`. Returns the created path and its bytes.
 */
function onCreation(
	store: SqlSessionStorage,
	id: string,
	other: string,
	then: (file: string, text: string) => Promise<void>,
): { created?: string; text?: string } {
	const seen: { created?: string; text?: string } = {};
	const after = async (file: string, text: string): Promise<void> => {
		if (seen.created !== undefined || file === other || !file.endsWith(`_${id}.jsonl`)) return;
		seen.created = file;
		seen.text = text;
		await then(file, text);
	};
	const realText = store.writeTextAtomic.bind(store);
	Object.defineProperty(store, "writeTextAtomic", {
		configurable: true,
		value: async (...args: Parameters<typeof realText>) => {
			const written = await realText(...args);
			await after(args[0], args[1]);
			return written;
		},
	});
	const realLines = store.writeLinesAtomic.bind(store);
	Object.defineProperty(store, "writeLinesAtomic", {
		configurable: true,
		value: async (...args: Parameters<typeof realLines>) => {
			const [file, lines, options] = args;
			const all = Array.from(lines);
			await realLines(file, all, options);
			await after(file, joinSessionLines(all));
		},
	});
	return seen;
}

const CASES = [
	{ control: false, row: "MW" },
	{ control: true, row: "MWctl" },
] as const;

for (const { adapter, url } of LEASE_BACKENDS) {
	// MW2a: claims off. The manager's own turn lands; another store then rewrites the journal at the same length. The
	// drop deletes only the revision the manager's own write left.
	describe.skipIf(!url)(`MW2a the drop after an own write (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}2a ${adapter}: ${control ? "no other write, the drop deletes" : "a peer's equal-length rewrite after the own write stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const { file } = await seed(db, writer, db.dir.path());
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					manager.appendMessage(userTurn("mine: the manager's own turn"));
					const flush = await outcome(manager.flush());
					expect((await db.row(file))?.content).toContain("mine: the manager's own turn");
					const peer = control ? undefined : await peerRewrite(db, writer, file);
					const drop = await dropOutcome(manager.dropSession(file));
					const afterDrop = held(await db.row(file), peer);
					const close = await outcome(manager.close());
					const result = { flush, drop, afterDrop, afterClose: held(await db.row(file), peer), close };
					console.log("MW2a", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? { flush: "ok", drop: "deleted", afterDrop: "absent", afterClose: "absent", close: "ok" }
							: { flush: "ok", drop: "refused", afterDrop: "the peer's", afterClose: "the peer's", close: "ok" },
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW2b: claims off. `moveTo` renames the journal (a checked rename), then rewrites it at the destination with the
	// new cwd. Another store rewrites the destination at the same length right after the rename commits: the rewrite is
	// refused, the destination keeps the peer's bytes, and the session goes on in a sibling.
	describe.skipIf(!url)(`MW2b the rewrite of moveTo after its rename (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}2b ${adapter}: ${control ? "no other write, the move rewrites the destination" : "a peer's equal-length rewrite after the rename stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { sessionDir, file } = await seed(db, writer, cwd);
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
				try {
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					const movedCwd = db.dir.join("moved");
					fs.mkdirSync(movedCwd, { recursive: true });
					const movedDir = db.dir.join("sessions", "moved");
					const dst = path.join(movedDir, "active.jsonl");
					let peer: string | undefined;
					const seen = afterRenameOnto(store, dst, async () => {
						if (!control) peer = await peerRewrite(db, writer, dst);
					});
					const move = await outcome(manager.moveTo(movedCwd, movedDir));
					const at = manager.getSessionFile();
					const close = await outcome(manager.close());
					if (!seen.renamed) throw new Error("UNKNOWN: the move made no rename onto the destination");
					const dstRow = await db.row(dst);
					const sibling = at !== undefined && at !== dst ? await db.row(at) : undefined;
					const result = {
						move,
						close,
						dst:
							dstRow === undefined
								? "absent"
								: dstRow.content === peer
									? "the peer's"
									: dstRow.content.includes(JSON.stringify(path.resolve(movedCwd)))
										? "the move's rewrite"
										: "other",
						at: at === dst ? "the destination" : at === undefined ? "none" : "a sibling",
						siblingHoldsSession: sibling?.content.includes(SEED_TURN) ?? false,
						notices: notices.map(notice => String(notice.reason)),
					};
					console.log("MW2b", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? {
									move: "ok",
									close: "ok",
									dst: "the move's rewrite",
									at: "the destination",
									siblingHoldsSession: false,
									notices: [],
								}
							: {
									move: "ok",
									close: "ok",
									dst: "the peer's",
									at: "a sibling",
									siblingHoldsSession: true,
									notices: ["replaced"],
								},
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW2c: claims off. `moveTo` renames the journal A to B, then its artifacts' move fails (a transcript already holds
	// the destination's artifacts key), so the move renames B back to A. In the row another store writes A, at the
	// length the journal had, right after the first rename, so the rename back is refused: the manager names A, which
	// the other store holds now. Its drop of A is refused, A keeps the other store's bytes, and the manager holds no pin
	// of B once it closed. In the control the rename back lands, and the drop deletes A.
	describe.skipIf(!url)(`MW2c the drop after a move whose rollback is refused (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}2c ${adapter}: ${control ? "the move rolls back, the drop deletes" : "a peer's write of the source after the rename stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { sessionDir, file } = await seed(db, writer, cwd);
				const movedCwd = db.dir.join("moved");
				fs.mkdirSync(movedCwd, { recursive: true });
				const movedDir = db.dir.join("sessions", "moved");
				const dst = path.join(movedDir, path.basename(file));
				// Both artifacts keys hold a transcript, so the artifacts' move after the journal's rename fails.
				for (const artifact of [file, dst].map(at => path.join(at.slice(0, -".jsonl".length), "collision.jsonl"))) {
					await writer.writeText(artifact, transcript(Bun.randomUUIDv7(), "an artifact", cwd));
				}
				await writer.drain();
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
				try {
					let peer: string | undefined;
					const seen = afterRenameOnto(store, dst, async () => {
						if (control) return;
						const moved = (await db.row(dst))!;
						peer = moved.content.replace(SEED_TURN, PEER_TURN);
						expect(Buffer.byteLength(peer)).toBe(moved.byteLen);
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, peer);
						await writer.drain();
						expect((await db.row(file))?.content).toBe(peer);
					});
					const move = await outcome(manager.moveTo(movedCwd, movedDir));
					if (!seen.renamed || move === "ok" || manager.getSessionFile() !== file) {
						throw new Error(
							`UNKNOWN: the move did not rename and then fail back to the source (renamed ${seen.renamed}, move ${move})`,
						);
					}
					const drop = await dropOutcome(manager.dropSession(file));
					const afterDrop = held(await db.row(file), peer);
					const close = await outcome(manager.close());
					const result = {
						rollback: move.includes("Failed to move session file and rollback") ? "refused" : "landed",
						drop,
						afterDrop,
						close,
						destinationPin: store.holdsPin?.(dst, manager) ?? "no pins",
					};
					console.log("MW2c", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? { rollback: "landed", drop: "deleted", afterDrop: "absent", close: "ok", destinationPin: false }
							: {
									rollback: "refused",
									drop: "refused",
									afterDrop: "the peer's",
									close: "ok",
									destinationPin: false,
								},
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW3: claims off. A switch from A to B is rolled back (`captureState`, `setSessionFile`, `restoreState`), as the
	// agent's failed-switch handler does. Another store then rewrites A at the same length. The manager's drop of A
	// compares the revision of A's read that the snapshot carried.
	describe.skipIf(!url)(`MW3 a switch rolled back (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}3 ${adapter}: ${control ? "no other write, the drop deletes" : "a peer's equal-length rewrite after the rollback stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const { sessionDir, file } = await seed(db, writer, db.dir.path());
				const other = path.join(sessionDir, "other.jsonl");
				await writer.writeText(other, transcript(Bun.randomUUIDv7(), "another session", db.dir.path()));
				await writer.drain();
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					const snapshot = manager.captureState();
					await manager.setSessionFile(other);
					const switched = manager.getSessionFile() === other;
					manager.restoreState(snapshot);
					const restored = manager.getSessionFile() === file;
					if (!switched || !restored) {
						throw new Error(
							`UNKNOWN: the switch did not happen and roll back (switched ${switched}, restored ${restored})`,
						);
					}
					const peer = control ? undefined : await peerRewrite(db, writer, file);
					const drop = await dropOutcome(manager.dropSession(file));
					const afterDrop = held(await db.row(file), peer);
					const close = await outcome(manager.close());
					const result = { drop, afterDrop, afterClose: held(await db.row(file), peer), close };
					console.log("MW3", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? { drop: "deleted", afterDrop: "absent", afterClose: "absent", close: "ok" }
							: { drop: "refused", afterDrop: "the peer's", afterClose: "the peer's", close: "ok" },
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW3r: claims off. A switch to the same file A reloads it and is rolled back (`captureState`, `setSessionFile(A)`,
	// `restoreState`). Another store rewrites A at the same length before the reload, so the reload reads the peer's
	// bytes and the restore puts back the entries read before them. The manager's drop of A compares the revision the
	// snapshot carried, not the one the reload read.
	describe.skipIf(!url)(`MW3r a reload of the same file rolled back (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}3r ${adapter}: ${control ? "no other write, the drop deletes" : "a peer's equal-length rewrite before the reload stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const { file } = await seed(db, writer, db.dir.path());
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					const snapshot = manager.captureState();
					const peer = control ? undefined : await peerRewrite(db, writer, file);
					await manager.setSessionFile(file);
					const reloaded = JSON.stringify(manager.getEntries()).includes(control ? SEED_TURN : PEER_TURN);
					manager.restoreState(snapshot);
					const restored =
						manager.getSessionFile() === file && JSON.stringify(manager.getEntries()).includes(SEED_TURN);
					if (!reloaded || !restored) {
						throw new Error(
							`UNKNOWN: the reload did not happen and roll back (reloaded ${reloaded}, restored ${restored})`,
						);
					}
					const drop = await dropOutcome(manager.dropSession(file));
					const afterDrop = held(await db.row(file), peer);
					const close = await outcome(manager.close());
					const result = { drop, afterDrop, afterClose: held(await db.row(file), peer), close };
					console.log("MW3r", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? { drop: "deleted", afterDrop: "absent", afterClose: "absent", close: "ok" }
							: { drop: "refused", afterDrop: "the peer's", afterClose: "the peer's", close: "ok" },
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW4: claims off. The child's own turn lands; then the store refuses every call, so the child's close is refused
	// and it holds its transcript, which the close could not read. Once the store answers again, another session's
	// write through the same store sends the held transcript: it reads the row, and publishes over it only when the row
	// is the one the child's own writes left (its pin), else saves the transcript to a sibling. Arm a: another store
	// rewrites the row at the same length between that read and the publish (a wrapper of the publish's call); the
	// publish is refused, and the held transcript goes to a sibling. Arm b: another store writes the same bytes again
	// before the read (the tag moves, the bytes and title stay); the read finds the bytes the child left, and the
	// publish, compared against that read's tag, lands. Arm c: another store rewrites the row at the same length before
	// the read, under the child's header; the read finds bytes the child did not leave, and the held transcript goes to
	// a sibling with no publish over the row. Arm e: another store deletes the session before the read; the read finds
	// no row where the child's writes left one, and the held transcript goes to a sibling: the path stays free.
	describe.skipIf(!url)(`MW4 the held send (${adapter})`, () => {
		for (const arm of ["a", "b", "c", "e", "control"] as const) {
			const row = arm === "control" ? "MWctl4" : `MW4${arm}`;
			const what = {
				a: "a peer's equal-length rewrite between the send's read and its publish stays",
				b: "a peer's republish of the same bytes before the send's read: the send lands on the read's tag",
				c: "a peer's equal-length rewrite before the send's read stays",
				e: "a peer's delete before the send's read: the path stays free, and the held turn goes to a sibling",
				control: "no other write, the send lands",
			}[arm];
			it(`${row} ${adapter}: ${what}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const heldTurn = "mine: a turn the refused close holds";
				let peer: string | undefined;
				let armed = false;
				const seen = beforeWholeWrite(
					store,
					file,
					() => armed,
					async () => {
						if (arm === "a") peer = await peerRewrite(db, writer, file);
					},
				);
				child.appendMessage(userTurn("mine: the child's own turn"));
				const flush = await outcome(child.flush());
				faults.down = true;
				child.appendMessage(userTurn(heldTurn));
				await store.drain().catch(() => undefined);
				child.seal({});
				const close = await outcome(child.close());
				if (!child.holdsTranscript() || close === "ok") {
					throw new Error(
						`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
					);
				}
				faults.down = false;
				// Arm b: whether the republish moved the tag at the same size, and the tag it left, which the send's read
				// (after it) returns.
				let republished: { tagMoved: boolean | string; tag: string | undefined } | undefined;
				if (arm === "b") {
					const current = (await db.row(file))!;
					// The base store compares no revision; a store that does must show the tag moved at the same size.
					const before = await writer.readStoredRevision?.(file);
					await writer.refresh({ paths: [file] });
					await writer.writeText(file, current.content);
					await writer.drain();
					const after = await writer.readStoredRevision?.(file);
					peer = current.content;
					expect((await db.row(file))?.content).toBe(peer);
					republished = {
						tagMoved: !writer.comparesTags
							? "no revision read"
							: before !== undefined &&
								after !== undefined &&
								before !== "absent" &&
								after !== "absent" &&
								before.size === after.size &&
								before.tag !== after.tag,
						tag: after === undefined || after === "absent" ? undefined : after.tag,
					};
				}
				if (arm === "c") peer = await peerRewrite(db, writer, file);
				if (arm === "e") {
					await writer.refresh({ paths: [file] });
					await writer.deleteSessionWithArtifacts(file);
					await writer.drain();
					if ((await db.row(file)) !== undefined) throw new Error("UNKNOWN: the peer's delete did not land");
				}
				armed = true;
				const parent = SessionManager.create(cwd, db.dir.join("sessions", "parent"), store, {
					suppressBreadcrumb: true,
				});
				parent.appendMessage(reply("the parent's write lands"));
				const parentClose = await outcome(parent.close());
				await store.drain().catch(() => undefined);
				const places = await heldPlaces(db, child, file, heldTurn, peer);
				const result = {
					flush,
					parentClose,
					publishSeen: seen.fired,
					holds: child.holdsTranscript(),
					row: places.row,
					sibling: places.sibling,
					republish:
						republished === undefined
							? "none"
							: {
									tagMoved: republished.tagMoved,
									publishedOnTheRead: republished.tag !== undefined && seen.expectedTag === republished.tag,
								},
				};
				console.log("MW4", JSON.stringify({ adapter, arm, result }));
				expect(result).toEqual({
					flush: "ok",
					parentClose: "ok",
					publishSeen: arm !== "c" && arm !== "e",
					holds: false,
					row: arm === "e" ? "absent" : arm === "a" || arm === "c" ? "the peer's" : "the held send's",
					sibling: arm === "a" || arm === "c" || arm === "e" ? "the held turn" : "none",
					republish: arm === "b" ? { tagMoved: true, publishedOnTheRead: true } : "none",
				});
			}, 120_000);
		}
	});

	// MW4d: claims off. A clone (`cloneCurrentSession`) whose pin names the row's revision alone appends its first turn,
	// which lands: its pin then names the revision that append left but knows none of the row's bytes. The store refuses every call, so
	// the clone's close is refused and it holds its transcript, which the close could not read. Another store rewrites
	// the row at the same length, under the session's header, before the held send's read: the read proves nothing the
	// clone left (neither its revision nor its bytes), and the held transcript goes to a sibling with no publish over
	// the row. In the control no other store writes, the read finds the revision the clone's append left, and the send
	// lands.
	describe.skipIf(!url)(`MW4d the held send of a clone whose pin knows no bytes (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}4d ${adapter}: ${control ? "no other write, the send lands" : "a peer's equal-length rewrite before the send's read stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const child = host.cloneCurrentSession();
				// A copy whose pin knows the row's revision and none of its bytes, as a restore or an adoption of the
				// revision alone pins it. An unpinned append to a row it did not create installs no pin (no request outcome
				// gives the owner overwrite authority it did not hold before), so the clone's first turn gets its pin that
				// knows no bytes from this one: a tag-only pin's `written` installs the revision the append left, with no
				// bytes.
				const revision = await store.readStoredRevision!(file);
				if (revision === "absent") throw new Error("UNKNOWN: the seeded row is gone");
				store.pinRevision!(file, { size: revision.size, tag: revision.tag }, child);
				const heldTurn = "mine: a turn the clone's refused close holds";
				let armed = false;
				const seen = beforeWholeWrite(
					store,
					file,
					() => armed,
					async () => {},
				);
				try {
					child.appendMessage(userTurn("mine: the clone's first turn"));
					const flush = await outcome(child.flush());
					faults.down = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					await outcome(child.rewriteEntries());
					child.seal({});
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok") {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
						);
					}
					faults.down = false;
					const peer = control ? undefined : await peerRewrite(db, writer, file);
					armed = true;
					const parent = SessionManager.create(cwd, db.dir.join("sessions", "parent"), store, {
						suppressBreadcrumb: true,
					});
					parent.appendMessage(reply("the parent's write lands"));
					const parentClose = await outcome(parent.close());
					await store.drain().catch(() => undefined);
					const places = await heldPlaces(db, child, file, heldTurn, peer);
					const result = {
						flush,
						parentClose,
						publishSeen: seen.fired,
						holds: child.holdsTranscript(),
						row: places.row,
						sibling: places.sibling,
					};
					console.log("MW4d", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						flush: "ok",
						parentClose: "ok",
						publishSeen: control,
						holds: false,
						row: control ? "the held send's" : "the peer's",
						sibling: control ? "none" : "the held turn",
					});
				} finally {
					faults.down = false;
					await host.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW4t: claims off. As MW4: the child's own turn lands, then its close is refused and it holds its transcript,
	// which the close could not read. Another store sets only the row's title before the held send's read: the stored
	// bytes stay, the tag moves. The read finds the child's bytes beside a title the child did not leave, so the row is
	// not the one the child left: the held transcript goes to a sibling with no publish over the row, which keeps the
	// other store's title. In the control no other store writes, and the send lands with the child's title.
	describe.skipIf(!url)(`MW4t the held send after a peer's title (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}4t ${adapter}: ${control ? "no other write, the send lands" : "a peer's title set before the send's read stays, and the held turn goes to a sibling"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const heldTurn = "mine: a turn the refused close holds";
				let armed = false;
				const seen = beforeWholeWrite(
					store,
					file,
					() => armed,
					async () => {},
				);
				try {
					child.appendMessage(userTurn("mine: the child's own turn"));
					const flush = await outcome(child.flush());
					faults.down = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					child.seal({});
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok") {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
						);
					}
					faults.down = false;
					const peer = control ? undefined : await peerTitle(db, writer, file);
					armed = true;
					const parentClose = await parentWrite(db, cwd, store);
					const places = await heldPlaces(db, child, file, heldTurn, peer);
					const result = {
						flush,
						parentClose,
						publishSeen: seen.fired,
						holds: child.holdsTranscript(),
						row: places.row,
						title: places.title === PEER_TITLE ? "the peer's" : "other",
						sibling: places.sibling,
					};
					console.log("MW4t", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						flush: "ok",
						parentClose: "ok",
						publishSeen: control,
						holds: false,
						row: control ? "the held send's" : "the peer's",
						title: control ? "other" : "the peer's",
						sibling: control ? "none" : "the held turn",
					});
				} finally {
					faults.down = false;
				}
			}, 120_000);
		}
	});

	// MW4r: claims off. As MW4: the child's own turn lands, then its close is refused and it holds its transcript,
	// which the close could not read. Another store sets only the row's title between the held send's read and its
	// publish (a wrapper of the publish's call), and the publish, compared against the read's tag, is refused: the held
	// transcript goes to a sibling, and the row keeps the other store's title. In the control no other store writes,
	// and the publish lands with the child's title.
	describe.skipIf(!url)(
		`MW4r the held send after a peer's title between its read and its publish (${adapter})`,
		() => {
			for (const { control, row } of CASES) {
				it(`${row}4r ${adapter}: ${control ? "no other write, the send lands" : "a peer's title set between the send's read and its publish stays, and the held turn goes to a sibling"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const { file } = await seed(db, writer, cwd);
					const faults = newFaults();
					const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
					const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					const heldTurn = "mine: a turn the refused close holds";
					let armed = false;
					let peer: string | undefined;
					const seen = beforeWholeWrite(
						store,
						file,
						() => armed,
						async () => {
							if (!control) peer = await peerTitle(db, writer, file);
						},
					);
					try {
						child.appendMessage(userTurn("mine: the child's own turn"));
						const flush = await outcome(child.flush());
						faults.down = true;
						child.appendMessage(userTurn(heldTurn));
						await store.drain().catch(() => undefined);
						child.seal({});
						const close = await outcome(child.close());
						if (!child.holdsTranscript() || close === "ok") {
							throw new Error(
								`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
							);
						}
						faults.down = false;
						armed = true;
						const parentClose = await parentWrite(db, cwd, store);
						if (!control && peer === undefined) throw new Error("UNKNOWN: the peer's title did not land");
						const places = await heldPlaces(db, child, file, heldTurn, peer);
						const result = {
							flush,
							parentClose,
							publishSeen: seen.fired,
							holds: child.holdsTranscript(),
							row: places.row,
							title: places.title === PEER_TITLE ? "the peer's" : "other",
							sibling: places.sibling,
						};
						console.log("MW4r", JSON.stringify({ adapter, control, result }));
						expect(result).toEqual({
							flush: "ok",
							parentClose: "ok",
							publishSeen: true,
							holds: false,
							row: control ? "the held send's" : "the peer's",
							title: control ? "other" : "the peer's",
							sibling: control ? "none" : "the held turn",
						});
					} finally {
						faults.down = false;
					}
				}, 120_000);
			}
		},
	);

	// MW4p: claims off. The child's own turn lands; then the store refuses each write and serves the reads
	// (`writesDown`), so the child's close is refused and it holds its transcript, which the close read. A row the close
	// read proves nothing the child left: another store can have written before that read. Arm before: another store set
	// only the row's title before the close. Arm q: another store rewrote the row at the same length before the close,
	// under the child's header. Arm after: another store sets only the row's title after the close, before the held
	// send's read. In each the held send's read finds a row the child's writes did not leave: the held transcript goes to
	// a sibling with no publish over the row, which keeps the other store's bytes and title. In the control no other
	// store writes, and the send lands with the child's title.
	describe.skipIf(!url)(`MW4p the held send of a close that read the row (${adapter})`, () => {
		for (const arm of ["before", "q", "after", "control"] as const) {
			const row = arm === "control" ? "MWctl4p" : arm === "q" ? "MW4q" : `MW4p-${arm}`;
			const what = {
				before: "a peer's title set before the close's read stays, and the held turn goes to a sibling",
				q: "a peer's equal-length rewrite before the close's read stays, and the held turn goes to a sibling",
				after: "a peer's title set after the close's read stays, and the held turn goes to a sibling",
				control: "no other write, the send lands",
			}[arm];
			it(`${row} ${adapter}: ${what}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const heldTurn = "mine: a turn the refused close holds";
				let armed = false;
				const seen = beforeWholeWrite(
					store,
					file,
					() => armed,
					async () => {},
				);
				try {
					child.appendMessage(userTurn("mine: the child's own turn"));
					const flush = await outcome(child.flush());
					let peer: string | undefined;
					if (arm === "before") peer = await peerTitle(db, writer, file);
					if (arm === "q") peer = await peerRewrite(db, writer, file);
					faults.writesDown = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					child.seal({});
					faults.watchPath = file;
					const readsBefore = faults.rowReads;
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok") {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
						);
					}
					if (faults.rowReads === readsBefore) {
						throw new Error("UNKNOWN: the close read no row while the store refused writes");
					}
					faults.writesDown = false;
					if (arm === "after") peer = await peerTitle(db, writer, file);
					armed = true;
					const parentClose = await parentWrite(db, cwd, store);
					const places = await heldPlaces(db, child, file, heldTurn, peer);
					const result = {
						flush,
						parentClose,
						publishSeen: seen.fired,
						holds: child.holdsTranscript(),
						row: places.row,
						title: places.title === PEER_TITLE ? "the peer's" : "other",
						sibling: places.sibling,
					};
					console.log("MW4p", JSON.stringify({ adapter, arm, result }));
					expect(result).toEqual({
						flush: "ok",
						parentClose: "ok",
						publishSeen: arm === "control",
						holds: false,
						row: arm === "control" ? "the held send's" : "the peer's",
						title: arm === "before" || arm === "after" ? "the peer's" : "other",
						sibling: arm === "control" ? "none" : "the held turn",
					});
				} finally {
					faults.writesDown = false;
				}
			}, 120_000);
		}
	});

	// MW4u: claims off. The child's own turn lands on a row that holds no title; then the store refuses every call,
	// the child sets a user title (refused) and its close is refused, and it holds its transcript. Another store then
	// sets an older user title. The send's read finds a title the child did not leave: the held transcript goes to a
	// sibling with the child's title, and the row keeps the other store's. In the control no other store writes, and
	// the send lands with the child's title.
	describe.skipIf(!url)(`MW4u the held send of a pending title after a peer's title (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}4u ${adapter}: ${control ? "no other write, the child's title lands" : "a peer's older title stays, and the held turn goes to a sibling with the child's title"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const heldTurn = "mine: a turn the refused close holds";
				const ownTitle = "mine: a user title set while the store refused";
				try {
					child.appendMessage(userTurn("mine: the child's own turn"));
					const flush = await outcome(child.flush());
					if ((await db.row(file))?.title) throw new Error("UNKNOWN: the row holds a title before the outage");
					faults.down = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					await outcome(child.setSessionName(ownTitle, "user"));
					child.seal({});
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok" || child.getSessionName() !== ownTitle) {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold beside the child's title (close: ${close}, refused ${faults.refused})`,
						);
					}
					faults.down = false;
					const peer = control ? undefined : await peerTitle(db, writer, file, "2000-01-01T00:00:00.000Z");
					const parentClose = await parentWrite(db, cwd, store);
					const places = await heldPlaces(db, child, file, heldTurn, peer);
					const title = (value: string | null): string =>
						value === ownTitle
							? "the child's"
							: value === PEER_TITLE
								? "the peer's"
								: value === null
									? "none"
									: "other";
					const result = {
						flush,
						parentClose,
						holds: child.holdsTranscript(),
						row: places.row,
						title: title(places.title),
						sibling: places.sibling,
						siblingTitle: title(places.siblingTitle),
					};
					console.log("MW4u", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						flush: "ok",
						parentClose: "ok",
						holds: false,
						row: control ? "the held send's" : "the peer's",
						title: control ? "the child's" : "the peer's",
						sibling: control ? "none" : "the held turn",
						siblingTitle: control ? "none" : "the child's",
					});
				} finally {
					faults.down = false;
				}
			}, 120_000);
		}
	});

	// MW4k: claims off. The row holds the host's title. A clone (`cloneCurrentSession`) keeps that title, which it
	// never read or wrote itself, and appends its first turn, which lands: its pin names the revision that append left.
	// Another store sets only the row's title; then the store refuses each write and serves the reads (`writesDown`), so
	// the clone's close is refused and it holds its transcript, which the close read beside the other store's title.
	// The held send's read finds a row the clone's writes did not leave: the held transcript goes to a sibling with no
	// publish over the row, which keeps the other store's title. In the control no other store writes, and the send
	// lands with the host's title.
	describe.skipIf(!url)(`MW4k the held send of a clone after a peer's title (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}4k ${adapter}: ${control ? "no other write, the send lands" : "a peer's title set before the clone's close stays, and the held turn goes to a sibling"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				await writer.updateSessionTitle(file, {
					title: HOST_TITLE,
					source: "user",
					updatedAt: "2026-12-31T00:00:01.000Z",
				});
				await writer.drain();
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const child = host.cloneCurrentSession();
				const heldTurn = "mine: a turn the clone's refused close holds";
				let armed = false;
				const seen = beforeWholeWrite(
					store,
					file,
					() => armed,
					async () => {},
				);
				try {
					if (child.getSessionName() !== HOST_TITLE)
						throw new Error("UNKNOWN: the clone does not hold the host's title");
					child.appendMessage(userTurn("mine: the clone's first turn"));
					const flush = await outcome(child.flush());
					const peer = control ? undefined : await peerTitle(db, writer, file);
					faults.writesDown = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					await outcome(child.rewriteEntries());
					child.seal({});
					faults.watchPath = file;
					const readsBefore = faults.rowReads;
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok") {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
						);
					}
					if (faults.rowReads === readsBefore) {
						throw new Error("UNKNOWN: the close read no row while the store refused writes");
					}
					faults.writesDown = false;
					armed = true;
					const parentClose = await parentWrite(db, cwd, store);
					const places = await heldPlaces(db, child, file, heldTurn, peer);
					const result = {
						flush,
						parentClose,
						publishSeen: seen.fired,
						holds: child.holdsTranscript(),
						row: places.row,
						title:
							places.title === PEER_TITLE ? "the peer's" : places.title === HOST_TITLE ? "the host's" : "other",
						sibling: places.sibling,
					};
					console.log("MW4k", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						flush: "ok",
						parentClose: "ok",
						publishSeen: control,
						holds: false,
						row: control ? "the held send's" : "the peer's",
						title: control ? "the host's" : "the peer's",
						sibling: control ? "none" : "the held turn",
					});
				} finally {
					faults.writesDown = false;
					await host.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW4n: claims off. A clone (`cloneCurrentSession`) whose host's pin is dropped holds no pin of the row until a
	// write of its own lands, and its first write is refused: the store refuses every call, so the clone's close is refused and it holds its
	// transcript, which the close could not read. Another store rewrites the row at the same length, under the session's
	// header, before the held send's read: the clone can prove nothing of the row, and the held transcript goes to a
	// sibling with no publish over the row. Its control is MWctl4d: a clone whose first write landed publishes in place.
	describe.skipIf(!url)(`MW4n the held send of a clone that holds no pin (${adapter})`, () => {
		it(`MW4n ${adapter}: a peer's equal-length rewrite before the send's read stays, and the held turn goes to a sibling`, async () => {
			await using db = await openLeaseDb(adapter, url!);
			const writer = await db.open({ claims: false });
			const cwd = db.dir.join("project");
			fs.mkdirSync(cwd, { recursive: true });
			const { file } = await seed(db, writer, cwd);
			const faults = newFaults();
			const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
			const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
			const child = host.cloneCurrentSession();
			// A copy of a host that holds no proof of the row (its file was gone at its last read back): the pin
			// the copy took from its host goes.
			store.unpinRevision?.(file, child);
			const heldTurn = "mine: a turn the clone's refused close holds";
			let armed = false;
			const seen = beforeWholeWrite(
				store,
				file,
				() => armed,
				async () => {},
			);
			try {
				faults.down = true;
				child.appendMessage(userTurn(heldTurn));
				await store.drain().catch(() => undefined);
				await outcome(child.rewriteEntries());
				child.seal({});
				const close = await outcome(child.close());
				if (!child.holdsTranscript() || close === "ok") {
					throw new Error(
						`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
					);
				}
				faults.down = false;
				const peer = await peerRewrite(db, writer, file);
				armed = true;
				const parentClose = await parentWrite(db, cwd, store);
				const places = await heldPlaces(db, child, file, heldTurn, peer);
				const result = {
					parentClose,
					publishSeen: seen.fired,
					holds: child.holdsTranscript(),
					row: places.row,
					sibling: places.sibling,
				};
				console.log("MW4n", JSON.stringify({ adapter, result }));
				expect(result).toEqual({
					parentClose: "ok",
					publishSeen: false,
					holds: false,
					row: "the peer's",
					sibling: "the held turn",
				});
			} finally {
				faults.down = false;
				await host.close().catch(() => undefined);
			}
		}, 120_000);
	});

	// MW4x: claims off. The row's title is stored only beside its bytes (a title update). The child's own turn lands;
	// then its close is refused and it holds its transcript. Another store writes the same bytes again with no title:
	// the tag moves, the bytes stay, and the title is gone. The send's read finds the child's bytes, but not the title
	// the child last read there: the held transcript goes to a sibling, and the row keeps no title. In the control no
	// other store writes, and the send lands with the title.
	describe.skipIf(!url)(`MW4x the held send after a peer removed the title (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}4x ${adapter}: ${control ? "no other write, the send lands with the title" : "a peer's republish without the title stays, and the held turn goes to a sibling"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				await writer.updateSessionTitle(file, {
					title: HOST_TITLE,
					source: "user",
					updatedAt: "2026-12-31T00:00:01.000Z",
				});
				await writer.drain();
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const heldTurn = "mine: a turn the refused close holds";
				try {
					if (child.getSessionName() !== HOST_TITLE) throw new Error("UNKNOWN: the child did not load the title");
					child.appendMessage(userTurn("mine: the child's own turn"));
					const flush = await outcome(child.flush());
					const before = (await db.row(file))!;
					faults.down = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					child.seal({});
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok") {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
						);
					}
					faults.down = false;
					let peer: string | undefined;
					if (!control) {
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, before.content);
						await writer.drain();
						const cleared = await db.row(file);
						if (cleared?.title || cleared?.content !== before.content) {
							throw new Error(`UNKNOWN: the peer's republish kept a title (${cleared?.title})`);
						}
						peer = cleared.content;
					}
					const parentClose = await parentWrite(db, cwd, store);
					const places = await heldPlaces(db, child, file, heldTurn, peer);
					const title = (value: string | null): string =>
						value === HOST_TITLE ? "the title" : value ? "other" : "none";
					const result = {
						flush,
						parentClose,
						holds: child.holdsTranscript(),
						row: places.row,
						title: title(places.title),
						sibling: places.sibling,
					};
					console.log("MW4x", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						flush: "ok",
						parentClose: "ok",
						holds: false,
						row: control ? "the held send's" : "the peer's",
						title: control ? "the title" : "none",
						sibling: control ? "none" : "the held turn",
					});
				} finally {
					faults.down = false;
				}
			}, 120_000);
		}
	});

	// MW4s: the first write of a held send fails, and the hold stays until a later send lands. Arms busy, error and
	// claim: the held transcript goes to a sibling (another store rewrote the row at the same length, as in MW4c), and
	// the sibling's first write fails: the store answers SQLite's busy error (busy), or an error of no store's (error),
	// or another store holds the sibling's claim (claim, a store that claims) through the move and the next send, until
	// it lets go. Arm in place (no other writer): the publish over the child's own row answers SQLite's busy error.
	// Each failed send writes nothing and keeps the hold; a later send lands the held turn, at the same path, and a row
	// another store wrote stays as it wrote it. Their control is MWctl4 (and MW4c): with no failure the first send lands.
	describe.skipIf(!url)(`MW4s the held send whose first write fails (${adapter})`, () => {
		for (const arm of ["busy", "error", "claim", "in place"] as const) {
			it(`MW4s-${arm.replace(" ", "-")} ${adapter}: the hold stays until a later send lands`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const claims = arm === "claim";
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims, wrap: client => faultyClient(client, faults) });
				const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				if (claims) await child.claimOpenedSession();
				const heldTurn = "mine: a turn the refused close holds";
				const target = (at: string): boolean =>
					arm === "in place" ? at === file : at !== file && path.dirname(at) === path.dirname(file);
				let failed = 0;
				let claimHeldElsewhere = claims;
				child.appendMessage(userTurn("mine: the child's own turn"));
				const flush = await outcome(child.flush());
				faults.down = true;
				child.appendMessage(userTurn(heldTurn));
				await store.drain().catch(() => undefined);
				child.seal({});
				const close = await outcome(child.close());
				if (!child.holdsTranscript() || close === "ok") {
					throw new Error(
						`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
					);
				}
				faults.down = false;
				const peer = arm === "in place" ? undefined : await peerRewrite(db, writer, file);
				let refusedClaims = 0;
				if (claims) {
					// Another session holds the sibling's claim until it lets go: the store answers each claim of it
					// with null, as it does for a claim another process holds (two stores of one process share it).
					const claim = store.claimSession!.bind(store);
					Object.defineProperty(store, "claimSession", {
						configurable: true,
						value: (...args: Parameters<NonNullable<SessionStorage["claimSession"]>>) => {
							if (claimHeldElsewhere && target(args[1])) {
								refusedClaims++;
								return null;
							}
							return claim(...args);
						},
					});
				} else {
					const write = store.writeLinesAtomic.bind(store);
					store.writeLinesAtomic = async (at, lines, options) => {
						if (target(at) && failed++ === 0) {
							throw arm === "error"
								? new Error("a failure of no store's")
								: Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
						}
						return write(at, lines, options);
					};
				}
				const sends: string[] = [await parentWrite(db, cwd, store)];
				const at = child.getSessionFile()!;
				const afterFirst = {
					moved: at !== file,
					path: (await db.row(at)) === undefined ? "absent" : at === file ? "the row" : "written",
					holds: child.holdsTranscript(),
				};
				let secondSend: { holds: boolean; path: string } | undefined;
				if (claims) {
					// The claim is still another session's: the next send writes nothing, and the hold stays.
					sends.push(await parentWrite(db, cwd, store));
					secondSend = {
						holds: child.holdsTranscript(),
						path: (await db.row(at)) === undefined ? "absent" : "written",
					};
					claimHeldElsewhere = false;
				}
				sends.push(await parentWrite(db, cwd, store));
				const places = await heldPlaces(db, child, file, heldTurn, peer);
				const result = {
					flush,
					sends: sends.every(send => send === "ok"),
					afterFirst,
					samePath: child.getSessionFile() === at,
					holds: child.holdsTranscript(),
					row: places.row,
					sibling: places.sibling,
					...(claims ? { secondSend, refusedClaims: refusedClaims >= 2 } : {}),
				};
				console.log("MW4s", JSON.stringify({ adapter, arm, result }));
				expect(result).toEqual({
					flush: "ok",
					sends: true,
					afterFirst:
						arm === "in place"
							? { moved: false, path: "the row", holds: true }
							: { moved: true, path: "absent", holds: true },
					samePath: true,
					holds: false,
					row: arm === "in place" ? "the held send's" : "the peer's",
					sibling: arm === "in place" ? "none" : "the held turn",
					...(claims ? { secondSend: { holds: true, path: "absent" }, refusedClaims: true } : {}),
				});
			}, 120_000);
		}
	});

	// MW4y: claims off. A copy (`cloneCurrentSession`) whose host's pin is dropped, and whose first write is refused,
	// holds no pin; its close is refused
	// and it holds its transcript, which it sends by appending what the row lacks after a read back. Right after that
	// read, another store replaces the row at the same length with another session's journal (another id, another
	// entry id). The copy's append is compared against the read it chose its entries from and is refused: the other
	// journal stays exactly as written, and the held turn stays held or goes to a sibling. In the control no other store
	// writes, and the copy appends the held turn to the row.
	describe.skipIf(!url)(`MW4y the held append of a copy after a peer's replacement (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}4y ${adapter}: ${control ? "no other write, the copy appends" : "another journal written after the copy's read stays exactly"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
				if (!store.readChunks) throw new Error("UNKNOWN: the store reads no chunks");
				const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const child = host.cloneCurrentSession();
				// A copy of a host that holds no proof of the row (its file was gone at its last read back): the pin
				// the copy took from its host goes.
				store.unpinRevision?.(file, child);
				const heldTurn = "mine: the closed copy's held turn";
				try {
					faults.down = true;
					child.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					child.seal({});
					const close = await outcome(child.close());
					if (!child.holdsTranscript() || close === "ok" || child.getSessionFile() !== file) {
						throw new Error(
							`UNKNOWN: the close was not refused into a hold (close: ${close}, refused ${faults.refused})`,
						);
					}
					faults.down = false;
					const before = (await db.row(file))!;
					const oldId = (JSON.parse(before.content.split("\n")[0]!) as { id: string }).id;
					const peer = before.content
						.replace(oldId, Bun.randomUUIDv7())
						.replace(SEED_TURN, PEER_TURN)
						.replace('"id":"m1"', '"id":"z1"');
					if (Buffer.byteLength(peer) !== Buffer.byteLength(before.content)) {
						throw new Error("UNKNOWN: the other journal is not of the same length");
					}
					let replaced = false;
					const read = store.readChunks.bind(store);
					Object.defineProperty(store, "readChunks", {
						configurable: true,
						value: (...args: Parameters<typeof read>) => {
							const chunks = read(...args);
							if (control || args[0] !== file || replaced) return chunks;
							return (async function* () {
								yield* chunks;
								if (replaced) return;
								replaced = true;
								await writer.refresh({ paths: [file] });
								await writer.writeText(file, peer);
								await writer.drain();
							})();
						},
					});
					const parentClose = await parentWrite(db, cwd, store);
					if (!control && !replaced) throw new Error("UNKNOWN: the copy's read back did not run");
					const stored = (await db.row(file))!;
					const at = child.getSessionFile();
					const result = {
						parentClose,
						row: stored.content.includes(heldTurn)
							? "the held append's"
							: stored.content === peer
								? "the other journal, exactly"
								: "other",
						heldTurn: child.holdsTranscript()
							? "held"
							: at !== file && (await db.row(at!))?.content.includes(heldTurn)
								? "in a sibling"
								: at === file && stored.content.includes(heldTurn)
									? "appended"
									: "lost",
					};
					console.log("MW4y", JSON.stringify({ adapter, control, result }));
					expect(result.parentClose).toBe("ok");
					if (control)
						expect(result).toEqual({ parentClose: "ok", row: "the held append's", heldTurn: "appended" });
					else {
						expect(result.row).toBe("the other journal, exactly");
						expect(["held", "in a sibling"]).toContain(result.heldTurn);
					}
				} finally {
					faults.down = false;
					await host.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW3t: claims off. A manager captures its state with the row titled HOST_TITLE. Another store sets only the title
	// (PEER_TITLE; the stored bytes stay), the manager reloads the same path (`setSessionFile`), which adopts that, and
	// rolls back with `restoreState`: the pin and the title base go back to the captured ones. Its next whole write
	// (`rewriteEntries`) is refused for the restored pin, and the same stored bytes beside another title are not the row
	// as the manager left it: the peer's title and bytes stay, and the session goes on in a sibling. In the control no
	// other store writes, and the rewrite lands in the journal.
	describe.skipIf(!url)(`MW3t the rewrite after a rolled-back reload (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}3t ${adapter}: ${control ? "no other write, the rewrite lands in the journal" : "the peer's title stays, the session moves to a sibling"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				await writer.updateSessionTitle(file, {
					title: HOST_TITLE,
					source: "user",
					updatedAt: "2026-12-31T00:00:01.000Z",
				});
				await writer.drain();
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					const snapshot = manager.captureState();
					const before = (await db.row(file))!;
					if (!control) await peerTitle(db, writer, file);
					await manager.setSessionFile(file);
					const reloaded = manager.getSessionName();
					manager.restoreState(snapshot);
					const restored = manager.getSessionName();
					const rewrite = await outcome(manager.rewriteEntries());
					const after = (await db.row(file))!;
					const result = {
						reloaded,
						restored,
						rewrite,
						title: after.title,
						bytes: after.content === before.content ? "as before" : "rewritten",
						samePath: manager.getSessionFile() === file,
					};
					console.log("MW3t", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? {
									reloaded: HOST_TITLE,
									restored: HOST_TITLE,
									rewrite: "ok",
									title: HOST_TITLE,
									bytes: result.bytes,
									samePath: true,
								}
							: {
									reloaded: PEER_TITLE,
									restored: HOST_TITLE,
									rewrite: "ok",
									title: PEER_TITLE,
									bytes: "as before",
									samePath: false,
								},
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW3g: claims on (a store that claims nothing leaves on any refusal of its pin, before a read back). As MW3t up
	// to the rollback: another store sets only the title, the manager reloads the path (which adopts it) and rolls
	// back with `restoreState`, which puts the title base back with the pin. Then the other store grows the row by one
	// turn and keeps its title, and the manager appends a turn: the append meets the larger row and reads it back,
	// where the stored title is not the restored title base, so the session takes the other store's title, and its
	// next whole write (`rewriteEntries`) keeps it. A title base left at the reload's takes the other store's title
	// for the session's own and writes the host's title over it. In the control the other store only grows the row,
	// the host's title put back as it was: the host's title stays.
	describe.skipIf(!url)(`MW3g a read back after a rolled-back reload (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}3g ${adapter}: ${control ? "the peer only grows the row, the host's title stays" : "the peer's title stays through the read back and the whole write"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const hostTitle = { title: HOST_TITLE, source: "user" as const, updatedAt: "2026-12-31T00:00:01.000Z" };
				const peerAt = "2026-12-31T00:00:09.000Z";
				await writer.updateSessionTitle(file, hostTitle);
				await writer.drain();
				const store = await db.open({ claims: true });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				await manager.claimOpenedSession();
				const grownTurn = "the peer grew the row by this turn";
				const turn = "mine: the manager's turn after the rollback";
				try {
					const snapshot = manager.captureState();
					if (!control) await peerTitle(db, writer, file, peerAt);
					await manager.setSessionFile(file);
					const reloaded = manager.getSessionName();
					manager.restoreState(snapshot);
					const restored = manager.getSessionName();
					const before = (await db.row(file))!;
					const peerEntry = JSON.parse(before.content.trim().split("\n").at(-1)!) as {
						id: string;
						parentId: string;
						message: { content: string };
					};
					peerEntry.id = "z2";
					peerEntry.parentId = "m1";
					peerEntry.message.content = grownTurn;
					await writer.refresh({ paths: [file] });
					await writer.writeText(file, `${before.content}${JSON.stringify(peerEntry)}\n`);
					await writer.drain();
					// A whole write drops the SQL title: the other store puts its title back as it was.
					await writer.updateSessionTitle(
						file,
						control ? hostTitle : { title: PEER_TITLE, source: "user", updatedAt: peerAt },
					);
					await writer.drain();
					manager.appendMessage(userTurn(turn));
					const flush = await outcome(manager.flush());
					const rewrite = await outcome(manager.rewriteEntries());
					const after = (await db.row(file))!;
					const result = {
						reloaded,
						restored,
						flush,
						rewrite,
						samePath: manager.getSessionFile() === file,
						title: after.title,
						grownTurn: after.content.includes(grownTurn),
						turn: after.content.includes(turn),
					};
					console.log("MW3g", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						reloaded: control ? HOST_TITLE : PEER_TITLE,
						restored: HOST_TITLE,
						flush: "ok",
						rewrite: "ok",
						samePath: true,
						title: control ? HOST_TITLE : PEER_TITLE,
						grownTurn: true,
						turn: true,
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW7 and MW7t: claims off. A copy (`cloneCurrentSession`) of a manager that loaded the row writes its first turn.
	// Before that, another store rewrites the row at the same length: in MW7 with another session's journal (another
	// id, another entry id), in MW7t under the same session with the seed turn changed and its own title. The copy's
	// first append is compared against the row its host read, and is refused: the other store's bytes and title stay
	// exactly, and the copy goes on in a sibling that holds its turn. MW7t then makes a whole write (`rewriteEntries`)
	// there, which writes nothing over the row. In the control no other store writes, and the copy appends to the row.
	describe.skipIf(!url)(`MW7 the first append of a copy after a peer's rewrite (${adapter})`, () => {
		for (const [suffix, kind] of [
			["", "another journal"],
			["t", "the same session's"],
		] as const) {
			for (const { control, row } of CASES) {
				it(`${row}7${suffix} ${adapter}: ${control ? "no other write, the copy appends" : `${kind} rewrite stays, the copy moves to a sibling`}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const { file } = await seed(db, writer, cwd);
					await writer.updateSessionTitle(file, {
						title: HOST_TITLE,
						source: "user",
						updatedAt: "2026-12-31T00:00:01.000Z",
					});
					await writer.drain();
					const store = await db.open({ claims: false });
					const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					const copy = host.cloneCurrentSession();
					const turn = "mine: the copy's first turn";
					try {
						let peer: string | undefined;
						if (!control) {
							if (suffix === "") {
								const current = (await db.row(file))!;
								const oldId = (JSON.parse(current.content.split("\n")[0]!) as { id: string }).id;
								peer = current.content
									.replace(oldId, Bun.randomUUIDv7())
									.replace(SEED_TURN, PEER_TURN)
									.replace('"id":"m1"', '"id":"z1"');
								if (Buffer.byteLength(peer) !== Buffer.byteLength(current.content)) {
									throw new Error("UNKNOWN: the other journal is not of the same length");
								}
								await writer.refresh({ paths: [file] });
								await writer.writeText(file, peer);
								await writer.drain();
							} else {
								await peerRewrite(db, writer, file);
								peer = await peerTitle(db, writer, file);
							}
						}
						const peerRow = await db.row(file);
						copy.appendMessage(userTurn(turn));
						const flush = await outcome(copy.flush());
						const rewrite = suffix === "t" ? await outcome(copy.rewriteEntries()) : "none";
						await store.drain().catch(() => undefined);
						const places = await heldPlaces(db, copy, file, turn, peer);
						const result = {
							flush,
							rewrite,
							row: places.row,
							title: places.title === (peerRow?.title ?? null) ? "as the other store left it" : places.title,
							sibling: places.sibling,
						};
						console.log("MW7", JSON.stringify({ adapter, suffix, control, result }));
						expect(result).toEqual({
							flush: "ok",
							rewrite: suffix === "t" ? "ok" : "none",
							row: control ? "the held send's" : "the peer's",
							title: "as the other store left it",
							sibling: control ? "none" : "the held turn",
						});
					} finally {
						await copy.close().catch(() => undefined);
						await host.close().catch(() => undefined);
					}
				}, 120_000);
			}
		}
	});

	// MW4h: a copy (`cloneCurrentSession`) whose close the store refused holds its transcript. Another store writes
	// another session's journal at the path, of the same length. The copy's held send reads the row back, finds no entry
	// of its own there, and moves to a sibling: the other journal stays exactly, and the held transcript goes to the
	// sibling. Arm error: the sibling's first write fails with an error of no store's; arm claim (a store that claims):
	// the store refuses every claim of the sibling during the first send; arm throw: each such claim throws an error of
	// no store's instead. Each keeps the hold with nothing written, and the next send lands the held turn in the same
	// sibling. In the control the first send lands it.
	describe.skipIf(!url)(`MW4h the held send of a copy that finds another journal (${adapter})`, () => {
		for (const arm of ["control", "error", "claim", "throw"] as const) {
			const row = arm === "control" ? "MWctl4h" : `MW4h-${arm}`;
			it(`${row} ${adapter}: the other journal stays, the held turn goes to a sibling${arm === "control" ? "" : " on the next send"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const faults = newFaults();
				const claims = arm === "claim" || arm === "throw";
				const store = await db.open({ claims, wrap: client => faultyClient(client, faults) });
				const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				if (claims) await host.claimOpenedSession();
				const copy = host.cloneCurrentSession();
				const heldTurn = "mine: a turn the copy's refused close holds";
				const sibling = (at: string): boolean => at !== file && path.dirname(at) === path.dirname(file);
				try {
					faults.down = true;
					copy.appendMessage(userTurn(heldTurn));
					await store.drain().catch(() => undefined);
					copy.seal({});
					const close = await outcome(copy.close());
					if (!copy.holdsTranscript() || close === "ok") {
						throw new Error(`UNKNOWN: the close was not refused into a hold (close: ${close})`);
					}
					faults.down = false;
					const current = (await db.row(file))!;
					const oldId = (JSON.parse(current.content.split("\n")[0]!) as { id: string }).id;
					const peer = current.content
						.replace(oldId, Bun.randomUUIDv7())
						.replace(SEED_TURN, PEER_TURN)
						.replace('"id":"m1"', '"id":"z1"');
					if (Buffer.byteLength(peer) !== current.byteLen) {
						throw new Error("UNKNOWN: the other journal is not of the same length");
					}
					await writer.refresh({ paths: [file] });
					await writer.writeText(file, peer);
					await writer.drain();
					let refusedClaims = 0;
					let writes = 0;
					let failFirst = arm === "error";
					let refuseClaims = claims;
					if (claims) {
						const claim = store.claimSession!.bind(store);
						Object.defineProperty(store, "claimSession", {
							configurable: true,
							value: (...args: Parameters<NonNullable<SessionStorage["claimSession"]>>) => {
								if (refuseClaims && sibling(args[1])) {
									refusedClaims++;
									if (arm === "throw") throw new Error("a claim failure of no store's");
									return null;
								}
								return claim(...args);
							},
						});
					}
					const write = store.writeLinesAtomic.bind(store);
					store.writeLinesAtomic = async (at, lines, options) => {
						if (sibling(at)) {
							writes++;
							if (arm === "error" && failFirst) {
								failFirst = false;
								throw new Error("a failure of no store's");
							}
						}
						return write(at, lines, options);
					};
					const first = await parentWrite(db, cwd, store);
					const at = copy.getSessionFile()!;
					const afterFirst = {
						moved: at !== file,
						holds: copy.holdsTranscript(),
						sibling: (await db.row(at))?.content.includes(heldTurn) ? "the held turn" : "absent",
						...(claims ? { claimRefused: refusedClaims > 0, writes } : {}),
					};
					refuseClaims = false;
					const second = arm === "control" ? "none" : await parentWrite(db, cwd, store);
					const places = await heldPlaces(db, copy, file, heldTurn, peer);
					const result = {
						first,
						second,
						afterFirst,
						samePath: copy.getSessionFile() === at,
						holds: copy.holdsTranscript(),
						row: places.row,
						sibling: places.sibling,
					};
					console.log("MW4h", JSON.stringify({ adapter, arm, result }));
					expect(result).toEqual({
						first: "ok",
						second: arm === "control" ? "none" : "ok",
						afterFirst:
							arm === "control"
								? { moved: true, holds: false, sibling: "the held turn" }
								: {
										moved: true,
										holds: true,
										sibling: "absent",
										...(claims ? { claimRefused: true, writes: 0 } : {}),
									},
						samePath: true,
						holds: false,
						row: "the peer's",
						sibling: "the held turn",
					});
				} finally {
					faults.down = false;
					await host.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW8: claims off. A journal from an older build holds its title only in its header (the store's title columns are
	// empty). Another store writes the same bytes again, which moves only the revision. The manager's whole write is
	// refused for its pin, finds the same bytes and no title recorded beside them, as it read them, and lands in the
	// journal: nothing changed. In the control no other store writes.
	describe.skipIf(!url)(`MW8 the rewrite of a journal whose title is in its header (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}8 ${adapter}: ${control ? "no other write" : "the same bytes again"}, the rewrite lands in the journal`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const plain = (await db.row(file))!.content;
				const end = plain.indexOf("\n");
				const title = "a title in the header";
				const legacy = `${JSON.stringify({ ...JSON.parse(plain.slice(0, end)), title, titleSource: "user" })}${plain.slice(end)}`;
				await writer.writeText(file, legacy);
				await writer.drain();
				if ((await db.row(file))?.title != null) throw new Error("UNKNOWN: the store recorded a title");
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					const loaded = manager.getSessionName();
					if (!control) {
						const revision = await writer.readStoredRevision!(file);
						await writer.writeText(file, legacy);
						await writer.drain();
						const again = await writer.readStoredRevision!(file);
						if (JSON.stringify(again) === JSON.stringify(revision)) {
							throw new Error("UNKNOWN: the same bytes again kept the revision");
						}
					}
					const rewrite = await outcome(manager.rewriteEntries());
					const result = { loaded, rewrite, samePath: manager.getSessionFile() === file };
					console.log("MW8", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({ loaded: title, rewrite: "ok", samePath: true });
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW9: claims on. A copy (`cloneCurrentSession`) of a manager that loaded the row appends a turn after another store
	// appended one of its own (the row grew). The copy's append is refused, it reads the row back, takes the other
	// store's turn and appends its own: its pin then holds the revision and the digest of the bytes that read found, as
	// its append extended them. Another store then writes exactly those bytes again, which moves only the revision. The
	// copy's whole write is refused for its pin, finds the same bytes and title, and lands in the journal. In the
	// control no other store writes them again.
	describe.skipIf(!url)(`MW9 the rewrite after a read back and the same bytes again (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}9 ${adapter}: ${control ? "no other write" : "the same bytes again"}, the rewrite lands in the journal`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				const store = await db.open({ claims: true });
				const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				await host.claimOpenedSession();
				const copy = host.cloneCurrentSession();
				const turn = "mine: the copy's turn after the read back";
				try {
					const before = (await db.row(file))!;
					const lines = before.content.trim().split("\n");
					const peerEntry = JSON.parse(lines.at(-1)!) as {
						id: string;
						parentId: string;
						message: { content: string };
					};
					peerEntry.id = "z2";
					peerEntry.parentId = "m1";
					peerEntry.message.content = PEER_TURN;
					const grown = `${before.content}${JSON.stringify(peerEntry)}\n`;
					await writer.refresh({ paths: [file] });
					await writer.writeText(file, grown);
					await writer.drain();
					copy.appendMessage(userTurn(turn));
					const flush = await outcome(copy.flush());
					const appended = (await db.row(file))!;
					if (!appended.content.startsWith(grown) || !appended.content.includes(turn)) {
						throw new Error("UNKNOWN: the copy did not read back and append to the grown row");
					}
					if (!control) {
						const revision = await writer.readStoredRevision!(file);
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, appended.content);
						await writer.drain();
						const again = await writer.readStoredRevision!(file);
						if (JSON.stringify(again) === JSON.stringify(revision)) {
							throw new Error("UNKNOWN: the same bytes again kept the revision");
						}
					}
					const rewrite = await outcome(copy.rewriteEntries());
					const after = (await db.row(file))!;
					const result = {
						flush,
						rewrite,
						samePath: copy.getSessionFile() === file,
						peerTurn: after.content.includes(PEER_TURN),
						turn: after.content.includes(turn),
					};
					console.log("MW9", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({ flush: "ok", rewrite: "ok", samePath: true, peerTurn: true, turn: true });
				} finally {
					await copy.close().catch(() => undefined);
					await host.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW9g: claims off. A manager loads the row, titled HOST_TITLE, and sets its own title: the title change appends an
	// entry and the title write lands, whose revision and title the manager's pin then holds. Another store then
	// stores exactly those bytes and that title again, which moves only the revision. The manager's whole write
	// (`rewriteEntries`) is refused for its pin, finds the same bytes beside the title its own title write left, and
	// lands in the journal. A pin that kept the title from before that write takes the title for another writer's and
	// leaves the journal. In the control no other store writes them again.
	describe.skipIf(!url)(`MW9g the rewrite after the session's own title and the same bytes again (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}9g ${adapter}: ${control ? "no other write" : "the same bytes and title again"}, the rewrite lands in the journal`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const { file } = await seed(db, writer, cwd);
				await writer.updateSessionTitle(file, {
					title: HOST_TITLE,
					source: "user",
					updatedAt: "2026-12-31T00:00:01.000Z",
				});
				await writer.drain();
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				const ownTitle = "the manager's own title";
				try {
					const named = await manager.setSessionName(ownTitle, "user");
					const flush = await outcome(manager.flush());
					const titled = (await db.row(file))!;
					const change = titled.content
						.trim()
						.split("\n")
						.map(line => JSON.parse(line) as { type?: string; title?: string; timestamp?: string })
						.findLast(entry => entry.type === "title_change" && entry.title === ownTitle);
					if (titled.title !== ownTitle || change?.timestamp === undefined) {
						throw new Error(`UNKNOWN: the manager's own title did not land (title ${titled.title})`);
					}
					if (!control) {
						const revision = await writer.readStoredRevision!(file);
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, titled.content);
						await writer.drain();
						// A whole write drops the SQL title: the other store puts the same title back.
						await writer.updateSessionTitle(file, {
							title: ownTitle,
							source: "user",
							updatedAt: change.timestamp,
						});
						await writer.drain();
						const again = await writer.readStoredRevision!(file);
						const same = (await db.row(file))!;
						if (JSON.stringify(again) === JSON.stringify(revision)) {
							throw new Error("UNKNOWN: the same bytes again kept the revision");
						}
						if (same.content !== titled.content || same.title !== ownTitle) {
							throw new Error(
								`UNKNOWN: the other store did not store the same bytes and title (title ${same.title})`,
							);
						}
					}
					const rewrite = await outcome(manager.rewriteEntries());
					const after = (await db.row(file))!;
					const result = {
						named,
						flush,
						rewrite,
						samePath: manager.getSessionFile() === file,
						title: after.title,
						notices: notices.map(notice => String(notice.reason)),
					};
					console.log("MW9g", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						named: true,
						flush: "ok",
						rewrite: "ok",
						samePath: true,
						title: ownTitle,
						notices: [],
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW5: claims off. createWithSessionId withdraws when another session names its id after its write. Right after the
	// creation's write, another store writes the same bytes again (the tag moves, the bytes stay) and saves a transcript
	// under the session's artifacts key, then another launch's session naming the id appears. The cleanup deletes only
	// the revision the creation's insert left: the row and the artifact stay. In the control the other store saves the
	// artifact alone (the row stays the creation's), and the cleanup deletes the row and the artifact.
	describe.skipIf(!url)(`MW5 the creation cleanup after a republish (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}5 ${adapter}: ${control ? "no other write of the row, the cleanup removes it and its artifact" : "a peer's republish of the same bytes and its artifact stay"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const writer = await db.open({ claims: false });
				const previous = defaultSessionStorage();
				setDefaultSessionStorage(store);
				try {
					const id = `01a1f800-0000-7000-8000-${(control ? "c5" : "e5").padStart(12, "0")}`;
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const sessionDir = db.dir.join("sessions", "project");
					const other = path.join(sessionDir, `2026-12-05T00-00-00-001Z_${id}.jsonl`);
					const barrier: { artifact?: string; tagMoved?: boolean | "no revision read"; error?: unknown } = {};
					const seen = onCreation(store, id, other, async (file, text) => {
						try {
							if (!control) {
								// The base store compares no revision; a store that does must show the tag moved: two
								// present revisions of the same size with different tags.
								const before = await writer.readStoredRevision?.(file);
								await writer.refresh({ paths: [file] });
								await writer.writeText(file, text);
								await writer.drain();
								const after = await writer.readStoredRevision?.(file);
								barrier.tagMoved = !writer.comparesTags
									? "no revision read"
									: before !== undefined &&
										after !== undefined &&
										before !== "absent" &&
										after !== "absent" &&
										before.size === after.size &&
										before.tag !== after.tag;
							}
							barrier.artifact = path.join(file.slice(0, -".jsonl".length), "peer-subagent.jsonl");
							await writer.writeText(
								barrier.artifact,
								transcript(Bun.randomUUIDv7(), "the peer's subagent", cwd),
							);
							await writer.drain();
							await writer.writeText(other, transcript(id, "another launch's session", cwd));
							await writer.drain();
						} catch (error) {
							barrier.error = error;
						}
					});
					const creation = await SessionManager.createWithSessionId(cwd, sessionDir, id, async () => false);
					if (creation.status === "created") await creation.manager.close();
					const { created, text } = seen;
					if (
						created === undefined ||
						text === undefined ||
						barrier.error !== undefined ||
						barrier.tagMoved === false
					) {
						throw new Error(
							`UNKNOWN: the barrier did not run as planned (created: ${created}, tag moved: ${barrier.tagMoved}, error: ${String(barrier.error)})`,
						);
					}
					const kept = await db.row(created);
					const artifact = barrier.artifact === undefined ? undefined : await db.row(barrier.artifact);
					const result = {
						status: creation.status,
						row:
							kept === undefined
								? "absent"
								: kept.content === text
									? "kept, the same bytes"
									: "kept, other bytes",
						artifact:
							barrier.artifact === undefined ? "none written" : artifact === undefined ? "absent" : "kept",
						other: (await db.row(other)) === undefined ? "absent" : "kept",
					};
					console.log("MW5", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual(
						control
							? { status: "owned-elsewhere", row: "absent", artifact: "absent", other: "kept" }
							: { status: "owned-elsewhere", row: "kept, the same bytes", artifact: "kept", other: "kept" },
					);
				} finally {
					setDefaultSessionStorage(previous);
				}
			}, 120_000);
		}
	});

	// Guards, which pass on the base: what the rows above must not break.
	// MWG2: a store that claims. After the manager's own turn lands, another store appends a turn (the length and the
	// tag move). The manager's next turn is refused at the size the append left, read back and stored after the other
	// store's turn, in the journal: nothing moves. In the control no other store writes. (A store that claims nothing
	// leaves the journal for a sibling instead: its appends state no size, so it does not write on over the turn.)
	describe.skipIf(!url)(`MWG2 a peer's append after an own write (${adapter})`, () => {
		for (const { control, row } of [
			{ control: false, row: "MWG" },
			{ control: true, row: "MWGctl" },
		] as const) {
			it(`${row}2 ${adapter}: ${control ? "no other write, the next turn lands" : "the peer's turn and both own turns stay in the journal"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const { file } = await seed(db, writer, db.dir.path());
				const store = await db.open({ lease: STILL });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				await manager.claimOpenedSession();
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				try {
					manager.appendMessage(userTurn("mine: the first own turn"));
					const first = await outcome(manager.flush());
					if (!control) await appendAsOlderBuild(db, file, "peer-turn-1", "the other store's turn");
					manager.appendMessage(userTurn("mine: the second own turn"));
					const second = await outcome(manager.flush());
					const at = manager.getSessionFile();
					const close = await outcome(manager.close());
					const journal = (await db.row(file))?.content ?? "";
					const result = {
						first,
						second,
						close,
						at: at === file ? "the journal" : "a sibling",
						notices: notices.map(notice => String(notice.reason)),
						journal: ["mine: the first own turn", "the other store's turn", "mine: the second own turn"].map(
							text => journal.split(text).length - 1,
						),
					};
					console.log("MWG2", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						first: "ok",
						second: "ok",
						close: "ok",
						at: "the journal",
						notices: [],
						journal: [1, control ? 0 : 1, 1],
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// MW6 and MW6r: claims off. An owner holds a pin of the row: in MW6r from the revision it read (`pinRevision`, as
	// a load adopts it), in MW6 from its own write (on SQL member 1 no pin stays after a landed write, so MW6 passes
	// there; it guards the pin each landed write leaves now). Before member 1 a store has no pins, and both pass. On
	// member 1 MWctl6r fails too: the create-only write sends the read's pin, and after the delete lands it is refused.
	// Its delete of the path hides the row from the store's listing at
	// once, and the backend's delete waits (a wrapper of the delete statement). Meanwhile the owner queues a create-only
	// write (`expectedSize: null`) of the path, which the listing lets through. The delete then fails before it removes
	// anything: the queued create-only write meets the row, and is refused there; the row stays. In the control the
	// delete lands, and the create-only write writes the path.
	describe.skipIf(!url)(`MW6 a create-only write queued behind a delete that fails (${adapter})`, () => {
		for (const [pinFrom, suffix] of [
			["write", ""],
			["read", "r"],
		] as const)
			for (const { control, row } of CASES) {
				it(`${row}6${suffix} ${adapter}: ${control ? "the delete lands, the create-only write lands" : "the delete fails, the create-only write is refused and the row stays"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const file = db.dir.join("sessions", "project", "existing.jsonl");
					const faults = newFaults();
					const entered = Promise.withResolvers<void>();
					const resume = Promise.withResolvers<void>();
					let armed = false;
					faults.beforeStatement = async (query, values) => {
						if (!armed || !/\bDELETE\b/i.test(query) || !values?.includes(file)) return;
						armed = false;
						entered.resolve();
						await resume.promise;
						if (!control) throw new Error("the delete is refused before it removes a row");
					};
					const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
					const owner = {};
					const id = Bun.randomUUIDv7();
					const original = transcript(id, SEED_TURN, db.dir.path());
					const replacement = transcript(id, PEER_TURN, db.dir.path());
					await store.writeTextAtomic(file, original, {
						expectedSize: null,
						...(pinFrom === "write" ? { pinOwner: owner } : {}),
					});
					await store.drain();
					// A store before SQL member 1 has no pins: there the owner holds none, and the create-only write stays one.
					if (pinFrom === "read" && store.readStoredRevision && store.pinRevision) {
						const revision = await store.readStoredRevision(file);
						if (revision === "absent") throw new Error("UNKNOWN: the owner read no row");
						store.pinRevision(file, revision, owner);
					}
					const pinned = store.holdsPin?.(file, owner) ?? "no pins";
					if (pinFrom === "read" && pinned === false) throw new Error("UNKNOWN: the read left no pin");
					armed = true;
					const unlink = outcome(store.unlink(file));
					let hidden: boolean;
					try {
						await entered.promise;
						hidden = !store.existsSync(file);
						store.writeTextSync(file, replacement, { expectedSize: null, pinOwner: owner });
					} finally {
						resume.resolve();
					}
					const removed = await unlink;
					const queued = await outcome(store.drain(file));
					const stored = (await db.row(file))?.content;
					const result = {
						pinned,
						hidden,
						removed: removed === "ok" ? "ok" : "refused",
						queued: queued === "ok" ? "ok" : "refused",
						row:
							stored === original
								? "the original"
								: stored === replacement
									? "the create-only write's"
									: "other",
					};
					console.log("MW6", JSON.stringify({ adapter, pinFrom, control, result }));
					expect(result).toEqual({
						pinned: result.pinned,
						hidden: true,
						removed: control ? "ok" : "refused",
						queued: control ? "ok" : "refused",
						row: control ? "the create-only write's" : "the original",
					});
				}, 120_000);
			}
	});

	// MWG6: an owner's create-only write (`expectedSize: null`) is refused where a row is, also after the owner's own
	// write left it a pin of that row: the write's base stays create-only, so the database refuses it, and the row
	// stays. In the control the owner's create-only write of a path with no row lands. A guard: on the base no pin is
	// left after the owner's write, and the listing refuses the write.
	describe.skipIf(!url)(`MWG6 a create-only write after an own write (${adapter})`, () => {
		for (const { control, row } of [
			{ control: false, row: "MWG" },
			{ control: true, row: "MWGctl" },
		] as const) {
			it(`${row}6 ${adapter}: ${control ? "a path with no row, the create-only write lands" : "the owner's own row, the create-only write is refused"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const owner = {};
				const id = Bun.randomUUIDv7();
				const file = db.dir.join("sessions", "project", "existing.jsonl");
				const target = control ? db.dir.join("sessions", "project", "fresh.jsonl") : file;
				await store.writeTextAtomic(file, transcript(id, SEED_TURN, db.dir.path()), {
					expectedSize: null,
					pinOwner: owner,
				});
				const own = (await db.row(file))?.content;
				const create = await outcome(
					store.writeTextAtomic(target, transcript(id, PEER_TURN, db.dir.path()), {
						expectedSize: null,
						pinOwner: owner,
					}),
				);
				const result = {
					create: create === "ok" ? "ok" : /conflict|changed|refused|exists/i.test(create) ? "refused" : create,
					own: (await db.row(file))?.content === own ? "the owner's first write" : "other",
					target: (await db.row(target))?.content.includes(PEER_TURN) ? "the create-only write's" : "other",
				};
				console.log("MWG6", JSON.stringify({ adapter, control, result }));
				expect(result).toEqual(
					control
						? { create: "ok", own: "the owner's first write", target: "the create-only write's" }
						: { create: "refused", own: "the owner's first write", target: "other" },
				);
			}, 120_000);
		}
	});

	// MW2d: claims off. After the manager's own turn lands, another store sets the row's title: its stored bytes stay,
	// its tag moves. The manager's next whole write (`rewriteEntries`) is refused for its pin at the size the pin names,
	// and the session goes on in a sibling: the journal keeps the other store's title and the manager's turn. The same
	// stored bytes do not make the row as the manager left it while its title differs. In the control no other store
	// writes, and the rewrite lands in the journal.
	describe.skipIf(!url)(`MW2d the rewrite after an own write and a peer's title (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}2d ${adapter}: ${control ? "no other write, the rewrite lands in the journal" : "the peer's title stays, the session moves to a sibling"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const { file } = await seed(db, writer, db.dir.path());
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				try {
					const own = "mine: the manager's own turn";
					manager.appendMessage(userTurn(own));
					const flush = await outcome(manager.flush());
					const before = (await db.row(file))!;
					if (!control) {
						await writer.refresh({ paths: [file] });
						await writer.updateSessionTitle(file, {
							title: PEER_TITLE,
							source: "user",
							updatedAt: "2026-12-31T00:00:09.000Z",
						});
						await writer.drain();
						const titled = await db.row(file);
						if (titled?.title !== PEER_TITLE || titled.content !== before.content) {
							throw new Error(`UNKNOWN: the peer's title did not land alone (title ${titled?.title})`);
						}
					}
					const rewrite = await outcome(manager.rewriteEntries());
					const at = manager.getSessionFile();
					const close = await outcome(manager.close());
					const journal = await db.row(file);
					const result = {
						flush,
						rewrite,
						close,
						at: at === file ? "the journal" : "a sibling",
						title: journal?.title === PEER_TITLE ? "the peer's" : "other",
						journalHoldsTurn: journal?.content.includes(own) ?? false,
						notices: notices.map(notice => String(notice.reason)),
					};
					console.log("MW2d", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						flush: "ok",
						rewrite: "ok",
						close: "ok",
						at: control ? "the journal" : "a sibling",
						title: control ? "other" : "the peer's",
						journalHoldsTurn: true,
						notices: control ? [] : ["replaced"],
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});
}

// MWT, MySQL: the owner's first write is a title update (it holds no pin, so the update compares no tag) whose
// `COMMIT` ran and whose answer then came as a deadlock (a fault the client injects after the commit). That answer is
// no commit proof, so the store settles the request by its id at once: its receipt is `done`, and the update answers
// replayed with no second attempt and no read of the row's title in place of its own result. The owner held no pin,
// so the replayed title installs none, and the owner's next write is compared by its size alone: it lands with no
// other writer, and after another store's equal-length rewrite too.
const mysql = LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
describe.skipIf(!mysql?.url)("MWT the title update run again after its commit (mysql)", () => {
	for (const { control, row } of CASES) {
		it(`${row}T mysql: ${control ? "no other write, the owner's next write lands" : "after a peer's equal-length rewrite, the owner's next write lands too (no pin)"}`, async () => {
			await using db = await openLeaseDb("mysql", mysql!.url!);
			const writer = await db.open({ claims: false });
			const { file } = await seed(db, writer, db.dir.path());
			const faults = newFaults();
			const store = await db.open({ claims: false, wrap: client => faultyClient(client, faults) });
			const owner = {};
			await store.refresh({ paths: [file] });
			const line = (id: string, text: string) =>
				`${JSON.stringify({ type: "message", id, parentId: "m1", timestamp: "2026-12-05T00:00:09.000Z", message: userTurn(text) })}\n`;
			faults.conflictAfterCommitOf = file;
			const title = await outcome(
				store.updateSessionTitle(
					file,
					{ title: "mine: a title set once", source: "user", updatedAt: "2026-12-05T00:00:10.000Z" },
					{ pinOwner: owner },
				),
			);
			await store.drain().catch(() => undefined);
			if (faults.injected !== 1)
				throw new Error(`UNKNOWN: no title attempt committed before the injected deadlock (${faults.injected})`);
			// The settle read the receipt, and no second attempt of the update went: a `COMMIT` answer that is no commit
			// proof is settled by the request's id, and the request is never sent again.
			if (faults.receiptReads < 1 || faults.titleUpdates !== 0)
				throw new Error(
					`UNKNOWN: after the injected deadlock the store read ${faults.receiptReads} receipts and sent ${faults.titleUpdates} title updates`,
				);
			// The title as the update left it, before any later whole write sets the row's title columns again.
			const titleStored = (await db.row(file))?.title;
			const peer = control ? undefined : await peerRewrite(db, writer, file);
			const current = (await db.row(file))!;
			const next = `${current.content}${line("own00002", "mine: the owner's next write")}`;
			await store.refresh({ paths: [file] });
			const write = await (async () => {
				await store.writeTextAtomic(file, next, { expectedSize: current.byteLen, pinOwner: owner });
				await store.drain();
			})().then(
				() => "ok",
				(error: unknown) => (error instanceof SessionWriteConflictError ? "refused" : String(error)),
			);
			const stored = await db.row(file);
			const result = {
				title,
				titleStored,
				write,
				row: stored?.content === next ? "the owner's next write" : held(stored, peer),
			};
			console.log("MWT", JSON.stringify({ control, result }));
			// The owner held no pin before the title, so its replayed outcome installs none, and the owner's next write
			// is compared by its size alone: it lands after the peer's equal-length rewrite too (no request outcome gives
			// the owner overwrite authority it did not hold before). Before receipts, the title's second attempt read
			// the row back instead, through a fallback that answered success from the row's title when the update
			// changed no row; the store has no such fallback now.
			expect(result).toEqual({
				title: "ok",
				titleStored: "mine: a title set once",
				write: "ok",
				row: "the owner's next write",
			});
		}, 120_000);
	}
});

// MW4l, SQLite: a session's close is refused during an outage and holds its last turn; another store rewrites the row
// at the same length, and the next send moves the session to a sibling. In the row, another session's row appears at
// the sibling right before the store's claim read of it, so the store marks the claim lost, and is then deleted. The
// released manager gives up the lost claim at its next send and takes the sibling's claim again: the held turn is
// stored there, the hold ends, and the other store's row stays exact. In the control nothing meets the claim.
const sqlite = LEASE_BACKENDS.find(backend => backend.adapter === "sqlite");
/** `client` with `hook` run before each statement, in and out of transactions. */
function hookedClient(
	client: SqlSessionStorageClient,
	hook: (query: string, values: unknown[] | undefined) => Promise<void>,
): SqlSessionStorageClient {
	const guarded = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await hook(query, Array.isArray(values) ? values : undefined);
			return executor.unsafe(query, values);
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		...client,
		options: client.options,
		unsafe: guarded(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(guarded(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve
			? {
					async reserve() {
						const connection = await reserve();
						return {
							unsafe: guarded(connection).unsafe,
							release: () => connection.release(),
							close: () => connection.close(),
						};
					},
				}
			: {}),
	};
}
describe.skipIf(!sqlite)("MW4l the held send after the sibling's claim is lost (sqlite)", () => {
	for (const { control, row } of CASES) {
		it(`${row}4l sqlite: ${control ? "nothing meets the claim" : "the claim is lost, then the row goes"}, the held turn is stored`, async () => {
			await using db = await openLeaseDb("sqlite", sqlite!.url ?? "sqlite");
			const writer = await db.open({ claims: false });
			const rawDb = new Database(db.dir.join("sessions.db"));
			const cwd = db.dir.join("project");
			fs.mkdirSync(cwd, { recursive: true });
			const { file } = await seed(db, writer, cwd);
			const faults = newFaults();
			let sibling: string | undefined;
			let tookSibling = false;
			const store = await db.open({
				claims: true,
				wrap: client =>
					hookedClient(faultyClient(client, faults), async (query, values) => {
						const target = sibling;
						if (control || tookSibling || !target || !/^\s*SELECT\b/i.test(query) || !values?.includes(target))
							return;
						tookSibling = true;
						const body = transcript(Bun.randomUUIDv7(), "another session's short-lived row", cwd);
						rawDb.run(`INSERT INTO ${db.table} (path, content, byte_len, mtime_ms) VALUES (?, ?, ?, ?)`, [
							target,
							body,
							Buffer.byteLength(body),
							Date.now(),
						]);
					}),
			});
			const child = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
			await child.claimOpenedSession();
			const heldTurn = "mine: the turn whose only copy is in memory";
			try {
				child.appendMessage(userTurn("mine: confirmed before the outage"));
				const flush = await outcome(child.flush());
				faults.down = true;
				child.appendMessage(userTurn(heldTurn));
				await store.drain().catch(() => undefined);
				child.seal({});
				const close = await outcome(child.close());
				if (!child.holdsTranscript() || close === "ok") {
					throw new Error(`UNKNOWN: the close was not refused into a hold (close: ${close})`);
				}
				faults.down = false;
				const peer = await peerRewrite(db, writer, file);
				let siblingId: string | undefined;
				const claim = store.claimSession!.bind(store);
				Object.defineProperty(store, "claimSession", {
					configurable: true,
					value: (...args: Parameters<NonNullable<SessionStorage["claimSession"]>>) => {
						if (args[1] !== file && path.dirname(args[1]) === path.dirname(file)) {
							sibling = args[1];
							siblingId = args[0];
						}
						return claim(...args);
					},
				});
				const first = await parentWrite(db, cwd, store);
				const at = child.getSessionFile()!;
				const afterFirst = {
					moved: at !== file,
					lost: control ? false : store.sessionClaimLost?.(siblingId!) === true,
				};
				if (!control && !tookSibling) throw new Error("UNKNOWN: no claim read of the sibling met the other row");
				if (!control) rawDb.run(`DELETE FROM ${db.table} WHERE path = ?`, [at]);
				const second = await parentWrite(db, cwd, store);
				const third = await parentWrite(db, cwd, store);
				const latest = child.getSessionFile()!;
				const result = {
					flush,
					first,
					second,
					third,
					afterFirst,
					holds: child.holdsTranscript(),
					stored: (await db.row(latest))?.content.includes(heldTurn) ?? false,
					sourceExact: (await db.row(file))?.content === peer,
				};
				console.log("MW4l", JSON.stringify({ control, result }));
				expect(result).toEqual({
					flush: "ok",
					first: "ok",
					second: "ok",
					third: "ok",
					afterFirst: { moved: true, lost: !control },
					holds: false,
					stored: true,
					sourceExact: true,
				});
			} finally {
				faults.down = false;
				rawDb.close();
			}
		}, 120_000);
	}
});
