/**
 * A subagent transcript (`<parent stem>/Worker.jsonl`) is written under its parent's lease. Once that lease is lost it
 * writes nothing more at its own key: it follows the parent, and the follow publishes its entries where the parent goes
 * on, or beside the parent when the parent does not go on in this process. `ensureOnDisk()` and `flush()` cover those
 * writes: each resolves only once the entry is durable, and rejects with the failure when it did not land. Neither
 * resolves while the entry is neither durable nor refused.
 *
 * Each row appends one entry to the child, then calls `ensureOnDisk()`, then `flush()`. On PostgreSQL and MySQL another
 * store takes the parent's lease over, so the store's lease fence refuses the child's writes at its own key; the child
 * notices the loss first, or its own write finds it, or only the fence's refusal tells it. With every write of the
 * child refused, both calls reject and no store key holds the entry. With the store taking every write while the child
 * follows, `ensureOnDisk()` resolves only once the follow has published; under the fence, the entry is stored where the
 * follow lands (under the parent's sibling when the parent moved off, or beside the parent) and nowhere under the lost
 * lease. The control loses nothing. When the parent's copy of the child into the sibling it goes on in fails, the copy
 * leaves an empty journal marked uncopied where the follow lands: the follow takes that journal for the parent's own
 * pending copy of this transcript, publishes there, and the next write and `close()` land there too. SQLite always (its
 * lease is an OS lock, which one process cannot contend, so the fence rows skip there); PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionLeaseId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const MARK = "the child's entry while its parent's lease is lost";
const SECOND = "the child's next entry after the follow";
const REFUSAL = "Cannot write the child's replacement transcript";
const COPY_FAILURE = "a transient store failure of the parent's copy of the child";

/**
 * How the child learns that its parent's lease is lost: `noticed`, it asks whether its transcript is owned elsewhere
 * before the append; `found`, its own write asks the store; `fence`, only the store's refusal of its write tells it;
 * `none`, nothing is lost.
 */
type Signal = "noticed" | "found" | "fence" | "none";

/**
 * What the store does with the child's writes: `refused`, every write at any key but the parent's fails; `fenced`,
 * another store holds the parent's lease, so the fence refuses the writes under it; `taken`, the store takes them all.
 */
type Writes = "refused" | "fenced" | "taken";

interface Case {
	name: string;
	signal: Signal;
	writes: Writes;
	/** The parent's copy of the child into the sibling it goes on in fails once (`copyTranscriptTree`). */
	copyFails?: boolean;
}

