/**
 * A write under a claim whose statement is still running when the write comes: the statement waits behind another
 * transaction's lock of the session's lease row, up to the claim's own bound. The write waits for that statement no
 * longer than the end of the write's own lease wait (one lease expiry after the write's start, or the bound
 * `boundLeaseWait` sets, counted as an absolute time), also when that bound is set while the write already waits, and
 * is then refused as a lease check that timed out, changing nothing; the statement goes on within its own bound and
 * takes the row once the lock ends, and a later write runs. The wait counts from the write's start, so a write queued
 * behind one that waits is not held past its own end either, also when that bound is on a path only the queued write
 * writes (a file under no session's lease too), or the write ahead waits for the claim of a path the queued one does
 * not write. A write's end is the earliest of its paths' bounds, also of two paths under one session's lease, and a
 * bound the write has read stays its bound once it is cleared, also one it read while queued. A write waits no longer
 * for a statement it starts, also when that statement's read of the session's head, which no lock bound limits, is
 * held; only a write whose end passed before it starts the statement has no wait left, makes no lock wait, and waits
 * for the statement. A statement that answers within the write's end is waited for, and the write runs. Each write is
 * an atomic rewrite, as `SessionManager` sends refused entries again, unless the case says otherwise.
 *
 * Past its end, a write that has not begun to commit is refused while a claim statement of its store still runs,
 * whatever the write waits for then: on PostgreSQL the statement holds its pool connection while it waits, and with a
 * pool of one connection the write's reads (a delete's refresh, the load of the size of a session its store has not
 * loaded, the blobs an append stores), its transaction, a write queued ahead of it, or a read queued ahead of it (a
 * rename of a path onto itself, which writes nothing and has no wait of its own), would wait until the statement's own
 * bound ends. That holds for a write of a session this store holds no claim of too, and such a write, once refused,
 * stores nothing when the connection comes free. A write's own check keeps its outcome, in its order of the claims: a
 * lost claim refuses the write, and a statement's failure fails it. A streamed rewrite whose claim statement failed
 * before it staged anything checks no claim again to clean up, a lease check that timed out refuses before the write's
 * commit is sent, and nothing reads back whether such a write landed. A write whose commit was sent, and whose answer
 * did not come, is still read back: by the store, and by `SessionManager` when the store's read failed.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	type LeaseDb,
	type LeaseRow,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	type GatedClient,
	gatedClient,
	rejection,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// How much later than its bound a refused write may end on a loaded machine: well under the claim statement's own
// bound (5 s, the store's default), which a write that joins the statement without a bound waits for, and under the
// part of the bound spent before the write comes in the case that spends it, which a countdown restarted when the
// write comes would add.
const SLACK_MS = 750;
// How long the control's lock keeps the claim statement waiting: well within the control write's bound.
const HOLD_MS = 500;
// How long a write is given to reach its wait for the claim statement, which reads nothing on the way.
const JOIN_MS = 200;
// A bound set while a write already waits for the claim statement, from when it is set.
const LATER_BOUND_MS = 1_000;

const CASES = [
	{ name: "is refused at once when its bound has passed", boundMs: 0, comesAfterMs: 0, holdMs: undefined },
	{ name: "is refused once its bound of 1000 ms passes", boundMs: 1_000, comesAfterMs: 0, holdMs: undefined },
	{
		name: "coming 1000 ms into its bound of 1500 ms, is refused once that bound passes",
		boundMs: 1_500,
		comesAfterMs: 1_000,
		holdMs: undefined,
	},
	{
		name: "control: waits for a statement that answers within its bound, and runs",
		boundMs: 3_000,
		comesAfterMs: 0,
		holdMs: HOLD_MS,
	},
] as const;

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
// The bound of a write on a pool of one connection, from the moment the claim statement waits for the lock.
const ONE_CONNECTION_BOUND_MS = 1_000;
// What a connection that the test ends after a commit, before its answer, says.
const UNANSWERED = "injected: the connection ended before the answer to COMMIT came";

function sessionPath(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/**
 * A session that another store held and wrote, its user turn `former` and then `filler`, whose lease row went stale: a
 * claim of it takes that row.
 */
async function staleSession(db: LeaseDb, filler = ""): Promise<{ id: string; session: string; stale: LeaseRow }> {
	const id = crypto.randomUUID();
	const session = sessionPath(db, id);
	const former = await db.open({ lease: STILL });
	expect(await former.acquireSessionClaim?.(id, session)).toBeFunction();
	await former.writeText(session, transcript(id, `former${filler}`));
	await former.drain();
	await db.ageLease(id, STILL.expiryMs * 2);
	const [stale] = await db.leases(id);
	if (!stale) throw new Error("the former store left no lease row");
	return { id, session, stale };
}

/** Lock `id`'s lease row in a transaction of another connection; the function it gives ends that lock, once. */
async function lockedRow(db: LeaseDb, id: string): Promise<() => Promise<void>> {
	let unlock: (() => Promise<void>) | undefined = await db.lockLeaseRow(id, 5_000);
	return () => {
		const held = unlock;
		unlock = undefined;
		return held?.() ?? Promise.resolve();
	};
}

/** What `promise` rejected with, or `undefined` once it resolves. */
function outcomeOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(err: unknown) => err,
	);
}

/** A session that another store holds, fresh, and wrote, its user turn `source`: a claim of it is refused. */
async function heldSession(db: LeaseDb): Promise<{ id: string; session: string }> {
	const id = crypto.randomUUID();
	const session = sessionPath(db, id);
	const holder = await db.open({ lease: STILL });
	expect(await holder.acquireSessionClaim?.(id, session)).toBeFunction();
	await holder.writeText(session, transcript(id, "source"));
	await holder.drain();
	return { id, session };
}

/** How a write that `outcome` settles ended, counted from `boundAt`, when its bound of {@link LATER_BOUND_MS} was set. */
async function endedAfterBound(outcome: Promise<unknown>, boundAt: number) {
	const err = await outcome;
	const endedMs = performance.now() - boundAt;
	return {
		refused: err instanceof Error ? err.name : err,
		stillRunning: err instanceof Error && /still being made/.test(err.message),
		inBound: endedMs >= LATER_BOUND_MS - 50 && endedMs < LATER_BOUND_MS + SLACK_MS,
	};
}

/**
 * Send a rewrite of `session` with no bound set; once it waits for the claim statement, set a bound of
 * {@link LATER_BOUND_MS} and send a second rewrite, which waits behind the first. How each ended, counted from when the
 * bound was set.
 */
