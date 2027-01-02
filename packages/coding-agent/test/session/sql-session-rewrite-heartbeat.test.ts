/**
 * A whole rewrite of a large transcript on a PostgreSQL store must leave the event loop to the lease heartbeat. Its
 * entries used to be serialized in one synchronous pass: on a 734 MB transcript that held the loop for 26 to 44 s in a
 * pod, past the time one heartbeat proves a claim, and the store refused each write whose lease check was answered
 * in that time. Here a serializer slowed to 60 ms an entry stands in for the size. PostgreSQL only, when
 * `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as persistence from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { SessionLeaseFenceTimeoutError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type LeaseDb, openLeaseDb, reserveWrapped, transcript, until, userTurn } from "./sql-session-lease-fixture";

const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
const SMALL_ID = "01a1f100-0000-7000-8000-0000000a0001";
const LARGE_ID = "01a1f100-0000-7000-8000-0000000a0002";
/** One heartbeat proves a claim for 1.75 s; the slowed rewrite takes 2.4 s. */
const LEASE = { expiryMs: 2000, heartbeatMs: 250 };
const PROVEN_MS = LEASE.expiryMs - LEASE.heartbeatMs;
const SLOW_MARK = "slowly-serialized";
const SLOW_ENTRY_MS = 60;
const SLOW_ENTRIES = 40;

