/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) section 5 rows of the index's read side: which keys a read
 * covers, and which keys a delete's outcome names.
 *
 * - Refresh coverage: a create rolls back, its reply lost and its settle answering `void` at once, so the store holds
 *   the key as unconfirmed with no entry. A refresh of its directory, and a refresh of every path, confirm it absent,
 *   as a refresh of its path does (the control).
 * - Late delete target: a prefix delete waits after its preflight, before its lock; a peer then commits a child under
 *   the prefix, which the delete's lock takes. On a server engine a refresh of the child starts then, and its answer
 *   (the child present) is held until the delete ended. A `written` delete sets the child absent under the read fence,
 *   so that older refresh cannot install it; a delete whose reply is lost (settle blocked) marks the child with the
 *   rest of its target set. Control: the child is present at the preflight.
 * - Tree copy: a child's create commits and loses its reply while its settle is blocked, so the store holds the child
 *   as unconfirmed with no entry. The copy of its tree copies it or names it in its error, never leaves it out. Control:
 *   the create's reply is heard.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexUnconfirmedError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { copyTranscriptTree, TranscriptTreeCopyError } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { answerOf, faulted, journalWrite } from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

/** A canonical session id, from `n`. */
function sessionId(n: number): string {
	return `01a1f900-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** The typed error's name when `call` throws it, else what it answered. */
function syncName(call: () => unknown): string {
	try {
		return String(call());
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

/** A hold on a store's client: the first statement `when` accepts waits, before it is sent or after its answer. */
interface Hold {
	when: ((query: string, values: readonly unknown[]) => boolean) | undefined;
	readonly after: boolean;
	readonly reached: PromiseWithResolvers<void>;
	readonly release: PromiseWithResolvers<void>;
}

function hold(after: boolean): Hold {
	return { when: undefined, after, reached: Promise.withResolvers(), release: Promise.withResolvers() };
}

/** `client` with `holds` on every path a store sends a statement on: the client, its transactions, reserved connections. */
function holdingClient(client: SqlSessionStorageClient, holds: readonly Hold[]): SqlSessionStorageClient {
	const through = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			const held = holds.find(candidate => candidate.when?.(query, values ?? []));
			if (!held) return executor.unsafe(query, values);
			held.when = undefined;
			if (!held.after) {
				held.reached.resolve();
				await held.release.promise;
				return executor.unsafe(query, values);
			}
			const rows = await executor.unsafe(query, values);
			held.reached.resolve();
			await held.release.promise;
			return rows;
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: through(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(through(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: through(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/**
 * Wait for `promise`; a setup that does not get there in `ms` did not reach the row's state. The timer is a hang guard
 * only (the wait ends at the signal), so a row whose hold never fires reports UNKNOWN instead of its test timeout.
 */
async function reach(what: string, promise: Promise<void>, ms = 30_000): Promise<void> {
	const timeout = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => timeout.resolve("timeout"), ms);
	try {
		if ((await Promise.race([promise.then(() => "reached" as const), timeout.promise])) !== "reached") {
			throw new Error(`UNKNOWN: ${what} was not reached in ${ms} ms`);
		}
	} finally {
		clearTimeout(timer);
	}
}

/** How a refresh covers the unconfirmed key: by its path, by its directory, or every path. */
type RefreshKind = "path" | "dir" | "whole";

/**
 * A create of a new key that rolls back, its reply lost and its settle answering `void` at once (the key is then
 * unconfirmed with no index entry and no row); then the refresh of `kind`. Answers what the index holds for the key.
 */
async function refreshAfterVoid(db: LeaseDb, adapter: SqlSessionStorageAdapter, n: number, kind: RefreshKind) {
	const id = sessionId(300 + n);
	const file = db.dir.join("sessions", `-r3-${kind}-`, `2026-12-31T00-00-00-000Z_${id}.jsonl`);
	const { store, fault } = await faulted(db, adapter, file);
	fault.armed = true;
	fault.rollBack = true;
	const created = await answerOf(store.writeText(file, transcript(id, "the create that rolls back", "/r3")));
	if (created.answer !== SessionWriteVoidError.name) {
		throw new Error(`UNKNOWN: the create of ${file} did not end void (${created.answer})`);
	}
	if (!store.isUnconfirmed!(file) || (await db.row(file)) !== undefined) {
		throw new Error(`UNKNOWN: ${file} is not an unconfirmed key with no row`);
	}
	if (kind === "path") await store.refresh({ paths: [file] });
	else if (kind === "dir") await store.refresh({ dirs: [path.dirname(file)] });
	else await store.refresh();
	return { unconfirmed: store.isUnconfirmed!(file), exists: syncName(() => store.existsSync(file)) };
}

/**
 * A prefix delete of a session, held after its preflight and before its lock (at its receipt gate on a server engine,
 * at its `BEGIN IMMEDIATE` on SQLite, which runs one writer at a time); its child is committed by a peer before the
 * delete (`late` false) or while it waits (`late` true). On a server engine a refresh of the child then starts and its
 * answer is held until the delete ended. With `lose`, the delete's reply is lost and its settle blocked.
 */
async function deleteWithLateTarget(
	db: LeaseDb,
	adapter: SqlSessionStorageAdapter,
	n: number,
	{ late, lose }: { late: boolean; lose: boolean },
) {
	const id = sessionId(400 + n);
	const file = db.dir.join("sessions", `-r4-${n}-`, `2026-12-31T00-00-00-000Z_${id}.jsonl`);
	const child = `${file.slice(0, -".jsonl".length)}/child.jsonl`;
	const gate = hold(false);
	const answer = hold(true);
	const fault = lostReplyFault(adapter, journalWrite(file), { sqliteAfterCommit: true });
	const store = await db.open({
		claims: false,
		wrap: client => lostReplyClient(holdingClient(client, [gate, answer]), adapter, fault),
	});
	const peer = await db.open({ claims: false });
	await peer.writeText(file, transcript(id, "the session", "/r4"));
	const createChild = async (): Promise<void> => {
		await peer.writeText(child, transcript(sessionId(450 + n), "the child", "/r4"));
		await peer.drain();
	};
	if (!late) await createChild();
	await peer.drain();
	const heldRefresh = adapter !== "sqlite";
	try {
		gate.when =
			adapter === "sqlite" ? query => /^\s*BEGIN IMMEDIATE\b/i.test(query) : query => query.includes("_reqs");
		if (lose) {
			fault.armed = true;
			fault.blockSettle = true;
		}
		const deleting = store.deleteSessionWithArtifacts(file).then(
			done => ({ done, error: undefined }),
			(error: unknown) => ({ done: undefined, error }),
		);
		await reach("the delete's wait after its preflight", gate.reached.promise);
		if (late) await createChild();
		let refreshing: Promise<void> | undefined;
		if (heldRefresh) {
			answer.when = (query, values) =>
				/^\s*SELECT\b/i.test(query) && (values.includes(child) || query.includes(child));
			refreshing = store.refresh({ paths: [child] });
			await reach("the child's refresh answer", answer.reached.promise);
		}
		gate.release.resolve();
		const deleted = await deleting;
		const outcome =
			deleted.done?.journal.outcome ?? (deleted.error instanceof Error ? deleted.error.name : String(deleted.error));
		const removed = deleted.done?.journal.result?.paths ?? [];
		const expected = lose ? SessionWriteOutcomeUnknownError.name : "written";
		if (outcome !== expected) throw new Error(`UNKNOWN: the delete answered ${outcome}, not ${expected}`);
		if (!lose && !removed.includes(child)) {
			throw new Error(`UNKNOWN: the delete's result does not name the child (${removed.join(", ")})`);
		}
		if ((await db.row(child)) !== undefined) throw new Error("UNKNOWN: the database still holds the child");
		answer.release.resolve();
		await refreshing;
		return { unconfirmed: store.isUnconfirmed!(child), exists: syncName(() => store.existsSync(child)) };
	} finally {
		gate.release.resolve();
		answer.release.resolve();
		fault.blockSettle = false;
	}
}