async function aheadAndQueued(store: SqlSessionStorage, id: string, session: string) {
	const ahead = outcomeOf(store.writeTextAtomic(session, transcript(id, "ahead")));
	await Bun.sleep(JOIN_MS);
	const boundAt = performance.now();
	store.boundLeaseWait?.(session, boundAt + LATER_BOUND_MS);
	const queued = outcomeOf(store.writeTextAtomic(session, transcript(id, "queued")));
	const [first, second] = await Promise.all([endedAfterBound(ahead, boundAt), endedAfterBound(queued, boundAt)]);
	return { ahead: first, queued: second };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a write under a claim whose statement waits for a lock (${adapter})`, () => {
		for (const { name, boundMs, comesAfterMs, holdMs } of CASES) {
			it(
				name,
				async () => {
					// If this regresses, a write joins the statement that the claim started and waits until that statement's
					// own bound ends, past the bound its session set for the write's lease wait.
					await using db = await openLeaseDb(adapter, url ?? "");
					const { id, session, stale } = await staleSession(db);
					const store = await db.open({ lease: STILL });
					// A transaction of another connection locks the stale row, so the claim statement waits for it.
					const unlock = await lockedRow(db, id);
					let release: (() => void) | null | undefined;
					let unlocking: Promise<void> | undefined;
					try {
						// The claim starts its statement now.
						release = store.claimSession?.(id, session);
						expect(release).toBeFunction();
						const startedAt = performance.now();
						if (holdMs !== undefined) unlocking = Bun.sleep(holdMs).then(unlock);
						store.boundLeaseWait?.(session, startedAt + boundMs);
						if (comesAfterMs > 0) await Bun.sleep(comesAfterMs);
						const outcome = await outcomeOf(store.writeTextAtomic(session, transcript(id, "write")));
						const endedMs = performance.now() - startedAt;
						if (holdMs !== undefined) {
							expect({
								refused: outcome instanceof Error ? outcome.name : outcome,
								waitedForStatement: endedMs >= holdMs - 50 && endedMs < boundMs,
								content: (await db.row(session))?.content,
							}).toEqual({ refused: undefined, waitedForStatement: true, content: transcript(id, "write") });
							return;
						}
						// The write is refused by its bound alone, while the statement still waits: the row keeps the former
						// transcript and the stale lease, and the claim is not lost.
						expect({
							refused: outcome instanceof Error ? outcome.name : outcome,
							stillRunning: outcome instanceof Error && /still being made/.test(outcome.message),
							inBound: endedMs >= boundMs - 50 && endedMs < boundMs + SLACK_MS,
							content: (await db.row(session))?.content,
							holder: (await db.leases(id))[0]?.holder,
							lost: store.sessionClaimLost?.(id),
						}).toEqual({
							refused: SessionLeaseFenceTimeoutError.name,
							stillRunning: true,
							inBound: true,
							content: transcript(id, "former"),
							holder: stale.holder,
							lost: false,
						});
						// The statement goes on: once the lock ends, it takes the stale row before any later write comes, and
						// the next write runs under the claim.
						await unlock();
						await until(
							async () => {
								const [row] = await db.leases(id);
								return row !== undefined && row.holder !== stale.holder;
							},
							5_000,
							{ what: "the claim statement to take the stale row" },
						);
						store.boundLeaseWait?.(session, undefined);
						await store.writeTextAtomic(session, transcript(id, "after"));
						expect((await db.row(session))?.content).toBe(transcript(id, "after"));
					} finally {
						await unlocking;
						await unlock();
						release?.();
					}
				},
				60_000,
			);
		}

		it("a write queued behind one that waits for the statement is refused once a bound set meanwhile passes, as is the one ahead", async () => {
			// If this regresses, the write ahead waits for the statement until the statement's own bound ends (its own wait
			// ends one lease expiry after it came), and the queued write waits behind it past the bound.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { id, session, stale } = await staleSession(db);
			const store = await db.open({ lease: STILL });
			const unlock = await lockedRow(db, id);
			let release: (() => void) | null | undefined;
			try {
				release = store.claimSession?.(id, session);
				expect(release).toBeFunction();
				const refused = { refused: SessionLeaseFenceTimeoutError.name, stillRunning: true, inBound: true };
				expect({
					...(await aheadAndQueued(store, id, session)),
					content: (await db.row(session))?.content,
					holder: (await db.leases(id))[0]?.holder,
					lost: store.sessionClaimLost?.(id),
				}).toEqual({
					ahead: refused,
					queued: refused,
					content: transcript(id, "former"),
					holder: stale.holder,
					lost: false,
				});
			} finally {
				await unlock();
				release?.();
			}
		}, 60_000);

		it("a rename by a store that has not loaded its paths, whose source claim is lost, is refused for the source at once, with no wait for the destination's statement", async () => {
			// If this regresses, the rename's wait before its load passes the lost claim of its source and waits for the
			// statement of its destination's claim, and is refused for the destination once that bound passes.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await heldSession(db);
			const destination = await staleSession(db);
			const store = await db.open({ lease: STILL, load: false });
			const unlock = await lockedRow(db, destination.id);
			const releases: Array<(() => void) | null | undefined> = [];
			try {
				// Another store holds the source's lease: this store's claim of it is refused, and so lost.
				releases.push(store.claimSession?.(source.id, source.session));
				await until(() => store.sessionClaimLost?.(source.id) === true, 5_000, {
					what: "the claim of the source to be refused",
				});
				// The destination's claim statement waits for the lock of its stale row.
				releases.push(store.claimSession?.(destination.id, destination.session));
				expect(releases).toEqual([expect.any(Function), expect.any(Function)]);
				const startedAt = performance.now();
				store.boundLeaseWait?.(destination.session, startedAt + LATER_BOUND_MS);
				const outcome = await outcomeOf(store.rename(source.session, destination.session));
				const endedMs = performance.now() - startedAt;
				expect({
					refused: outcome instanceof Error ? outcome.name : outcome,
					path: outcome instanceof SessionLeaseLostError ? outcome.path : undefined,
					beforeBound: endedMs < LATER_BOUND_MS - 50,
					source: (await db.row(source.session))?.content,
					destination: (await db.row(destination.session))?.content,
				}).toEqual({
					refused: SessionLeaseLostError.name,
					path: source.session,
					beforeBound: true,
					source: transcript(source.id, "source"),
					destination: transcript(destination.id, "former"),
				});
			} finally {
				await unlock();
				for (const release of releases) release?.();
			}
		}, 60_000);

		it("a rename of a path onto itself by a store that has not loaded it, whose claim is lost, only checks that the path is there, as one that has loaded it does", async () => {
			// If this regresses, the rename's wait before its load refuses it for the lost claim, which the rename of a
			// loaded path onto itself never checks: that rename writes nothing.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await heldSession(db);
			const store = await db.open({ lease: STILL, load: false });
			const release = store.claimSession?.(source.id, source.session);
			try {
				expect(release).toBeFunction();
				await until(() => store.sessionClaimLost?.(source.id) === true, 5_000, {
					what: "the claim to be refused",
				});
				const cold = await outcomeOf(store.rename(source.session, source.session));
				// The path is loaded now, also where the first rename was refused.
				expect(await store.exists(source.session)).toBe(true);
				const warm = await outcomeOf(store.rename(source.session, source.session));
				expect({ cold, warm, content: (await db.row(source.session))?.content }).toEqual({
					cold: undefined,
					warm: undefined,
					content: transcript(source.id, "source"),
				});
			} finally {
				release?.();
			}
		}, 60_000);

		it("a rename queued behind a write that waits for the source's statement is refused once a bound on its destination alone passes, and the write ahead goes on", async () => {
			// If this regresses, the rename waits for its turn behind the write ahead, which waits for the source's statement
			// until that statement's own bound ends, past the bound of the destination, which the rename writes too.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await staleSession(db);
			const destination = sessionPath(db, crypto.randomUUID());
			const store = await db.open({ lease: STILL });
			const unlock = await lockedRow(db, source.id);
			let release: (() => void) | null | undefined;
			try {
				release = store.claimSession?.(source.id, source.session);
				expect(release).toBeFunction();
				const ahead = outcomeOf(store.writeTextAtomic(source.session, transcript(source.id, "ahead")));
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(destination, boundAt + LATER_BOUND_MS);
				const renamed = await endedAfterBound(outcomeOf(store.rename(source.session, destination)), boundAt);
				const rows = { source: (await db.row(source.session))?.content, destination: await db.row(destination) };
				// Once the lock ends, the source's statement takes the stale row, and the write ahead runs.
				await unlock();
				expect({ renamed, rows, ahead: await ahead, after: (await db.row(source.session))?.content }).toEqual({
					renamed: { refused: SessionLeaseFenceTimeoutError.name, stillRunning: true, inBound: true },
					rows: { source: transcript(source.id, "former"), destination: undefined },
					ahead: undefined,
					after: transcript(source.id, "ahead"),
				});
			} finally {
				await unlock();
				release?.();
			}
		}, 60_000);

		it("a rename queued behind a rename that waits for its source's statement is refused once a bound on its own destination alone passes, and the rename ahead goes on", async () => {
			// If this regresses, the queued rename waits for its turn behind the rename ahead, which waits for the statement
			// of its source's claim, a session the queued rename does not write, until that statement's own bound ends.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await staleSession(db);
			const middle = await staleSession(db);
			const last = sessionPath(db, crypto.randomUUID());
			const store = await db.open({ lease: STILL });
			const unlock = await lockedRow(db, source.id);
			let release: (() => void) | null | undefined;
			try {
				release = store.claimSession?.(source.id, source.session);
				expect(release).toBeFunction();
				const ahead = outcomeOf(store.rename(source.session, middle.session));
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(last, boundAt + LATER_BOUND_MS);
				const renamed = await endedAfterBound(outcomeOf(store.rename(middle.session, last)), boundAt);
				const rows = { middle: (await db.row(middle.session))?.content, last: await db.row(last) };
				// Once the lock ends, the source's statement takes the stale row, and the rename ahead runs.
				await unlock();
				expect({ renamed, rows, ahead: await ahead, moved: (await db.row(middle.session))?.content }).toEqual({
					renamed: { refused: SessionLeaseFenceTimeoutError.name, stillRunning: true, inBound: true },
					rows: { middle: transcript(middle.id, "former"), last: undefined },
					ahead: undefined,
					moved: transcript(source.id, "former"),
				});
			} finally {
				await unlock();
				release?.();
			}
		}, 60_000);

		/**
		 * A stale session with an artifact `first` under its stem, written before the claim by a store that holds none,
		 * and `second` beside it, not written: the store claims the session, whose statement waits for a lock of the stale
		 * row, and then sets a bound of {@link LATER_BOUND_MS} on `bounded` alone and calls `act`. How `act` ended, counted
		 * from that bound, and what the rows keep.
		 */
		async function underOneLease(
			bounded: "first" | "second",
			act: (context: {
				store: SqlSessionStorage;
				session: string;
				first: string;
				second: string;
			}) => Promise<unknown>,
		) {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { id, session } = await staleSession(db);
			const stem = session.slice(0, -".jsonl".length);
			const first = path.join(stem, "first.jsonl");
			const second = path.join(stem, "second.jsonl");
			const store = await db.open({ lease: STILL });
			await store.writeText(first, "an artifact\n");
			await store.drain();
			const unlock = await lockedRow(db, id);
			let release: (() => void) | null | undefined;
			try {
				release = store.claimSession?.(id, session);
				expect(release).toBeFunction();
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(bounded === "first" ? first : second, boundAt + LATER_BOUND_MS);
				const ended = await endedAfterBound(outcomeOf(act({ store, session, first, second })), boundAt);
				return {
					...ended,
					rows: {
						session: (await db.row(session))?.content,
						first: (await db.row(first))?.content,
						second: await db.row(second),
					},
				};
			} finally {
				await unlock();
				release?.();
			}
		}

		it("a rename between two artifacts of a session whose claim statement waits is refused once a bound on its destination alone passes", async () => {
			// If this regresses, the rename's wait takes the end of its source alone, as both paths are under one lease, and
			// waits for the statement until that statement's own bound ends.
			const seen = await underOneLease("second", ({ store, first, second }) => store.rename(first, second));
			expect(seen).toEqual({
				refused: SessionLeaseFenceTimeoutError.name,
				stillRunning: true,
				inBound: true,
				rows: { session: expect.stringContaining('"content":"former'), first: "an artifact\n", second: undefined },
			});
		}, 60_000);

		it("a session's delete whose claim statement waits is refused once a bound on one of its artifacts alone passes", async () => {
			// If this regresses, the delete's wait takes the end of the session's file alone, which comes first of the paths
			// under its lease, and waits for the statement until that statement's own bound ends.
			const seen = await underOneLease("first", ({ store, session }) => store.deleteSessionWithArtifacts(session));
			expect(seen).toEqual({
				refused: SessionLeaseFenceTimeoutError.name,
				stillRunning: true,
				inBound: true,
				rows: { session: expect.stringContaining('"content":"former'), first: "an artifact\n", second: undefined },
			});
		}, 60_000);

		it("a rename that read a bound on its source keeps it once the bound is cleared, and is refused when it passes while the destination's statement waits", async () => {
			// If this regresses, the rename's wait for the destination's statement reads its end afresh, without the bound
			// it read while it waited for the source's statement, and waits until that statement's own bound ends.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await staleSession(db);
			const destination = await staleSession(db);
			const store = await db.open({ lease: STILL });
			const unlockSource = await lockedRow(db, source.id);
			const unlockDestination = await lockedRow(db, destination.id);
			const releases: Array<(() => void) | null | undefined> = [];
			try {
				releases.push(store.claimSession?.(source.id, source.session));
				releases.push(store.claimSession?.(destination.id, destination.session));
				expect(releases).toEqual([expect.any(Function), expect.any(Function)]);
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(source.session, boundAt + LATER_BOUND_MS);
				const renamed = outcomeOf(store.rename(source.session, destination.session));
				// The rename reads the bound as it waits for the source's statement; the bound is then cleared, and the
				// source's statement answers well before the bound would have passed.
				await Bun.sleep(JOIN_MS);
				store.boundLeaseWait?.(source.session, undefined);
				await Bun.sleep(JOIN_MS);
				await unlockSource();
				expect({
					...(await endedAfterBound(renamed, boundAt)),
					destination: (await db.row(destination.session))?.content,
				}).toEqual({
					refused: SessionLeaseFenceTimeoutError.name,
					stillRunning: true,
					inBound: true,
					destination: transcript(destination.id, "former"),
				});
			} finally {
				await unlockSource();
				await unlockDestination();
				for (const release of releases) release?.();
			}
		}, 60_000);

		it("a rename queued behind a write that waits for the source's statement keeps a bound on its source that it read while queued, once the bound is cleared, and is refused when it passes while the destination's statement waits", async () => {
			// If this regresses, the rename's own check reads its end afresh once its turn comes, without the bound it read
			// while it waited behind the write ahead, and waits for the destination's statement until that statement's own
			// bound ends.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await staleSession(db);
			const destination = await staleSession(db);
			const store = await db.open({ lease: STILL });
			const unlockSource = await lockedRow(db, source.id);
			const unlockDestination = await lockedRow(db, destination.id);
			const releases: Array<(() => void) | null | undefined> = [];
			try {
				releases.push(store.claimSession?.(source.id, source.session));
				releases.push(store.claimSession?.(destination.id, destination.session));
				expect(releases).toEqual([expect.any(Function), expect.any(Function)]);
				const ahead = outcomeOf(store.writeTextAtomic(source.session, transcript(source.id, "ahead")));
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(source.session, boundAt + LATER_BOUND_MS);
				const renamed = outcomeOf(store.rename(source.session, destination.session));
				// The rename reads the bound while it waits behind the write ahead; the bound is then cleared, and the
				// source's statement answers, so that the write ahead runs well before the bound would have passed.
				await Bun.sleep(JOIN_MS);
				store.boundLeaseWait?.(source.session, undefined);
				await unlockSource();
				expect({
					...(await endedAfterBound(renamed, boundAt)),
					ahead: await ahead,
					source: (await db.row(source.session))?.content,
					destination: (await db.row(destination.session))?.content,
				}).toEqual({
					refused: SessionLeaseFenceTimeoutError.name,
					stillRunning: true,
					inBound: true,
					ahead: undefined,
					source: transcript(source.id, "ahead"),
					destination: transcript(destination.id, "former"),
				});
			} finally {
				await unlockSource();
				await unlockDestination();
				for (const release of releases) release?.();
			}
		}, 60_000);

		it("a rename to a file under no session's lease is refused once a bound on that file alone passes, while the source's statement waits", async () => {
			// If this regresses, the rename's end takes the bounds of its paths under a lease alone, and the rename waits for
			// the source's statement until that statement's own bound ends.
			await using db = await openLeaseDb(adapter, url ?? "");
			const source = await staleSession(db);
			const copy = path.join(db.dir.path(), "archive", "copy.jsonl");
			const store = await db.open({ lease: STILL });
			const unlock = await lockedRow(db, source.id);
			let release: (() => void) | null | undefined;
			try {
				release = store.claimSession?.(source.id, source.session);
				expect(release).toBeFunction();
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(copy, boundAt + LATER_BOUND_MS);
				expect({
					...(await endedAfterBound(outcomeOf(store.rename(source.session, copy)), boundAt)),
					source: (await db.row(source.session))?.content,
					copy: await db.row(copy),
				}).toEqual({
					refused: SessionLeaseFenceTimeoutError.name,
					stillRunning: true,
					inBound: true,
					source: transcript(source.id, "former"),
					copy: undefined,
				});
			} finally {
				await unlock();
				release?.();
			}
		}, 60_000);

		it("a reference of blobs from a session whose claim statement waits, which runs in no storage write's lease wait, is refused once its bound passes", async () => {
			// If this regresses, the reference joins the statement and waits until that statement's own bound ends: no lease
			// wait of a storage write bounds it, only its own check does.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { id, session, stale } = await staleSession(db);
			const store = await db.open({ lease: STILL });
			const data = Buffer.from(`an image ${crypto.randomUUID()}`);
			const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
			store.blobTier.store(hash, data, "image/png");
			const unlock = await lockedRow(db, id);
			let release: (() => void) | null | undefined;
			try {
				release = store.claimSession?.(id, session);
				expect(release).toBeFunction();
				await Bun.sleep(JOIN_MS);
				const boundAt = performance.now();
				store.boundLeaseWait?.(session, boundAt + LATER_BOUND_MS);
				expect({
					...(await endedAfterBound(outcomeOf(store.blobTier.reference(session, [hash])), boundAt)),
					holder: (await db.leases(id))[0]?.holder,
					lost: store.sessionClaimLost?.(id),
				}).toEqual({
					refused: SessionLeaseFenceTimeoutError.name,
					stillRunning: true,
					inBound: true,
					holder: stale.holder,
					lost: false,
				});
			} finally {
				await unlock();
				release?.();
			}
		}, 60_000);
	});
}

/** Whether the statement of the server process `pid`, the store's one connection, waits for a lock. */
async function waitsForLock(db: LeaseDb, pid: number): Promise<boolean> {
	const waiting = await db.sql(
		"SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = @1 AND wait_event_type = 'Lock'",
		[pid],
	);
	return waiting.length > 0;
}

/** Edit the stored user turn of `manager`'s session in memory, as an in-place edit does before its rewrite. */
function editStoredTurn(manager: SessionManager, text: string): void {
	const turn = manager.getEntries().find(entry => entry.id === "m1");
	if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the stored user turn");
	(turn.message as UserMessage).content = text;
}

interface OneConnection {
	readonly db: LeaseDb;
	readonly store: SqlSessionStorage;
	readonly id: string;
	readonly session: string;
	/**
	 * Start the claim of the session, wait until its statement waits for the lock on the pool's one connection, and
	 * bound the write's lease wait from then.
	 */
	claim(): Promise<void>;
	/** Run `close` once the lock has ended, before the claim is released. */
	afterUnlock(close: () => Promise<unknown>): void;
	/** Release the claim that {@link claim} started; its statement goes on waiting for the lock. */
	releaseClaim(): void;
}

/**
 * What a write that `send` makes did, when the store's pool is one connection and the claim statement holds it, waiting
 * for a lock of the stale lease row: how it ended, in what time from the claim's wait, and what the rows keep. The
 * session's user turn holds `filler` after its text. `load: false` opens a store that has loaded no row. `wrap` wraps
 * the one connection.
 */
async function refusedOnOneConnection(
	send: (context: OneConnection) => Promise<unknown>,
	{
		filler = "",
		load = true,
		wrap = client => client,
	}: { filler?: string; load?: boolean; wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient } = {},
) {
	await using closing = new AsyncDisposableStack();
	const one = closing.adopt(new SQL(POSTGRES_URL ?? "", { max: 1 }), client => client.close());
	await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
	const { id, session, stale } = await staleSession(db, filler);
	// The store's pool is this one connection, whose server process the claim statement runs in.
	const store = await db.open({ lease: STILL, wrap: () => wrap(one), load });
	const [connection] = (await one.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
	if (!connection) throw new Error("the store's connection gave no server process id");
	const unlock = await lockedRow(db, id);
	const closes: Array<() => Promise<unknown>> = [];
	let release: (() => void) | null | undefined;
	let startedAt: number | undefined;
	try {
		const outcome = await outcomeOf(
			send({
				db,
				store,
				id,
				session,
				async claim() {
					release = store.claimSession?.(id, session);
					expect(release).toBeFunction();
					await until(() => waitsForLock(db, connection.pid), 5_000, {
						what: "the claim statement to wait for the lock",
						pollMs: 5,
					});
					startedAt = performance.now();
					store.boundLeaseWait?.(session, startedAt + ONE_CONNECTION_BOUND_MS);
				},
				afterUnlock: close => closes.push(close),
				releaseClaim() {
					release?.();
					release = undefined;
				},
			}),
		);
		const endedMs = startedAt === undefined ? Number.NaN : performance.now() - startedAt;
		return {
			refused: outcome instanceof Error ? outcome.name : outcome,
			stillRunning: outcome instanceof Error && /still being made/.test(outcome.message),
			// A claim statement's wait for the one connection that reached the write's end (see `#runClaim`).
			poolOut:
				outcome instanceof Error && /no connection of the store's PostgreSQL pool came free/.test(outcome.message),
			inBound: endedMs >= ONE_CONNECTION_BOUND_MS - 50 && endedMs < ONE_CONNECTION_BOUND_MS + SLACK_MS,
			content: (await db.row(session))?.content,
			staleHolder: (await db.leases(id))[0]?.holder === stale.holder,
		};
	} finally {
		await unlock();
		for (const close of closes) await close();
		release?.();
	}
}

