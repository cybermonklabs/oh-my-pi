/**
 * A checked write (`writeTextAtomic` with the size and the session it expects) reads the header of the bytes it
 * replaces, under the session row's lock, and refuses them when they name another session (`#checkSameSession`). It
 * reads the whole header window, as every read of these rows does: a client that answers the header's row short, or
 * leaves it out, is refused by name, and the write with it, rather than let the write replace a header it never saw.
 * Each row stores another session's journal at the path, of the length the write expects, and reads the stored body
 * back with no wrapped client. The intact answer is the control.
 */
import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e49";
const theirs = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e40";
const file = `/sessions/hw/${id}.jsonl`;

/** The store's refusals the rows name; each message goes on with the read and the column it found. */
const SHORT_OF_WINDOW = "a client's rows hold fewer bytes than the window the statement read";
const SHORT_OF_BYTES = "a client's row holds fewer bytes than its own count of them";

/** The prefix read a checked write makes of the bytes it replaces (`readSlices` with no tail). */
const READ_SLICES = (query: string) =>
	query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN") && query.includes("AS head_want");

/** `client` with every read of a transaction and of `unsafe` passing through `wrap`. */
const clientWithReads = (
	client: SqlSessionStorageClient,
	wrap: (executor: SqlSessionStorageTransaction) => SqlSessionStorageTransaction,
): SqlSessionStorageClient => ({
	options: client.options,
	unsafe: wrap(client).unsafe,
	transaction: callback => client.transaction(handle => callback(wrap(handle))),
	end: () => client.end?.() ?? Promise.resolve(),
	...reserveWrapped(client, wrap),
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a checked write cannot replace another session's journal of its length (${adapter})`, () => {
		const shapes = [
			{ shape: "intact", refusal: "" },
			{ shape: "short", refusal: SHORT_OF_BYTES },
			{ shape: "omitted", refusal: SHORT_OF_WINDOW },
		] as const;
		for (const { shape, refusal } of shapes) {
			it(`keeps the other journal when the client answers its header row ${shape}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const foreign = transcript(theirs, "foreign body");
				const ours = transcript(id, "written here");
				const writer = await db.open({ claims: false });
				await writer.writeText(file, foreign);
				await writer.drain();
				const before = await db.row(file);
				expect(before?.content).toBe(foreign);
				expect(before?.byteLen).toBe(Buffer.byteLength(ours));
				let seen = 0;
				const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const result = await executor.unsafe(query, values);
						if (!READ_SLICES(query)) return result;
						const rows = result as unknown as Record<string, unknown>[];
						const at = rows.findIndex(
							row =>
								ArrayBuffer.isView(row.head) &&
								Buffer.from(row.head as Uint8Array)
									.toString()
									.includes(theirs),
						);
						if (at < 0) return result;
						seen++;
						if (shape === "short") rows[at]!.head = (rows[at]!.head as Uint8Array).subarray(0, 3);
						if (shape === "omitted") rows.splice(at, 1);
						return result;
					},
				});
				const staleWriter = await db.open({ claims: false, wrap: client => clientWithReads(client, wrap) });
				const result = await staleWriter
					.writeTextAtomic(file, ours, { expectedSize: before!.byteLen, sessionId: id })
					.then(
						() => ({ wrote: true }),
						(error: unknown) => ({ refused: String(error) }),
					);
				// The probe reached the read it changes: a row that changed nothing proved nothing.
				expect(seen).toBe(1);
				const after = await db.row(file);
				expect({ result, body: after?.content }).toEqual({
					result: { refused: refusal ? expect.stringContaining(refusal) : expect.any(String) },
					body: foreign,
				});
			});
		}
	});
}
