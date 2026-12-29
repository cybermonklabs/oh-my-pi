/**
 * Opening a SQL session by path with `throwIfMissing` (as `--resume <path>`,
 * export and share do) reads the whole transcript. From the 8 MiB streaming
 * threshold on, that read is a chunked one that spans several queries, and
 * another process that holds the session may rewrite it between two of them.
 * The open must then read the transcript again and come up with one whole
 * body (the old or the new), never fail with the read race.
 *
 * Only a read over several pages can be raced: a store answers a read that
 * stays within one page from one query, which reads one version (see
 * `FIRST_PAGE_SPAN_BYTES` in sql-session-storage.ts), so the body here is past
 * the streaming threshold.
 * Each case runs against SQLite always and against PostgreSQL when
 * `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-0000000000d1";
const MiB = 1024 * 1024;
const TIMESTAMP = "2026-11-17T00:00:00.000Z";
/** A load streams a transcript of this many bytes or more (`STREAM_LOAD_THRESHOLD_BYTES` in session-loader.ts). */
const STREAM_LOAD_BYTES = 8 * MiB;
/** Pads of the body, each a 1 MiB line of its own: enough of them to take the transcript past the threshold. */
const PADS = 9;

/** A 9 MiB transcript of session {@link ID}: its header and first turn, then {@link PADS} 1 MiB lines of `fill`. */
function body(fill: string): string[] {
	return [
		transcript(ID, "first"),
		...Array.from(
			{ length: PADS },
			(_, n) =>
				`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp: TIMESTAMP, data: fill.repeat(MiB) })}\n`,
		),
	];
}

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SessionManager.open of a SQL session another process rewrites (${adapter})`, () => {
		it("opens one whole body when the holder rewrites the transcript after the first chunk of the open's read", async () => {
			// If this regresses, `omp --resume <path>` (and export, share) of a session another process is
			// compacting fails with "was replaced or removed while it was read; read it again" instead of opening.
			// The open streams the body, so its read spans several queries, only past this bound.
			expect(Buffer.byteLength(body("a").join(""))).toBeGreaterThanOrEqual(STREAM_LOAD_BYTES);
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await holder.acquireSessionClaim?.(ID, file);
			await holder.writeText(file, transcript(ID, "before"));
			await holder.writeLinesAtomic(file, body("a"), { expectedSize: holder.statSync(file).size });
			await holder.drain();

			const reader = await db.open({ lease: STILL });
			await reader.refresh();
			const readChunks = reader.readChunks.bind(reader);
			let raced = false;
			// The holder's full rewrite lands right after the first chunk of bytes any read of the transcript took.
			spyOn(reader, "readChunks").mockImplementation((chunkPath: string, ...rest: unknown[]) =>
				(async function* () {
					for await (const chunk of Reflect.apply(readChunks, reader, [chunkPath, ...rest])) {
						yield chunk;
						if (raced || !(chunk instanceof Uint8Array)) continue;
						raced = true;
						await holder.writeLinesAtomic(file, body("b"), { expectedSize: holder.statSync(file).size });
						await holder.drain();
					}
				})(),
			);

			const manager = await SessionManager.open(file, undefined, reader, {
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			// The rewrite landed while the open read, so the open must have seen it, not only closed after it.
			const racedWhileOpening = raced;
			const fills = manager
				.getEntries()
				.filter(entry => entry.type === "custom")
				.map(entry => (JSON.stringify(entry).includes("a".repeat(1024)) ? "a" : "b"))
				.join("");
			await manager.close();
			expect(racedWhileOpening).toBe(true);
			expect(["a".repeat(PADS), "b".repeat(PADS)]).toContain(fills);
			release?.();
		}, 120_000);
	});
}
