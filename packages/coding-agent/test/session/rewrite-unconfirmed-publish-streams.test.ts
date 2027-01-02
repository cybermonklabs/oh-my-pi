/**
 * A full rewrite of a long session whose publish cannot be confirmed (the database committed the streamed write,
 * then the answer of its `COMMIT` was lost, as a dropped connection loses it) answers from the request's receipt,
 * not from the stored bytes: a `COMMIT` with no answer is settled at once by the request's id, and a store that keeps
 * receipts reads no bytes back. The settle reads one receipt row, so no step of it takes the transcript back: no
 * string or buffer the storage takes back from its backend may hold more than 16 MiB of a 24 MiB transcript, with the
 * spool usable and without it. The rewrite's key is then unconfirmed until a read, and a reconcile confirms the
 * rewrite's size.
 *
 * The fault is on the store's SQL client (sql-lost-reply-fault.ts): a failure raised above the store names no
 * request, so nothing could settle it. Runs on SQLite, each case on a database file of its own that it removes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { pathUnderRegularFile } from "../helpers/spool-unusable";
import { dropSessionStoreTables, openTestSqlClient } from "../helpers/sql-session-storage";
import { BackendWatch, openWatched } from "../helpers/watched-session-store";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { journalWrite } from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";

const MiB = 1024 * 1024;
const BOUND = 16 * MiB;
const TIMEOUT = 300_000;
const TIMESTAMP = "2026-11-24T00:00:00.000Z";
const ID = "01a20f00-0000-7000-8000-00000000c011";
const SESSION = `/sessions/-project-/2026-11-24T00-00-00-000Z_${ID}.jsonl`;

function transcriptLines(title: string, words: string, bytes: number): string[] {
	const lines = [
		serializeTitleSlot({ title, source: "user", updatedAt: TIMESTAMP }),
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: ID, timestamp: TIMESTAMP, cwd: "/project" })}\n`,
	];
	let total = Buffer.byteLength(lines.join(""));
	let parentId: string | null = null;
	for (let n = 0; total < bytes; n++) {
		const text = `${n} ${words.repeat(400)}`;
		const message =
			n % 2 === 0
				? { role: "user", content: text, timestamp: n }
				: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: n };
		const line = `${JSON.stringify({ type: "message", id: `m${n}`, parentId, timestamp: TIMESTAMP, message })}\n`;
		lines.push(line);
		total += Buffer.byteLength(line);
		parentId = `m${n}`;
	}
	return lines;
}

const REWRITE = transcriptLines("Long session", "the session keeps working through the module tree; ", 24 * MiB);
const OLDER = transcriptLines("Older title", "an older copy of the session; ", 2 * MiB).join("");

const originalTmpdir = process.env.TMPDIR;

describe("a full rewrite whose publish cannot be confirmed (sqlite)", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		if (originalTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = originalTmpdir;
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	for (const spool of ["usable", "under a regular file"] as const) {
		it(
			`checks the stored copy in parts, never as one value, with the spool ${spool}`,
			async () => {
				const watch = new BackendWatch();
				const fault = lostReplyFault("sqlite", journalWrite(SESSION), { sqliteAfterCommit: true });
				const dir = TempDir.createSync("@omp-unconfirmed-db-");
				const client = openTestSqlClient(`sqlite:${dir.join("sessions.sqlite")}`);
				const table = `omp_unconfirmed_${process.pid}_${Date.now().toString(36)}`;
				const storage = await openWatched(
					SqlSessionStorage,
					() =>
						SqlSessionStorage.create({
							client: lostReplyClient(client, "sqlite", fault),
							adapter: "sqlite",
							table,
							leaseTable: `${table}_leases`,
						}),
					watch,
				);
				cleanups.push(async () => {
					await storage.drain().catch(() => {});
					await dropSessionStoreTables(client, table, `${table}_leases`);
					await client.end();
					dir.removeSync();
				});
				await storage.writeText(SESSION, OLDER);
				await storage.drain();
				vi.spyOn(logger, "warn").mockImplementation(() => {});
				vi.spyOn(logger, "error").mockImplementation(() => {});
				if (spool !== "usable") {
					const scratch = TempDir.createSync("@omp-unconfirmed-tmp-");
					cleanups.push(() => scratch.removeSync());
					process.env.TMPDIR = pathUnderRegularFile(scratch);
				}

				watch.start();
				fault.armed = true;
				const outcome = await storage
					.writeLinesAtomic(SESSION, REWRITE, { expectedSize: Buffer.byteLength(OLDER) })
					.then(
						answer => (answer ? answer.outcome : "no outcome"),
						(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				fault.armed = false;
				const { bytes, what } = watch.stop();

				// The write committed and its answer was lost; its receipt says done: replayed.
				expect({ outcome, lost: fault.lost }).toEqual({ outcome: "replayed", lost: 1 });
				// ... without taking the whole stored transcript back as one value.
				expect({ bytes, what, bounded: bytes <= BOUND }).toMatchObject({ bounded: true });
				// The index holds no size from before the rewrite: the key is unconfirmed until a read confirms the rewrite.
				const size = Buffer.byteLength(REWRITE.join(""));
				expect(storage.isUnconfirmed?.(SESSION)).toBe(true);
				await storage.reconcile?.([SESSION]);
				expect(storage.statSync(SESSION).size).toBe(size);
			},
			TIMEOUT,
		);
	}
});
