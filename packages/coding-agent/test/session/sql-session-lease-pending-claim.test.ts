/**
 * A write under a claim whose statement is still running when the write comes: the statement waits behind another
 * transaction's lock of the session's lease row, up to the claim's own bound. The write waits for that statement no
 * longer than the write's own bound (the one `boundLeaseWait` sets, counted as an absolute time), and is then refused
 * as a lease check that timed out, changing nothing; the statement goes on within its own bound and takes the row once
 * the lock ends, and a later write runs. A statement that answers within the write's bound is waited for, and the
 * write runs. Each write is an atomic rewrite, as `SessionManager` sends refused entries again.
 *
 * A lease check that timed out refuses before the write's commit is sent, so nothing reads back whether such a write
 * landed: on PostgreSQL the claim statement holds its pool connection while it waits, and with a pool of one connection
 * that read would wait until the statement's own bound ends. A write whose commit was sent, and whose answer did not
 * come, is still read back.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseFenceTimeoutError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
	});
}

/** Whether a statement of a connection other than the fixture's own waits for a lock. */
async function waitsForLock(db: LeaseDb): Promise<boolean> {
	const waiting = await db.sql(
		"SELECT pid FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' " +
			"AND datname = current_database() AND pid <> pg_backend_pid()",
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
	readonly store: SqlSessionStorage;
	readonly session: string;
	/**
	 * Start the claim of the session, wait until its statement waits for the lock on the pool's one connection, and
	 * bound the write's lease wait from then.
	 */
	claim(): Promise<void>;
	/** Run `close` once the lock has ended, before the claim is released. */
	afterUnlock(close: () => Promise<unknown>): void;
}

/**
 * What a write that `send` makes did, when the store's pool is one connection and the claim statement holds it, waiting
 * for a lock of the stale lease row: how it ended, in what time from the claim's wait, and what the rows keep. The
 * session's user turn holds `filler` after its text.
 */
async function refusedOnOneConnection(send: (context: OneConnection) => Promise<unknown>, filler = "") {
	await using closing = new AsyncDisposableStack();
	const one = closing.adopt(new SQL(POSTGRES_URL ?? "", { max: 1 }), client => client.close());
	await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
	const { id, session, stale } = await staleSession(db, filler);
	// The store's pool is this one connection.
	const store = await db.open({ lease: STILL, wrap: () => one });
	const unlock = await lockedRow(db, id);
	const closes: Array<() => Promise<unknown>> = [];
	let release: (() => void) | null | undefined;
	let startedAt: number | undefined;
	try {
		const outcome = await outcomeOf(
			send({
				store,
				session,
				async claim() {
					release = store.claimSession?.(id, session);
					expect(release).toBeFunction();
					await until(() => waitsForLock(db), 5_000, {
						what: "the claim statement to wait for the lock",
						pollMs: 5,
					});
					startedAt = performance.now();
					store.boundLeaseWait?.(session, startedAt + ONE_CONNECTION_BOUND_MS);
				},
				afterUnlock: close => closes.push(close),
			}),
		);
		const endedMs = startedAt === undefined ? Number.NaN : performance.now() - startedAt;
		return {
			refused: outcome instanceof Error ? outcome.name : outcome,
			stillRunning: outcome instanceof Error && /still being made/.test(outcome.message),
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

// On MySQL and MariaDB the claim statement gives its connection back between its NOWAIT tries, so only PostgreSQL's
// pool can be held by it.
describe.skipIf(!POSTGRES_URL)("a write refused while its claim statement holds the one connection (postgres)", () => {
	// If one of these regresses, the refused write reads back whether it landed, and that read waits for the connection
	// until the claim statement's own bound ends.
	const refused = {
		refused: SessionLeaseFenceTimeoutError.name,
		stillRunning: true,
		inBound: true,
		staleHolder: true,
	};

	it("an atomic rewrite is refused once its bound passes, with no read back", async () => {
		const seen = await refusedOnOneConnection(async ({ store, session, claim }) => {
			await claim();
			await store.writeTextAtomic(session, "rewritten\n");
		});
		expect(seen).toEqual({ ...refused, content: expect.stringContaining('"content":"former"') });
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
		expect(seen).toEqual({ ...refused, content: expect.stringContaining('"content":"former"') });
	}, 60_000);

	// A body over one part (1 MiB) also reads the stored layout before its write, to keep the parts it leaves as they are.
	for (const { body, filler } of [
		{ body: "", filler: "" },
		{ body: " of a body over one part", filler: "x".repeat(1_100_000) },
	]) {
		it(`a session manager's rewrite${body} is refused once its bound passes, with no read before it or after`, async () => {
			const seen = await refusedOnOneConnection(async ({ store, session, claim, afterUnlock }) => {
				const manager = await SessionManager.open(session, path.dirname(session), store, {
					suppressBreadcrumb: true,
				});
				afterUnlock(() => manager.close());
				await claim();
				editStoredTurn(manager, `edited${filler}`);
				await manager.rewriteEntries();
			}, filler);
			expect(seen).toEqual({ ...refused, content: expect.stringContaining('"content":"former') });
		}, 60_000);
	}
});

/** A client wrapper from {@link unansweredCommit}, and its switches. */
interface UnansweredCommit {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/** Fail the next `COMMIT` of a transaction that wrote, after it commits; with `readsFail`, the statements after it. */
	arm(readsFail?: boolean): void;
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
	let failing = false;
	let injected = 0;
	let sentAfter = 0;
	const inject = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let wrote = false;
		return {
			async unsafe(query, values) {
				if (injected > 0 && !/^\s*ROLLBACK\b/i.test(query)) sentAfter++;
				if (failing && !/^\s*(?:BEGIN|ROLLBACK)\b/i.test(query)) throw new Error(UNANSWERED);
				if (/^\s*BEGIN\b/i.test(query)) wrote = false;
				if (/\b(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\S+\s+SET)\b/i.test(query)) wrote = true;
				const result = await connection.unsafe(query, values);
				if (armed && wrote && /^\s*COMMIT\s*$/i.test(query)) {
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
		arm(withReadsFailing = false) {
			armed = true;
			readsFail = withReadsFailing;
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