/**
 * Wait for each of `sent`, the lines of one batch: throws the first one's refusal once each has been refused, or an
 * error that names the line that was not.
 */
async function refusedTogether(sent: Array<Promise<void>>): Promise<void> {
	const settled = await Promise.allSettled(sent);
	const kept = settled.findIndex(outcome => outcome.status === "fulfilled");
	if (kept >= 0) throw new Error(`line ${kept + 1} of the batch was not refused`);
	throw (settled[0] as PromiseRejectedResult).reason;
}

/** A line naming a blob that `store` queues now: that blob's land waits for a pool connection. */
function lineNamingQueuedBlob(store: SqlSessionStorage): string {
	const data = Buffer.from(`an image ${crypto.randomUUID()}`);
	const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
	store.blobTier.store(hash, data, "image/png");
	return `{"type":"message","image":"blob:sha256:${hash}"}\n`;
}

// On MySQL and MariaDB the claim statement gives its connection back between its NOWAIT tries, so only PostgreSQL's
// pool can be held by it. Through a transaction-mode pooler the store's one client connection is not one server
// connection, and the claim statement's server process is not the one the test watches: those runs skip it.
const PG_DIRECT_URL = POSTGRES_TRANSACTION_POOLER ? undefined : POSTGRES_URL;
describe.skipIf(!PG_DIRECT_URL)("a write refused while its claim statement holds the one connection (postgres)", () => {
	// If one of these regresses, the refused write reads the store while the claim statement holds the connection: before
	// it (its size, the transcript it deletes, the blobs it stores) or after it (whether it landed), and that read waits
	// until the claim statement's own bound ends.
	const refused = {
		refused: SessionLeaseFenceTimeoutError.name,
		stillRunning: true,
		poolOut: false,
		inBound: true,
		staleHolder: true,
	};
	const former = expect.stringContaining('"content":"former');

	it("an atomic rewrite is refused once its bound passes, with no read back", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim }) => {
			await claim();
			await store.writeTextAtomic(session, "rewritten\n");
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("an atomic rewrite by a store that has not loaded the session is refused once its bound passes, with no read before it", async () => {
		const seen = await refusedOnOneConnection(
			async ({ store, session, claim }) => {
				await claim();
				await store.writeTextAtomic(session, "rewritten\n");
			},
			{ load: false },
		);
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a streamed rewrite of a body over one part is refused once its bound passes, with no read of the stored parts", async () => {
		// On PostgreSQL such a write reads the stored layout first, to keep the parts at the end that it leaves as they are.
		const filler = "x".repeat(1_100_000);
		const seen = await refusedOnOneConnection(
			async ({ store, id, session, claim }) => {
				await claim();
				const lines = transcript(id, `edited${filler}`).split(/(?<=\n)/);
				await store.writeLinesAtomic(session, lines, {
					expectedSize: Buffer.byteLength(transcript(id, `former${filler}`)),
				});
			},
			{ filler },
		);
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("an append that names a blob still to land is refused once its bound passes, with no wait for the blob", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim, afterUnlock }) => {
			const writer = store.openWriter(session, { flags: "a" });
			afterUnlock(() => writer.close().catch(() => undefined));
			await claim();
			await writer.append(lineNamingQueuedBlob(store));
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a batch of appends that names a blob still to land is refused once its bound passes, with no wait for the blob", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim, afterUnlock }) => {
			const writer = store.openWriter(session, { flags: "a" });
			afterUnlock(() => writer.close().catch(() => undefined));
			await claim();
			// Lines queued in one turn go to the store as one batch, and each line's caller hears the refusal.
			await refusedTogether([
				writer.append(lineNamingQueuedBlob(store)),
				writer.append(`{"type":"custom","customType":"mark"}\n`),
			]);
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a session's delete that comes while the claim statement waits is refused once its bound passes, with no read before it", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim }) => {
			await claim();
			await store.deleteSessionWithArtifacts(session);
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a session's delete is refused once its bound passes, with no read of whether the transcript went", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim }) => {
			// The delete reads the transcript first, on the same connection: the claim starts after that read.
			const readText = store.readText.bind(store) as (file: string) => Promise<string>;
			const watched: { readText(file: string): Promise<string> } = store;
			watched.readText = async file => {
				const text = await readText(file);
				await claim();
				return text;
			};
			await store.deleteSessionWithArtifacts(session);
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a session manager's rewrite is refused once its bound passes, with no read before it or after", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim, afterUnlock }) => {
			const manager = await SessionManager.open(session, path.dirname(session), store, {
				suppressBreadcrumb: true,
			});
			afterUnlock(() => manager.close());
			await claim();
			editStoredTurn(manager, "edited");
			await manager.rewriteEntries();
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	/**
	 * A rename onto the session from another one whose claim statement failed once, so that its claim is pending with
	 * no statement running when the rename comes. `loaded`: the store has loaded both paths before the rename.
	 */
	const renameFromFailedSource = (loaded: boolean) => {
		const failing = failingHeadRead();
		return refusedOnOneConnection(
			async ({ db, store, session, claim, afterUnlock }) => {
				const source = await staleSession(db);
				if (loaded) expect([await store.exists(source.session), await store.exists(session)]).toEqual([true, true]);
				failing.arm();
				const release = store.claimSession?.(source.id, source.session);
				afterUnlock(async () => release?.());
				expect(release).toBeFunction();
				await failing.reached();
				await failing.fail();
				await claim();
				await store.rename(source.session, session);
			},
			{ load: false, wrap: failing.wrap },
		);
	};

	it("a rename by a store that has not loaded its paths, whose source claim's statement failed, is refused once the destination's bound passes, with no read before it", async () => {
		// If this regresses, the rename's wait before its load stops at the source, whose claim has no statement running,
		// and the load of the two paths' sizes waits for the connection that the destination's claim statement holds.
		expect(await renameFromFailedSource(false)).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a rename by a store that has loaded its paths, whose source claim's statement failed, is refused once the destination's bound passes", async () => {
		// If this regresses, the source's statement, which the rename's own check starts again, waits for the connection
		// that the destination's claim statement holds until the end of the source's own wait, past the bound of the
		// destination, which the rename writes too. That statement's wait for the connection ends at the rename's end
		// too, so the rename is refused as a claim still being made, or as one that no connection came free for.
		const seen = await renameFromFailedSource(true);
		expect({ ...seen, oneRefusal: seen.stillRunning !== seen.poolOut }).toEqual({
			...refused,
			stillRunning: seen.stillRunning,
			poolOut: seen.poolOut,
			oneRefusal: true,
			content: former,
		});
	}, 60_000);

	it("an append queued behind a rename of the session onto itself, whose read waits for the connection, is refused once its bound passes", async () => {
		// If this regresses, the append waits for its turn behind the rename's read, which waits for the connection until
		// the claim statement's own bound ends, and only then for the statement.
		const seen = await refusedOnOneConnection(async ({ store, session, claim, afterUnlock }) => {
			const writer = store.openWriter(session, { flags: "a" });
			afterUnlock(() => writer.close().catch(() => undefined));
			await claim();
			const read = outcomeOf(store.rename(session, session));
			afterUnlock(() => read);
			// The rename's read is queued on the path, and waits for the connection, before the append comes.
			await Bun.sleep(JOIN_MS);
			await writer.append(`{"type":"custom","customType":"mark"}\n`);
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a batch of appends queued behind a rename of the session onto itself, whose read waits for the connection, is refused once its bound passes", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim, afterUnlock }) => {
			const writer = store.openWriter(session, { flags: "a" });
			afterUnlock(() => writer.close().catch(() => undefined));
			await claim();
			const read = outcomeOf(store.rename(session, session));
			afterUnlock(() => read);
			// The rename's read is queued on the path, and waits for the connection, before the append comes.
			await Bun.sleep(JOIN_MS);
			// Lines queued in one turn go to the store as one batch, and each line's caller hears the refusal.
			await refusedTogether([
				writer.append(`{"type":"custom","customType":"first"}\n`),
				writer.append(`{"type":"custom","customType":"second"}\n`),
			]);
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a rewrite of a session this store holds no claim of, which waits for the connection another session's claim statement holds, is refused once its bound passes and stores nothing once the statement answers", async () => {
		// If this regresses, the rewrite, whose own lease check waits for no claim, waits for the connection until the
		// other session's claim statement's own bound ends; or, refused, it still commits once the connection comes free.
		let other: { id: string; session: string } | undefined;
		let otherAtRefusal: string | undefined;
		let otherAfterwards: string | undefined;
		const seen = await refusedOnOneConnection(
			async ({ db, store, claim, afterUnlock }) => {
				const written = await staleSession(db);
				other = written;
				// Loaded before the claim (the store loads each path as it is first read), so that the rewrite reads nothing
				// before its transaction.
				expect(await store.exists(written.session)).toBe(true);
				await claim();
				store.boundLeaseWait?.(written.session, performance.now() + ONE_CONNECTION_BOUND_MS);
				afterUnlock(async () => {
					// Once the lock ends, the claim statement answers and the connection comes free. A rename of the file onto
					// itself, queued behind the refused rewrite, settles after it.
					await store.rename(written.session, written.session);
					otherAfterwards = (await db.row(written.session))?.content;
				});
				try {
					await store.writeTextAtomic(written.session, transcript(written.id, "rewritten"));
				} finally {
					otherAtRefusal = (await db.row(written.session))?.content;
				}
			},
			{ load: false },
		);
		expect({ ...seen, otherAtRefusal, otherAfterwards }).toEqual({
			...refused,
			content: former,
			otherAtRefusal: other && transcript(other.id, "former"),
			otherAfterwards: other && transcript(other.id, "former"),
		});
	}, 60_000);

	/**
	 * What a write that `send` makes to another stale session, loaded and not claimed by the store, did while the
	 * session's claim statement holds the one connection: `send` gets that session and the claim's context, and sets the
	 * bound of {@link ONE_CONNECTION_BOUND_MS} on it. What the other session's row keeps at the write's end, and once the
	 * lock has ended and a rename of it onto itself, queued behind the write, has settled.
	 */
	const otherSessionOnOneConnection = async (
		send: (other: { id: string; session: string }, context: OneConnection) => Promise<unknown>,
	) => {
		let other: { id: string; session: string } | undefined;
		let otherAtRefusal: string | undefined;
		let otherAfterwards: string | undefined;
		const seen = await refusedOnOneConnection(
			async context => {
				const { db, store, afterUnlock } = context;
				const written = await staleSession(db);
				other = written;
				// Loaded before the claim, so that the write reads nothing before its transaction.
				expect(await store.exists(written.session)).toBe(true);
				afterUnlock(async () => {
					// The rename settles once the write ahead of it has; a synchronous write's refusal is heard by it too.
					await outcomeOf(store.rename(written.session, written.session));
					otherAfterwards = (await db.row(written.session))?.content;
				});
				try {
					await send(written, context);
				} finally {
					otherAtRefusal = (await db.row(written.session))?.content;
				}
			},
			{ load: false },
		);
		return { seen, other, otherAtRefusal, otherAfterwards };
	};

	it("a rewrite whose bound is cleared in the turn it is sent in is refused once that bound passes", async () => {
		// If this regresses, the rewrite's lease wait reads its end only at its first look, after the bound was cleared,
		// and waits for the statement until that statement's own bound ends.
		const seen = await refusedOnOneConnection(async ({ store, session, claim }) => {
			await claim();
			const sent = store.writeTextAtomic(session, "rewritten\n");
			store.boundLeaseWait?.(session, undefined);
			await sent;
		});
		expect(seen).toEqual({ ...refused, content: former });
	}, 60_000);

	it("a confirmation of a synchronous rewrite of a session this store holds no claim of, which waits for the connection another session's claim statement holds, is refused once its bound passes, and the rewrite stores nothing", async () => {
		// If this regresses, the confirmation waits for the rewrite, which waits for the connection until the other
		// session's claim statement's own bound ends.
		const { seen, other, otherAtRefusal, otherAfterwards } = await otherSessionOnOneConnection(
			async (written, { store, claim }) => {
				await claim();
				store.boundLeaseWait?.(written.session, performance.now() + ONE_CONNECTION_BOUND_MS);
				store.writeTextSync(written.session, transcript(written.id, "rewritten"));
				await store.confirmWrites(written.session);
			},
		);
		expect({ ...seen, otherAtRefusal, otherAfterwards }).toEqual({
			...refused,
			content: former,
			otherAtRefusal: other && transcript(other.id, "former"),
			otherAfterwards: other && transcript(other.id, "former"),
		});
	}, 60_000);

	it("a rewrite of a session this store holds no claim of is refused once its bound passes while a released claim's statement holds the connection, and stores nothing", async () => {
		// If this regresses, the rewrite finds no claim statement of its store running, as the release dropped the claim
		// before its statement settled, and waits for the connection until that statement's own bound ends.
		const { seen, other, otherAtRefusal, otherAfterwards } = await otherSessionOnOneConnection(
			async (written, { store, claim, releaseClaim }) => {
				await claim();
				releaseClaim();
				store.boundLeaseWait?.(written.session, performance.now() + ONE_CONNECTION_BOUND_MS);
				await store.writeTextAtomic(written.session, transcript(written.id, "rewritten"));
			},
		);
		expect({ ...seen, otherAtRefusal, otherAfterwards }).toEqual({
			...refused,
			content: former,
			otherAtRefusal: other && transcript(other.id, "former"),
			otherAfterwards: other && transcript(other.id, "former"),
		});
	}, 60_000);
});

/** `promise`, or a failure naming `what` once `ms` pass first. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A wrapper from {@link stagingWatch}, and what it saw. */
interface StagingWatch {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/** Hold the next insert of a staged part, once it has run, until {@link open}. */
	arm(): void;
	/** Resolves once the armed insert is held. */
	readonly reached: Promise<void>;
	open(): void;
	/** Resolves once the transaction of the held insert has ended, by its commit or its rollback. */
	readonly ended: Promise<void>;
	/** How many transactions that inserted a staged part committed. */
	readonly commits: number;
}

/**
 * A wrapper of a PostgreSQL client that counts the commits of transactions that insert a staged part (a path under the
 * staging mark), in the client's transactions and on its reserved connections, and can hold one such insert.
 */
function stagingWatch(): StagingWatch {
	let armed = false;
	let holding = false;
	let commits = 0;
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	const stages = (query: string, values: readonly unknown[] | undefined): boolean =>
		/\bINSERT INTO\b/.test(query) &&
		(values ?? []).some(value => typeof value === "string" && value.includes("#staging-"));
	/** `connection`, which calls `staged` after a staged part's insert has run (and held, when armed). */
	const watched = (connection: SqlSessionStorageTransaction, staged: () => void): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await connection.unsafe(query, values);
			if (stages(query, values)) {
				staged();
				if (armed) {
					armed = false;
					holding = true;
					reached.resolve();
					await gate.promise;
				}
			}
			return result;
		},
	});
	return {
		wrap(client) {
			const reserve = client.reserve?.bind(client);
			return {
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				async transaction(callback) {
					let staged = false;
					let held = false;
					try {
						const result = await client.transaction(transaction =>
							callback(
								watched(transaction, () => {
									staged = true;
									held ||= armed;
								}),
							),
						);
						if (staged) commits++;
						return result;
					} finally {
						if (held) ended.resolve();
					}
				},
				end: () => client.end?.() ?? Promise.resolve(),
				...(reserve && {
					async reserve() {
						const connection = await reserve();
						let staged = false;
						let held = false;
						const inner = watched(connection, () => {
							staged = true;
							held ||= armed;
						});
						return {
							async unsafe(query, values) {
								const result = await inner.unsafe(query, values);
								if (/^\s*(COMMIT|ROLLBACK)\b/i.test(query) && staged) {
									if (/^\s*COMMIT\b/i.test(query)) commits++;
									staged = false;
									if (held) ended.resolve();
								}
								return result;
							},
							release: () => connection.release(),
							close: () => connection.close(),
						};
					},
				}),
			};
		},
		arm() {
			armed = true;
		},
		reached: reached.promise,
		open() {
			if (holding) gate.resolve();
		},
		ended: ended.promise,
		get commits() {
			return commits;
		},
	};
}

describe.skipIf(!POSTGRES_URL)("a write refused by a bound that reaches it on the way (postgres)", () => {
	const refused = { refused: SessionLeaseFenceTimeoutError.name, stillRunning: true, inBound: true };

	it("a reference of blobs that a rewrite's commit guard makes is refused once the bound of its own session passes, while that session's claim statement waits", async () => {
		// If this regresses, the reference runs in the rewrite's lease wait, whose end is that of the rewrite's session,
		// which has no bound, and waits for its own session's statement until that statement's own bound ends.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const rewritten = await staleSession(db);
		const referencing = await staleSession(db);
		const store = await db.open({ lease: STILL });
		const data = Buffer.from(`an image ${crypto.randomUUID()}`);
		const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
		store.blobTier.store(hash, data, "image/png");
		const unlocks = [await lockedRow(db, rewritten.id), await lockedRow(db, referencing.id)];
		const releases: Array<(() => void) | null | undefined> = [];
		let rewrite: Promise<unknown> | undefined;
		try {
			releases.push(
				store.claimSession?.(rewritten.id, rewritten.session),
				store.claimSession?.(referencing.id, referencing.session),
			);
			expect(releases.map(release => typeof release)).toEqual(["function", "function"]);
			await Bun.sleep(JOIN_MS);
			const boundAt = performance.now();
			store.boundLeaseWait?.(referencing.session, boundAt + LATER_BOUND_MS);
			// The guard's first call comes before the rewrite's turn, its second before the rewrite's commit.
			const referenced = Promise.withResolvers<{ outcome: Promise<unknown> }>();
			let calls = 0;
			rewrite = outcomeOf(
				store.writeTextAtomic(rewritten.session, transcript(rewritten.id, "rewritten"), {
					commitGuard: () => {
						calls++;
						if (calls === 2)
							referenced.resolve({ outcome: outcomeOf(store.blobTier.reference(referencing.session, [hash])) });
						return true;
					},
				}),
			);
			const { outcome: reference } = await within(referenced.promise, 5_000, "the commit guard's second call");
			expect({
				...(await endedAfterBound(reference, boundAt)),
				holder: (await db.leases(referencing.id))[0]?.holder,
			}).toEqual({ ...refused, holder: referencing.stale.holder });
		} finally {
			for (const unlock of unlocks) await unlock();
			await rewrite;
			for (const release of releases) release?.();
		}
	}, 60_000);

	it("a session's delete by a store that has not loaded an artifact of the session is refused once a bound on that artifact alone passes, while the session's claim statement waits", async () => {
		// If this regresses, the delete's wait keeps the paths its store knew before the delete's refresh found the
		// artifact, and waits for the statement until that statement's own bound ends.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const id = crypto.randomUUID();
		const session = sessionPath(db, id);
		const artifact = path.join(session.slice(0, -".jsonl".length), "artifact.jsonl");
		const former = await db.open({ lease: STILL });
		expect(await former.acquireSessionClaim?.(id, session)).toBeFunction();
		await former.writeText(session, transcript(id, "former"));
		await former.writeText(artifact, "an artifact\n");
		await former.drain();
		await db.ageLease(id, STILL.expiryMs * 2);
		const [stale] = await db.leases(id);
		// A store that has loaded no row: the delete finds the artifact by its refresh.
		const store = await db.open({ lease: STILL, load: false });
		const unlock = await lockedRow(db, id);
		let release: (() => void) | null | undefined;
		try {
			release = store.claimSession?.(id, session);
			expect(release).toBeFunction();
			await Bun.sleep(JOIN_MS);
			const boundAt = performance.now();
			store.boundLeaseWait?.(artifact, boundAt + LATER_BOUND_MS);
			expect({
				...(await endedAfterBound(outcomeOf(store.deleteSessionWithArtifacts(session)), boundAt)),
				session: (await db.row(session))?.content,
				artifact: (await db.row(artifact))?.content,
				holder: (await db.leases(id))[0]?.holder,
			}).toEqual({
				...refused,
				session: transcript(id, "former"),
				artifact: "an artifact\n",
				holder: stale?.holder,
			});
		} finally {
			await unlock();
			release?.();
		}
	}, 60_000);

	it("an append queued behind one whose commit has begun is refused once its bound passes while another session's claim statement waits, and the append ahead lands", async () => {
		// If this regresses, the queued append's caller hears its refusal only once the append ahead of it has settled,
		// past the bound.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const written = await staleSession(db);
		const claimed = await staleSession(db);
		let gate: GatedClient | undefined;
		const store = await db.open({
			lease: STILL,
			wrap: client => {
				gate = gatedClient(client, /\bINSERT INTO\b/, "after", written.session);
				return gate.client;
			},
		});
		if (!gate) throw new Error("the store opened no client");
		const held = gate;
		expect(await store.exists(written.session)).toBe(true);
		const writer = store.openWriter(written.session, { flags: "a" });
		const unlock = await lockedRow(db, claimed.id);
		let release: (() => void) | null | undefined;
		let opening: ReturnType<typeof setTimeout> | undefined;
		let ahead: Promise<unknown> | undefined;
		try {
			// The append ahead holds its transaction open once its insert has run: it has begun to commit.
			held.close();
			ahead = outcomeOf(writer.append(`{"type":"custom","customType":"ahead"}\n`));
			await within(held.paused(), 5_000, "the insert of the append ahead");
			release = store.claimSession?.(claimed.id, claimed.session);
			expect(release).toBeFunction();
			await Bun.sleep(JOIN_MS);
			const boundAt = performance.now();
			store.boundLeaseWait?.(written.session, boundAt + LATER_BOUND_MS);
			opening = setTimeout(() => held.open(), LATER_BOUND_MS + SLACK_MS);
			const queued = await endedAfterBound(
				outcomeOf(writer.append(`{"type":"custom","customType":"queued"}\n`)),
				boundAt,
			);
			expect({
				queued,
				ahead: await ahead,
				content: (await db.row(written.session))?.content,
				holder: (await db.leases(claimed.id))[0]?.holder,
			}).toEqual({
				queued: refused,
				ahead: undefined,
				content: `${transcript(written.id, "former")}{"type":"custom","customType":"ahead"}\n`,
				holder: claimed.stale.holder,
			});
		} finally {
			clearTimeout(opening);
			held.open();
			await ahead;
			await unlock();
			await writer.close().catch(() => undefined);
			release?.();
		}
	}, 60_000);

	it("a streamed rewrite of a session this store holds no claim of, refused while its staging transaction runs, commits no staged part", async () => {
		// If this regresses, the staging transaction goes on to its commit once its insert answers, after the refusal (the
		// write's cleanup then removes what it staged).
		const filler = "x".repeat(1_100_000);
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const written = await staleSession(db, filler);
		const claimed = await staleSession(db);
		const watch = stagingWatch();
		const store = await db.open({ lease: STILL, wrap: watch.wrap });
		expect(await store.exists(written.session)).toBe(true);
		const unlock = await lockedRow(db, claimed.id);
		let release: (() => void) | null | undefined;
		let rewrite: Promise<unknown> | undefined;
		try {
			release = store.claimSession?.(claimed.id, claimed.session);
			expect(release).toBeFunction();
			await Bun.sleep(JOIN_MS);
			// The body differs from the stored one in its first part alone: the write stages that one part, in one
			// transaction, and keeps the last.
			watch.arm();
			const lines = transcript(written.id, `edited${filler}`).split(/(?<=\n)/);
			rewrite = outcomeOf(
				store.writeLinesAtomic(written.session, lines, {
					expectedSize: Buffer.byteLength(transcript(written.id, `former${filler}`)),
				}),
			);
			await within(watch.reached, 10_000, "the insert of the staged part");
			const boundAt = performance.now();
			store.boundLeaseWait?.(written.session, boundAt + LATER_BOUND_MS);
			const ended = await endedAfterBound(rewrite, boundAt);
			watch.open();
			await within(watch.ended, 10_000, "the end of the staging transaction");
			expect({
				...ended,
				stagingCommits: watch.commits,
				content: (await db.row(written.session))?.content,
				holder: (await db.leases(claimed.id))[0]?.holder,
			}).toEqual({
				...refused,
				stagingCommits: 0,
				content: transcript(written.id, `former${filler}`),
				holder: claimed.stale.holder,
			});
		} finally {
			watch.open();
			await rewrite;
			await unlock();
			release?.();
		}
	}, 60_000);
});

// What a claim statement's read of the session's head fails with, once.
const ONE_SHOT = "injected: the claim statement's read of the session's head failed";

/** A read of a session's head that {@link FailingHeadRead.hold} holds. */
interface HeldRead {
	/** Resolves once the read waits. */
	readonly reached: Promise<void>;
	/** Send the read on. */
	release(): void;
}

/** A client wrapper from {@link failingHeadRead}, and its switches. */
interface FailingHeadRead {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/** Hold the next read of a session's head, which a claim statement sends first, until `fail()`. */
	arm(): void;
	/** Resolves once the armed read waits. */
	reached(): Promise<void>;
	/** Fail the held read with {@link ONE_SHOT}; resolves once its transaction has rolled back. */
	fail(): Promise<void>;
	/** Hold the next read of a session's head that `arm()` does not take, until it is released; it then runs. */
	hold(): HeldRead;
}

/**
 * A wrapper of a PostgreSQL client that fails one read of a session's head (`readSlices`), as a claim statement reads
 * it before the lease row: once armed, the next such read waits until the test fails it. Another such read can be held
 * and then sent on. The store sends its reads on reserved connections there.
 */
function failingHeadRead(): FailingHeadRead {
	let armed = false;
	let rollingBack = false;
	let held: { reached: PromiseWithResolvers<void>; gate: PromiseWithResolvers<void> } | undefined;
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	const rolledBack = Promise.withResolvers<void>();
	const inject = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (/\bSELECT 0 AS kind, 0 AS start_offset\b/.test(query)) {
				if (armed) {
					armed = false;
					reached.resolve();
					await gate.promise;
					rollingBack = true;
					throw new Error(ONE_SHOT);
				}
				const holding = held;
				held = undefined;
				if (holding) {
					holding.reached.resolve();
					await holding.gate.promise;
				}
			}
			const result = await connection.unsafe(query, values);
			if (rollingBack && /^\s*ROLLBACK\b/i.test(query)) {
				rollingBack = false;
				rolledBack.resolve();
			}
			return result;
		},
	});
	return {
		wrap: client => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(inject(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, inject),
		}),
		arm() {
			armed = true;
		},
		reached: () => reached.promise,
		async fail() {
			gate.resolve();
			await rolledBack.promise;
		},
		hold() {
			const holding = { reached: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() };
			held = holding;
			return { reached: holding.reached.promise, release: () => holding.gate.resolve() };
		},
	};
}

