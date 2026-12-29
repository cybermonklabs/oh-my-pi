/**
 * A SQL store's append references a blob whose reference begins in the line a write of the same process left open:
 * a full write that ended mid-line, then the append that ends the line; and a header that `appendSync` enqueued in
 * pieces, which one batch writes, cut inside a JSON escape. SQLite always; PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { describe, expect, test } from "bun:test";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const timestamp = new Date(0).toISOString();
const payload = Buffer.from("image from a record split across writes");
const hash = Bun.CryptoHasher.hash("sha256", payload, "hex");
const ref = `blob:sha256:${hash}`;
const escapedRef = `\\u0062${ref.slice(1)}`;

async function seedBlob(db: LeaseDb): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hash, payload, payload.byteLength, "image/png", Date.now() - 3 * 86_400_000],
	);
}

async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file])).map(row => String(row.sha256));
}

function header(id: string, title?: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/project", title })}\n`;
}

describe("a SQL append references a blob whose reference a line this process left open begins", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const spelling of ["plain", "escaped"] as const) {
			test.skipIf(!url)(
				`a full write cut inside a ${spelling} reference, then an append, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					await seedBlob(db);
					const file = db.dir.join("session", `append-${spelling}.jsonl`);
					const record = JSON.stringify({
						type: "message",
						id: "img",
						parentId: null,
						timestamp,
						message: {
							role: "user",
							timestamp: 0,
							content: [{ type: "image", data: ref, mimeType: "image/png" }],
						},
					});
					const spelled = spelling === "plain" ? ref : escapedRef;
					const complete = `${header(`append-${spelling}`)}${record.replace(ref, spelled)}\n`;
					// Inside the escape, or inside the hash: neither piece holds the whole reference.
					const cut = complete.indexOf(spelled) + (spelling === "plain" ? 40 : 3);
					await store.writeText(file, complete.slice(0, cut));
					await store.drain();
					expect(await referencedBy(db, file)).toEqual([]);

					const writer = store.openWriter(file);
					await writer.append(complete.slice(cut));
					await writer.close();

					expect((await db.row(file))?.content).toBe(complete);
					expect(await referencedBy(db, file)).toEqual([hash]);
				},
			);
		}

		test.skipIf(!url)(`a header enqueued in two pieces cut inside a JSON escape, on ${adapter}`, async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const sent: SentStatement[] = [];
			const store = await db.open({ claims: false, wrap: client => recordingClient(client, sent) });
			await seedBlob(db);
			const file = db.dir.join("session", "batch-header.jsonl");
			const complete = header("batch-header", ref).replace(ref, escapedRef);
			const cut = complete.indexOf(escapedRef) + 3;
			sent.length = 0;
			const writer = store.openWriter(file);
			const appendSync = writer.appendSync?.bind(writer);
			if (!appendSync) throw new Error("the SQL writer enqueues both header pieces synchronously");
			appendSync(complete.slice(0, cut));
			appendSync(complete.slice(cut));
			await writer.close();

			// The premise: one batch wrote both pieces.
			expect(sent.filter(statement => /\bINSERT INTO \S*_parts \(/.test(statement.sql))).toHaveLength(1);
			expect((await db.row(file))?.content).toBe(complete);
			expect(await referencedBy(db, file)).toEqual([hash]);
		});
	}
});