/**
 * A child's create under a session's tree; with `lose` its reply is lost after it committed and its settle is blocked.
 * Then the copy of the tree: the keys it copied and the keys its error names.
 */
async function copyAfterCreate(db: LeaseDb, adapter: SqlSessionStorageAdapter, n: number, lose: boolean) {
	const dir = db.dir.join("sessions", `-r5-${n}-`);
	const stem = path.join(dir, `2026-12-31T00-00-00-000Z_${sessionId(500 + n)}`);
	const toDir = path.join(dir, `2026-12-31T00-00-01-000Z_${sessionId(510 + n)}`);
	const child = `${stem}/child.jsonl`;
	const { store, fault } = await faulted(db, adapter, child);
	fault.armed = lose;
	fault.blockSettle = true;
	const created = await answerOf(store.writeText(child, transcript(sessionId(520 + n), "the child", "/r5")));
	const expected = lose ? SessionWriteOutcomeUnknownError.name : "written";
	if (created.answer !== expected) throw new Error(`UNKNOWN: the child's create answered ${created.answer}`);
	if ((await db.row(child)) === undefined) throw new Error("UNKNOWN: the database holds no child");
	if (lose && !store.isUnconfirmed!(child)) throw new Error("UNKNOWN: the child is not unconfirmed");
	try {
		const copied = await copyTranscriptTree(store, stem, toDir);
		return { named: copied.some(({ from }) => from === child) };
	} catch (error) {
		if (!(error instanceof TranscriptTreeCopyError)) {
			throw new Error(`UNKNOWN: the copy threw ${error instanceof Error ? error.name : String(error)}`);
		}
		return {
			named: [...error.copied, ...error.failures].some(({ from }) => from === child),
		};
	} finally {
		fault.blockSettle = false;
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 index reads (${adapter})`, () => {
		it("refresh coverage: a directory refresh and a whole refresh confirm an unconfirmed key that has no row", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const confirmedAbsent = { unconfirmed: false, exists: "false" };
			expect({
				dir: await refreshAfterVoid(db, adapter, 2, "dir"),
				whole: await refreshAfterVoid(db, adapter, 3, "whole"),
			}).toEqual({ dir: confirmedAbsent, whole: confirmedAbsent });
		}, 60_000);

		it("refresh coverage, control: a refresh of the key's path confirms it", async () => {
			await using db = await openLeaseDb(adapter, url!);
			expect(await refreshAfterVoid(db, adapter, 1, "path")).toEqual({ unconfirmed: false, exists: "false" });
		}, 60_000);

		// Not on SQLite: there a peer's create did not commit while the delete waited before its `BEGIN IMMEDIATE` (the
		// row ran into its time limit at 66122982), so the late target is not reached. The controls run there.
		it.skipIf(adapter === "sqlite")(
			"late delete target: a written delete sets a child found at its lock absent; an older refresh does not install it",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				expect(await deleteWithLateTarget(db, adapter, 1, { late: true, lose: false })).toEqual({
					unconfirmed: false,
					exists: "false",
				});
			},
			90_000,
		);

		it("late delete target, control: the child present at the preflight", async () => {
			await using db = await openLeaseDb(adapter, url!);
			expect(await deleteWithLateTarget(db, adapter, 2, { late: false, lose: false })).toEqual({
				unconfirmed: false,
				exists: "false",
			});
		}, 90_000);

		it.skipIf(adapter === "sqlite")(
			"late delete target: a delete whose reply is lost marks a child found at its lock",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				expect(await deleteWithLateTarget(db, adapter, 3, { late: true, lose: true })).toEqual({
					unconfirmed: true,
					exists: SessionIndexUnconfirmedError.name,
				});
			},
			90_000,
		);

		it("late delete target, control: a delete whose reply is lost marks the child present at the preflight", async () => {
			await using db = await openLeaseDb(adapter, url!);
			expect(await deleteWithLateTarget(db, adapter, 4, { late: false, lose: true })).toEqual({
				unconfirmed: true,
				exists: SessionIndexUnconfirmedError.name,
			});
		}, 90_000);

		it("tree copy: a committed child whose create is unconfirmed is copied or named", async () => {
			await using db = await openLeaseDb(adapter, url!);
			expect(await copyAfterCreate(db, adapter, 1, true)).toEqual({ named: true });
		}, 60_000);

		it("tree copy, control: the create's reply heard", async () => {
			await using db = await openLeaseDb(adapter, url!);
			expect(await copyAfterCreate(db, adapter, 2, false)).toEqual({ named: true });
		}, 60_000);
	});
}