// On PostgreSQL a failed read of the session's head fails the claim statement; elsewhere the statement reads on.
describe.skipIf(!POSTGRES_URL)("a claim statement that fails once, while a write waits for it (postgres)", () => {
	it("a write that waits for the statement before it stores anything fails with the statement's failure, and the next write runs", async () => {
		// If this regresses, the wait before the write's own reads drops the failure, the write's own check starts the
		// statement again, and the write publishes.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const failing = failingHeadRead();
		const { id, session } = await staleSession(db);
		const store = await db.open({ lease: STILL, wrap: failing.wrap });
		failing.arm();
		const release = store.claimSession?.(id, session);
		try {
			expect(release).toBeFunction();
			await failing.reached();
			const write = outcomeOf(store.writeTextAtomic(session, transcript(id, "write")));
			await Bun.sleep(JOIN_MS);
			await failing.fail();
			const outcome = await write;
			const content = (await db.row(session))?.content;
			// The next write starts the statement again, which takes the stale row.
			await store.writeTextAtomic(session, transcript(id, "after"));
			expect({
				failure: outcome instanceof Error ? outcome.message : outcome,
				content,
				after: (await db.row(session))?.content,
			}).toEqual({ failure: ONE_SHOT, content: transcript(id, "former"), after: transcript(id, "after") });
		} finally {
			release?.();
		}
	}, 60_000);

	it("a write that starts the statement again, and one queued behind it, are refused once a bound set meanwhile passes", async () => {
		// If this regresses, the write that started the statement waits for it until the statement's own bound ends, and
		// the queued write waits behind it past the bound.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const failing = failingHeadRead();
		const { id, session, stale } = await staleSession(db);
		const store = await db.open({ lease: STILL, wrap: failing.wrap });
		const unlock = await lockedRow(db, id);
		failing.arm();
		const release = store.claimSession?.(id, session);
		try {
			expect(release).toBeFunction();
			// The claim's own statement fails before it reaches the lock; the first write starts it again, and it waits for
			// the lock.
			await failing.reached();
			await failing.fail();
			await Bun.sleep(JOIN_MS);
			const refused = { refused: SessionLeaseFenceTimeoutError.name, stillRunning: true, inBound: true };
			expect({
				...(await aheadAndQueued(store, id, session)),
				content: (await db.row(session))?.content,
				holder: (await db.leases(id))[0]?.holder,
			}).toEqual({ ahead: refused, queued: refused, content: transcript(id, "former"), holder: stale.holder });
		} finally {
			await unlock();
			release?.();
		}
	}, 60_000);

	it("a write that starts the statement again under a bound already set, whose read of the session's head is held past it, is refused once that bound passes, as is one queued behind it", async () => {
		// If this regresses, the write that started the statement waits for it past the bound, as the statement's read of
		// the session's head comes before any lock wait the bound limits, and the queued write waits behind it.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const failing = failingHeadRead();
		const { id, session, stale } = await staleSession(db);
		const store = await db.open({ lease: STILL, wrap: failing.wrap });
		failing.arm();
		const release = store.claimSession?.(id, session);
		let held: HeldRead | undefined;
		try {
			expect(release).toBeFunction();
			// The claim's own statement fails, and its failure clears it from the claim; the bound is set before the next
			// write comes.
			await failing.reached();
			await failing.fail();
			await Bun.sleep(JOIN_MS);
			const boundAt = performance.now();
			store.boundLeaseWait?.(session, boundAt + LATER_BOUND_MS);
			held = failing.hold();
			const ahead = outcomeOf(store.writeTextAtomic(session, transcript(id, "ahead")));
			// The first write starts the statement again, whose read of the session's head waits.
			await held.reached;
			const queued = outcomeOf(store.writeTextAtomic(session, transcript(id, "queued")));
			// A write that waits for the held read ends only once it goes on: send it on well after the bound.
			const sending = Bun.sleep(LATER_BOUND_MS + SLACK_MS + 1_000).then(() => held?.release());
			const [first, second] = await Promise.all([endedAfterBound(ahead, boundAt), endedAfterBound(queued, boundAt)]);
			const content = (await db.row(session))?.content;
			const holder = (await db.leases(id))[0]?.holder;
			held.release();
			await sending;
			const refused = { refused: SessionLeaseFenceTimeoutError.name, stillRunning: true, inBound: true };
			expect({ ahead: first, queued: second, content, holder }).toEqual({
				ahead: refused,
				queued: refused,
				content: transcript(id, "former"),
				holder: stale.holder,
			});
			// The statement goes on once its read does, and takes the stale row; the next write runs.
			await until(
				async () => {
					const [row] = await db.leases(id);
					return row !== undefined && row.holder !== stale.holder;
				},
				5_000,
				{ what: "the claim statement to take the stale row" },
			);
			store.boundLeaseWait?.(session, undefined);
			await store.writeTextAtomic(session, transcript(id, "after"));
			expect((await db.row(session))?.content).toBe(transcript(id, "after"));
		} finally {
			held?.release();
			release?.();
		}
	}, 60_000);

	it("a write whose bound passed before it starts the statement again waits for the statement and runs", async () => {
		// If this regresses, a write with no wait left, as a session's send after the end of its retry, is refused as it
		// starts the statement, or while that statement runs, though no lock keeps the claim out, and the session's next
		// entry is not stored.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const failing = failingHeadRead();
		const { id, session } = await staleSession(db);
		const store = await db.open({ lease: STILL, wrap: failing.wrap });
		failing.arm();
		const release = store.claimSession?.(id, session);
		try {
			expect(release).toBeFunction();
			// The claim's own statement fails, and its failure clears it from the claim; the bound has passed when the
			// write comes.
			await failing.reached();
			await failing.fail();
			store.boundLeaseWait?.(session, performance.now());
			await Bun.sleep(JOIN_MS);
			// The statement the write starts reads the session's head first: that read is held a while, so the write's
			// lease wait, past its end, sees the statement running, which the write started itself.
			const held = failing.hold();
			const write = outcomeOf(store.writeTextAtomic(session, transcript(id, "late")));
			await held.reached;
			await Bun.sleep(JOIN_MS);
			held.release();
			const outcome = await write;
			expect({ outcome, content: (await db.row(session))?.content }).toEqual({
				outcome: undefined,
				content: transcript(id, "late"),
			});
		} finally {
			release?.();
		}
	}, 60_000);
});