const CASES: Case[] = [
	{ name: "rejects both calls and stores nothing when no write can land", signal: "noticed", writes: "refused" },
	{ name: "stores it where the follow lands before ensureOnDisk resolves", signal: "noticed", writes: "fenced" },
	{ name: "stores it where the follow lands when its own write finds the loss", signal: "found", writes: "fenced" },
	{ name: "stores it where the follow lands when only the fence refuses it", signal: "fence", writes: "fenced" },
	{ name: "resolves ensureOnDisk only once the follow has published", signal: "noticed", writes: "taken" },
	{ name: "stores the entry when no lease is lost (control)", signal: "none", writes: "taken" },
	{
		name: "stores it, and the next entry, where the follow lands when the parent's copy of the child failed",
		signal: "found",
		writes: "fenced",
		copyFails: true,
	},
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent transcript that follows its parent (${adapter})`, () => {
		for (const { name, signal, writes, copyFails = false } of CASES) {
			// Another store's lease needs a lease row: SQLite's lease is an OS lock, which one process cannot contend.
			it.skipIf(writes === "fenced" && adapter === "sqlite")(name, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const storage = await db.open({ lease: STILL });
				const cwd = db.dir.path();
				const parent = SessionManager.create(cwd, db.dir.join("source"), storage, { suppressBreadcrumb: true });
				scope.defer(async () => {
					await parent.close().catch(() => undefined);
				});
				parent.appendMessage(userTurn("the parent's turn"));
				await parent.ensureOnDisk();
				const root = parent.getSessionFile();
				if (!root) throw new Error("Expected the parent's journal");
				const rootId = parent.getSessionId();
				const childFile = path.join(root.slice(0, -".jsonl".length), "Worker.jsonl");
				expect(sessionLeaseId(childFile)).toBe(rootId);
				await storage.writeText(childFile, transcript("worker", "the child's earlier turn", cwd));
				await storage.drain();
				const child = await SessionManager.open(childFile, undefined, storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				scope.defer(async () => {
					await child.close().catch(() => undefined);
				});
				await child.claimOpenedSession();

				if (writes === "fenced") {
					// Another store takes the parent's lease over once it aged past its expiry: the fence of this store
					// refuses every write under it from then on.
					const peer = await db.open({ lease: STILL });
					await db.ageLease(rootId, STILL.expiryMs + 30_000);
					const release = await peer.acquireSessionClaim?.(rootId, root);
					if (!release) throw new Error("Expected the other store to take the parent's lease over");
					scope.defer(release);
				}
				let claimChecks = 0;
				let refusals = 0;
				const claimLost = storage.sessionClaimLost?.bind(storage);
				const losses = spyOn(storage, "sessionClaimLost").mockImplementation(id => {
					if ((signal === "noticed" || signal === "found") && id === rootId) {
						claimChecks++;
						return true;
					}
					return claimLost?.(id) === true;
				});
				const refuse = (file: string) => {
					if (writes === "refused" && file !== root && file.endsWith(".jsonl")) {
						refusals++;
						throw new Error(REFUSAL);
					}
				};
				const writeSync = storage.writeLinesSync.bind(storage);
				const syncWrites = spyOn(storage, "writeLinesSync").mockImplementation((file, lines, options) => {
					refuse(file);
					return writeSync(file, lines, options);
				});
				let copyFailures = 0;
				const writeAtomic = storage.writeLinesAtomic.bind(storage);
				const atomicWrites = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					refuse(file);
					// The parent's copy of the child into the sibling's tree, once: a new journal named as the child's is,
					// under another stem. The copy then marks it uncopied with an empty journal (`markUncopiedJournals`).
					if (
						copyFails &&
						copyFailures === 0 &&
						file !== childFile &&
						path.basename(file) === path.basename(childFile) &&
						options?.expectedSize === null
					) {
						copyFailures++;
						throw new Error(COPY_FAILURE);
					}
					await writeAtomic(file, lines, options);
				});
				const openWriter = storage.openWriter.bind(storage);
				const writers = spyOn(storage, "openWriter").mockImplementation((file, options) => {
					refuse(file);
					return openWriter(file, options);
				});
				scope.defer(() => {
					writers.mockRestore();
					atomicWrites.mockRestore();
					syncWrites.mockRestore();
					losses.mockRestore();
				});
				/** The store keys whose transcript holds `mark`. */
				const storedAt = async (mark = MARK) => {
					const keys = await db.paths();
					const rows = await Promise.all(keys.map(key => db.row(key)));
					return keys.filter((_, index) => rows[index]?.content.includes(mark));
				};

				// The child learns of the loss as a write would, and starts following its parent.
				if (signal === "noticed") child.isOwnedElsewhere();
				child.appendMessage(userTurn(MARK));
				const ensured = await child.ensureOnDisk().then(
					() => "resolved",
					(error: Error) => error.message,
				);
				const atEnsure = child.getSessionFile();
				const storedAtEnsure = await storedAt();
				const flushed = await child.flush().then(
					() => "resolved",
					(error: Error) => error.message,
				);
				const stored = await storedAt();

				const signals = {
					lossSignalled: claimChecks > 0,
					refusalSeen: refusals > 0,
					copyFailed: copyFailures > 0,
				};
				expect(signals).toEqual({
					lossSignalled: signal === "noticed" || signal === "found",
					refusalSeen: writes === "refused",
					copyFailed: copyFails,
				});
				// If a row below fails with `ensured` "resolved" and the entry stored nowhere, or only at the child's own
				// key, when ensureOnDisk resolved, ensureOnDisk returned while the entry was neither durable where the
				// follow publishes it nor refused.
				if (writes === "refused") {
					expect({ ensured, flushed, stored }).toEqual({ ensured: REFUSAL, flushed: REFUSAL, stored: [] });
				} else if (signal === "none") {
					expect({ ensured, flushed, stored }).toEqual({
						ensured: "resolved",
						flushed: "resolved",
						stored: [childFile],
					});
				} else {
					const fork = atEnsure ?? "";
					expect({
						ensured,
						followed: fork !== childFile,
						storedAtEnsure: storedAtEnsure.includes(fork),
						flushed,
						// Under a fenced lease the child's own key holds nothing: the fence refused the entry there.
						storedAt: writes === "fenced" ? stored : [fork],
					}).toEqual({
						ensured: "resolved",
						followed: true,
						storedAtEnsure: true,
						flushed: "resolved",
						storedAt: [fork],
					});
					if (copyFails) {
						// If this fails with `ensured` naming a journal that does not hold this child, the follow took the
						// empty journal the failed copy marked for a foreign one, and refused every later write.
						child.appendMessage(userTurn(SECOND));
						const secondEnsured = await child.ensureOnDisk().then(
							() => "resolved",
							(error: Error) => error.message,
						);
						const closed = await child.close().then(
							() => "resolved",
							(error: Error) => error.message,
						);
						expect({
							secondEnsured,
							closed,
							file: child.getSessionFile(),
							first: await storedAt(MARK),
							second: await storedAt(SECOND),
						}).toEqual({
							secondEnsured: "resolved",
							closed: "resolved",
							file: fork,
							first: [fork],
							second: [fork],
						});
					}
				}
			});
		}
	});
}