afterEach(() => {
	vi.restoreAllMocks();
});

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2027-01-02T00-00-00-000Z_${id}.jsonl`);
}

/** A transcript of 4.2 MB: {@link SLOW_ENTRIES} user turns of 105 kB, each marked for the slowed serializer. */
function largeTranscript(id: string): string {
	const timestamp = "2027-01-02T00:00:00.000Z";
	const entries: object[] = [{ type: "session", version: 3, id, timestamp, cwd: "/project" }];
	const entryId = (index: number) => `e${index.toString(16).padStart(7, "0")}`;
	for (let index = 0; index < SLOW_ENTRIES; index++) {
		entries.push({
			type: "message",
			id: entryId(index),
			parentId: index === 0 ? null : entryId(index - 1),
			timestamp,
			message: { role: "user", content: `${SLOW_MARK} ${index} ${"x".repeat(105_000)}`, timestamp: 1 },
		});
	}
	return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

/**
 * While `on` says so, serializing a marked entry takes {@link SLOW_ENTRY_MS} more, on the event loop. Returns the count
 * of marked entries serialized so far.
 */
function slowSerializer(on: () => boolean): { readonly calls: number } {
	const serialize = persistence.persistedEntryText;
	const counted = { calls: 0 };
	spyOn(persistence, "persistedEntryText").mockImplementation((entry, blobs) => {
		const text = serialize(entry, blobs);
		if (on() && text.includes(SLOW_MARK)) {
			counted.calls++;
			const end = performance.now() + SLOW_ENTRY_MS;
			while (performance.now() < end) {
				// The serializer's work, held on the event loop.
			}
		}
		return text;
	});
	return counted;
}

/**
 * A client that runs `hook` once, when armed, as the answer to the next lease check (`FOR SHARE`) of session
 * `sessionId` reaches the store, before the store reads it; and that notes when each heartbeat's answer arrives.
 */
function watchedClient(db: LeaseDb, sessionId: string) {
	let hook: (() => void) | undefined;
	const heartbeats: number[] = [];
	const fence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE .* FOR SHARE`);
	const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = `);
	const watch = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			const answer = Promise.resolve(connection.unsafe(query, values));
			if (heartbeat.test(query)) {
				return answer.then(rows => {
					// A simple query of several statements answers one result each: the update's rows come third from
					// the end (update, the rows it found held, COMMIT). Only a row it returned had its claim refreshed.
					const updated = Array.isArray(rows) && rows.length > 0 && rows.every(Array.isArray) ? rows.at(-3) : rows;
					if (JSON.stringify(updated ?? []).includes(LARGE_ID)) heartbeats.push(performance.now());
					return rows;
				});
			}
			const run = hook;
			if (!run || !fence.test(query) || !`${query} ${JSON.stringify(values ?? [])}`.includes(sessionId)) {
				return answer;
			}
			hook = undefined;
			return answer.then(rows => {
				run();
				return rows;
			});
		},
	});
	return {
		heartbeats,
		arm(run: () => void): void {
			hook = run;
		},
		wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(watch(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, watch),
		}),
	};
}

/** The longest time between two heartbeat answers from `from` to `to`, counting both ends. */
function longestHeartbeatGap(heartbeats: readonly number[], from: number, to: number): number {
	const marks = [from, ...heartbeats.filter(at => at > from && at < to), to];
	let gap = 0;
	for (let index = 1; index < marks.length; index++) gap = Math.max(gap, marks[index]! - marks[index - 1]!);
	return gap;
}

/** A manager of the large transcript of session {@link LARGE_ID}, claimed and with its body confirmed durable. */
async function openLarge(db: LeaseDb, storage: SqlSessionStorage): Promise<SessionManager> {
	const file = sessionFile(db, LARGE_ID);
	await storage.writeText(file, largeTranscript(LARGE_ID));
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	await manager.claimOpenedSession({});
	await manager.flush();
	return manager;
}

describe.skipIf(!url)("a whole rewrite of a large transcript on a PostgreSQL store", () => {
	it("lets the heartbeat run, so a write whose lease check answers meanwhile lands", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const watched = watchedClient(db, SMALL_ID);
		const storage = await db.open({ lease: LEASE, wrap: watched.wrap });
		const smallFile = sessionFile(db, SMALL_ID);
		const release = await storage.acquireSessionClaim?.(SMALL_ID, smallFile);
		await storage.writeText(smallFile, transcript(SMALL_ID, "before"));
		await storage.drain();
		const large = await openLarge(db, storage);
		let slow = false;
		slowSerializer(() => slow);
		let rewriteStartedAt = 0;
		// The large session's whole rewrite starts while the small session's write waits for its lease check's answer.
		watched.arm(() => {
			rewriteStartedAt = performance.now();
			slow = true;
			// A project move leaves the large session no durable frontier: its next entry rewrites the whole file.
			large.adoptProjectJournal([]);
			large.appendMessage(userTurn("large, rewritten"));
		});
		const smallWrite = await storage.writeText(smallFile, transcript(SMALL_ID, "during the rewrite")).then(
			() => "landed",
			(error: unknown) => error,
		);
		await large.flush();
		const rewriteEndedAt = performance.now();
		slow = false;
		expect({
			smallWrite,
			smallStored: (await db.row(smallFile))?.content,
			largeStored: (await db.row(sessionFile(db, LARGE_ID)))?.content.includes("large, rewritten"),
			heartbeatKeptClaim: longestHeartbeatGap(watched.heartbeats, rewriteStartedAt, rewriteEndedAt) < PROVEN_MS,
		}).toEqual({
			smallWrite: "landed",
			smallStored: transcript(SMALL_ID, "during the rewrite"),
			largeStored: true,
			heartbeatKeptClaim: true,
		});
		expect(rewriteEndedAt - rewriteStartedAt).toBeGreaterThan(SLOW_ENTRIES * SLOW_ENTRY_MS);
		await large.close();
		release?.();
	}, 60_000);

	it("stores each entry recorded while it runs once, after the rewritten ones", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const storage = await db.open({ lease: LEASE });
		const manager = await openLarge(db, storage);
		const serialized = slowSerializer(() => true);
		manager.adoptProjectJournal([]);
		manager.appendMessage(userTurn("during 0"));
		// Each later entry is recorded once the rewrite has serialized six more of its entries, which it does only while
		// it leaves the event loop between them.
		const midRewrite: boolean[] = [];
		for (let index = 1; index <= 5; index++) {
			await until(() => serialized.calls >= index * 6, 20_000, {
				what: `${index * 6} entries serialized`,
				pollMs: 1,
			});
			midRewrite.push(serialized.calls < SLOW_ENTRIES);
			manager.appendMessage(userTurn(`during ${index}`));
		}
		await manager.flush();
		const row = await db.row(sessionFile(db, LARGE_ID));
		const stored = row?.content ?? "";
		const records = stored
			.split("\n")
			.slice(0, -1)
			.map(line => JSON.parse(line) as { type?: string; id?: string; message?: { content?: unknown } });
		const contentOf = (record: (typeof records)[number]) => String(record.message?.content ?? "");
		// The title line and the header (whose `id` is the session's) come before the entries.
		const ids = records.flatMap(record =>
			record.type === "title" || record.type === "session" || record.id === undefined ? [] : [record.id],
		);
		expect({
			midRewrite,
			endsWithNewline: stored.endsWith("\n"),
			byteLen: row?.byteLen === Buffer.byteLength(stored),
			during: records.map(contentOf).filter(content => content.startsWith("during ")),
			lastSix: records.slice(-6).map(contentOf),
			rewritten: records.filter(record => contentOf(record).startsWith(SLOW_MARK)).length,
			uniqueIds: new Set(ids).size === ids.length,
			sameEntries:
				ids.join(",") ===
				manager
					.getEntries()
					.map(entry => entry.id)
					.join(","),
		}).toEqual({
			midRewrite: [true, true, true, true, true],
			endsWithNewline: true,
			byteLen: true,
			during: ["during 0", "during 1", "during 2", "during 3", "during 4", "during 5"],
			lastSix: ["during 0", "during 1", "during 2", "during 3", "during 4", "during 5"],
			rewritten: SLOW_ENTRIES,
			uniqueIds: true,
			sameEntries: true,
		});
		await manager.close();
	}, 60_000);

	it("refuses a write whose claim lapsed on the client's clock, saying so and how old the last heartbeat was", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const watched = watchedClient(db, SMALL_ID);
		const storage = await db.open({ lease: LEASE, wrap: watched.wrap });
		const file = sessionFile(db, SMALL_ID);
		const release = await storage.acquireSessionClaim?.(SMALL_ID, file);
		await storage.writeText(file, transcript(SMALL_ID, "before"));
		await storage.drain();
		// The event loop is held past the time a heartbeat proves the claim, between the check's answer and its reading.
		watched.arm(() => {
			const end = performance.now() + PROVEN_MS + 500;
			while (performance.now() < end) {
				// Held.
			}
		});
		const refusal = await storage.writeText(file, transcript(SMALL_ID, "behind a held loop")).then(
			() => undefined,
			(error: unknown) => error,
		);
		const message = refusal instanceof Error ? refusal.message : "";
		const age = /the newest heartbeat or claim check that proves it was sent (\d+\.\d) s ago/.exec(message)?.[1];
		expect({
			fenceTimeout: refusal instanceof SessionLeaseFenceTimeoutError,
			lapsedOnClient: message.includes("lapsed on this process's own clock"),
			namesNoLock: !message.includes("waiting for a lock"),
			agePastProven: age !== undefined && Number(age) * 1000 >= PROVEN_MS,
			stored: (await db.row(file))?.content,
		}).toEqual({
			fenceTimeout: true,
			lapsedOnClient: true,
			namesNoLock: true,
			agePastProven: true,
			stored: transcript(SMALL_ID, "before"),
		});
		await storage.drain().catch(() => undefined);
		release?.();
	}, 30_000);
});