// A lease whose held claim lapses soon once no heartbeat is answered: 1500 ms after the last answered one was sent.
const LAPSING = { expiryMs: 2_000, heartbeatMs: 500 };

describe.skipIf(!PG_DIRECT_URL)("a write on one connection that its own claim statement holds (postgres)", () => {
	it("a rename whose source's claim has lapsed is refused once the destination's bound passes, with no wait to confirm the source", async () => {
		// If this regresses, the rename's check waits for the source's lapse until the bound and then confirms the source's
		// claim, which needs the connection that the destination's claim statement holds until its own bound ends.
		await using closing = new AsyncDisposableStack();
		const one = closing.adopt(new SQL(POSTGRES_URL ?? "", { max: 1 }), client => client.close());
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const source = await staleSession(db);
		const destination = await staleSession(db);
		const store = await db.open({ lease: LAPSING, wrap: () => one });
		const [connection] = (await one.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
		if (!connection) throw new Error("the store's connection gave no server process id");
		const releases: Array<(() => void) | null | undefined> = [];
		let unlock: (() => Promise<void>) | undefined;
		try {
			// The source's claim is held: a write under it lands.
			releases.push(store.claimSession?.(source.id, source.session));
			await store.writeTextAtomic(source.session, transcript(source.id, "held"));
			// The destination's claim statement waits for a lock of its stale row on the one connection, so no heartbeat
			// of the source's claim is answered, and that claim lapses.
			unlock = await lockedRow(db, destination.id);
			releases.push(store.claimSession?.(destination.id, destination.session));
			expect(releases).toEqual([expect.any(Function), expect.any(Function)]);
			await until(() => waitsForLock(db, connection.pid), 5_000, {
				what: "the destination's claim statement to wait for the lock",
				pollMs: 5,
			});
			await Bun.sleep(LAPSING.expiryMs - LAPSING.heartbeatMs + 100);
			const boundAt = performance.now();
			store.boundLeaseWait?.(destination.session, boundAt + LATER_BOUND_MS);
			expect({
				...(await endedAfterBound(outcomeOf(store.rename(source.session, destination.session)), boundAt)),
				source: (await db.row(source.session))?.content,
				destination: (await db.row(destination.session))?.content,
			}).toEqual({
				refused: SessionLeaseFenceTimeoutError.name,
				stillRunning: true,
				inBound: true,
				source: transcript(source.id, "held"),
				destination: transcript(destination.id, "former"),
			});
		} finally {
			await unlock?.();
			for (const release of releases) release?.();
		}
	}, 60_000);

	it("a streamed rewrite that waits for a claim statement which fails before the write stages anything fails with that failure at once, starting no statement again", async () => {
		// If this regresses, the write's cleanup checks the claims again, which starts the statement again, and the read
		// back after the failure waits for the connection that statement holds while its read of the session's head waits.
		await using closing = new AsyncDisposableStack();
		const one = closing.adopt(new SQL(POSTGRES_URL ?? "", { max: 1 }), client => client.close());
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const failing = failingHeadRead();
		const filler = "x".repeat(1_100_000);
		const { id, session } = await staleSession(db, filler);
		const store = await db.open({ lease: STILL, wrap: () => failing.wrap(one) });
		failing.arm();
		const release = store.claimSession?.(id, session);
		let held: HeldRead | undefined;
		try {
			expect(release).toBeFunction();
			await failing.reached();
			const lines = transcript(id, `edited${filler}`).split(/(?<=\n)/);
			const expectedSize = Buffer.byteLength(transcript(id, `former${filler}`));
			const write = outcomeOf(store.writeLinesAtomic(session, lines, { expectedSize }));
			await Bun.sleep(JOIN_MS);
			// The next read of the session's head, which a statement started again sends first, waits.
			held = failing.hold();
			const failedAt = performance.now();
			await failing.fail();
			// A write that waits for the held read ends only once it goes on: send it on well after the slack.
			const sending = Bun.sleep(SLACK_MS + 1_000).then(() => held?.release());
			const outcome = await write;
			const endedMs = performance.now() - failedAt;
			held.release();
			await sending;
			expect({
				failure: outcome instanceof Error ? outcome.message : outcome,
				inTime: endedMs < SLACK_MS,
				content: (await db.row(session))?.content,
			}).toEqual({ failure: ONE_SHOT, inTime: true, content: expect.stringContaining('"content":"former') });
		} finally {
			held?.release();
			release?.();
		}
	}, 60_000);
});

/** A client wrapper from {@link unansweredCommit}, and its switches. */
interface UnansweredCommit {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/**
	 * Fail the next `COMMIT` of a transaction that wrote, after it commits: with `of`, of one that sent a statement `of`
	 * matches. With `readsFail`, the statements after it fail too.
	 */
	arm(readsFail?: boolean, of?: RegExp): void;
	/** Let statements through again. */
	answer(): void;
	/** How many commits were failed so far. */
	injected(): number;
	/** How many statements other than a `ROLLBACK` were sent since the last failed commit. */
	sentAfter(): number;
}

/**
 * A wrapper of a PostgreSQL client, where the store sends each `COMMIT` itself. Once armed, the next `COMMIT` of a
 * transaction that wrote commits, and then fails as a connection that ended before the answer came would, so the store
 * cannot tell whether the write landed. Armed with `readsFail`, every statement after it fails the same way (a
 * transaction's `BEGIN` and `ROLLBACK` aside) until `answer()`, so the read that would tell fails too.
 */
function unansweredCommit(): UnansweredCommit {
	let armed = false;
	let readsFail = false;
	let commitOf: RegExp | undefined;
	let failing = false;
	let injected = 0;
	let sentAfter = 0;
	const inject = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let wrote = false;
		let matched = false;
		return {
			async unsafe(query, values) {
				if (injected > 0 && !/^\s*ROLLBACK\b/i.test(query)) sentAfter++;
				if (failing && !/^\s*(?:BEGIN|ROLLBACK)\b/i.test(query)) throw new Error(UNANSWERED);
				if (/^\s*BEGIN\b/i.test(query)) {
					wrote = false;
					matched = false;
				}
				if (/\b(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\S+\s+SET)\b/i.test(query)) wrote = true;
				if (commitOf?.test(query)) matched = true;
				const result = await connection.unsafe(query, values);
				if (armed && wrote && (!commitOf || matched) && /^\s*COMMIT\s*$/i.test(query)) {
					armed = false;
					failing = readsFail;
					injected++;
					sentAfter = 0;
					throw new Error(UNANSWERED);
				}
				return result;
			},
		};
	};
	return {
		wrap: client => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(inject(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, inject),
		}),
		arm(withReadsFailing = false, of?: RegExp) {
			armed = true;
			readsFail = withReadsFailing;
			commitOf = of;
		},
		answer() {
			failing = false;
		},
		injected: () => injected,
		sentAfter: () => sentAfter,
	};
}

describe.skipIf(!POSTGRES_URL)("a write whose commit was sent and not answered (postgres)", () => {
	/** A store through `lost` that holds the claim of a new session, whose transcript is `before`. */
	async function claimedSession(db: LeaseDb, lost: UnansweredCommit) {
		const store = await db.open({ lease: STILL, wrap: lost.wrap });
		const id = crypto.randomUUID();
		const session = sessionPath(db, id);
		const release = await store.acquireSessionClaim?.(id, session);
		expect(release).toBeFunction();
		const before = transcript(id, "before");
		await store.writeText(session, before);
		return { store, id, session, before, release };
	}

	it("control: an atomic rewrite and a delete whose commits landed are read back", async () => {
		// If this regresses, a write that may have landed is not read back: the rewrite fails though it landed, and the
		// delete keeps the history of a session whose transcript went. The delete reports its error all the same.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const lost = unansweredCommit();
		const { store, id, session, release } = await claimedSession(db, lost);
		try {
			lost.arm();
			const rewritten = await outcomeOf(store.writeTextAtomic(session, transcript(id, "rewritten")));
			const afterRewrite = { content: (await db.row(session))?.content, readBack: lost.sentAfter() > 0 };
			lost.arm();
			const deleted = await outcomeOf(store.deleteSessionWithArtifacts(session));
			expect({
				rewritten,
				afterRewrite,
				deleted: deleted instanceof Error ? deleted.message : deleted,
				afterDelete: { row: await db.row(session), readBack: lost.sentAfter() > 0 },
				injected: lost.injected(),
			}).toEqual({
				rewritten: undefined,
				afterRewrite: { content: transcript(id, "rewritten"), readBack: true },
				deleted: UNANSWERED,
				afterDelete: { row: undefined, readBack: true },
				injected: 2,
			});
		} finally {
			release?.();
		}
	}, 60_000);

	it("control: a session manager's rewrite whose commit landed, and which the store could not read back, is read back by the manager", async () => {
		// If this regresses, the manager reads no body back after a failure other than a lease check's: the rewrite fails
		// though its body landed.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const lost = unansweredCommit();
		const { id, session } = await staleSession(db);
		const store = await db.open({ lease: STILL, wrap: lost.wrap });
		const release = store.claimSession?.(id, session);
		expect(release).toBeFunction();
		const manager = await SessionManager.open(session, path.dirname(session), store, { suppressBreadcrumb: true });
		try {
			// The store's own read back fails as its commit did; the manager's read comes once the store's write failed,
			// and is answered.
			let storeWrite: unknown;
			const writeLines = store.writeLinesAtomic.bind(store);
			const watched: Pick<SqlSessionStorage, "writeLinesAtomic"> = store;
			watched.writeLinesAtomic = async (file, lines, options) => {
				try {
					return await writeLines(file, lines, options);
				} catch (err) {
					storeWrite = err;
					throw err;
				} finally {
					lost.answer();
				}
			};
			editStoredTurn(manager, "rewritten");
			// The commit of the transcript's row, not that of the parts a streamed rewrite stages before it. On PostgreSQL
			// the store names each table with its schema.
			lost.arm(true, new RegExp(`\\bINSERT\\s+INTO\\s+(?:"[^"]+"\\.)?${db.table}\\s`, "i"));
			const rewritten = await outcomeOf(manager.rewriteEntries());
			expect({
				rewritten,
				storeRejected: storeWrite instanceof Error,
				readBack: lost.sentAfter() > 0,
				injected: lost.injected(),
				content: (await db.row(session))?.content,
			}).toEqual({
				rewritten: undefined,
				storeRejected: true,
				readBack: true,
				injected: 1,
				content: expect.stringContaining('"content":"rewritten"'),
			});
		} finally {
			await manager.close().catch(() => undefined);
			release?.();
		}
	}, 60_000);

	it("a send of the same body after it, refused by its lease check, is refused; the next send finds the body and resolves", async () => {
		// The refused send reads nothing back; a body an earlier send left is found by the next send, whose size check
		// the stored body fails, and which then reads it back.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		const lost = unansweredCommit();
		const { store, id, session, before, release } = await claimedSession(db, lost);
		const body = transcript(id, "the body that is sent again");
		const expectedSize = Buffer.byteLength(before);
		let unlock: (() => Promise<void>) | undefined;
		try {
			// The first send lands, and neither its answer nor the read that would tell comes.
			lost.arm(true);
			const first = await rejection(store.writeTextAtomic(session, body, { expectedSize }));
			lost.answer();
			const afterFirst = (await db.row(session))?.content;
			// A lock of the lease row keeps the second send's lease check waiting past its bound.
			unlock = await lockedRow(db, id);
			const second = await rejection(store.writeTextAtomic(session, body, { expectedSize }));
			await unlock();
			const third = await outcomeOf(store.writeTextAtomic(session, body, { expectedSize }));
			expect({
				first: first instanceof SessionLeaseFenceTimeoutError,
				afterFirst,
				second: second instanceof SessionLeaseFenceTimeoutError,
				third,
				content: (await db.row(session))?.content,
				injected: lost.injected(),
			}).toEqual({ first: false, afterFirst: body, second: true, third: undefined, content: body, injected: 1 });
		} finally {
			await unlock?.();
			release?.();
		}
	}, 60_000);
});
