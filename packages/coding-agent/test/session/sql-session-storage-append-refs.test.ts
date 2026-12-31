/**
 * A SQL store's append references a blob whose reference begins in the line a write of the same process left open:
 * a full write that ended mid-line, then the append that ends the line; the same after the session moved; the same
 * after a full write whose COMMIT's answer was lost though it landed; and a header that `appendSync` enqueued in
 * pieces, which one batch writes, cut inside a JSON escape. An append after a line this store left open inside an
 * escape, which another store then replaced, still finds the escaped reference it holds whole. A control appends a
 * whole reference after a line the full write ended. SQLite always; PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { describe, expect, test } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";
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

const LOST = "the answer to COMMIT was lost";

/**
 * `client`, which, while `lose.armed`, commits the first transaction that reads or writes references (a full
 * write's last) and then throws {@link LOST} for it, once: SQLite's and PostgreSQL's `COMMIT` through `unsafe()`,
 * MySQL's `transaction()`.
 */
function losingCommit(client: SqlSessionStorageClient, lose: { armed: boolean }): SqlSessionStorageClient {
	let refs = false;
	const lost = (): boolean => {
		const now = lose.armed && refs;
		if (now) lose.armed = false;
		return now;
	};
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (/^\s*(BEGIN|START TRANSACTION)\b/i.test(query)) refs = false;
			if (/_refs\b/.test(query)) refs = true;
			const answer = await executor.unsafe(query, values);
			if (/^\s*COMMIT\b/i.test(query) && lost()) throw new Error(LOST);
			return answer;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		async transaction(callback) {
			refs = false;
			await client.transaction(transaction => callback(exec(transaction)));
			if (lost()) throw new Error(LOST);
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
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

		// The content moves whole, so the move takes the line its source left open to the destination.
		for (const spelling of ["plain", "escaped"] as const) {
			test.skipIf(!url)(
				`a full write cut inside a ${spelling} reference, a move, then an append to the destination, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					await seedBlob(db);
					const source = db.dir.join("session", `moved-from-${spelling}.jsonl`);
					const target = db.dir.join("session", `moved-to-${spelling}.jsonl`);
					const spelled = spelling === "plain" ? ref : escapedRef;
					const record = JSON.stringify({ type: "custom", data: `see ${ref} end` }).replace(ref, spelled);
					const complete = `${header(`moved-${spelling}`)}${record}\n`;
					const cut = complete.indexOf(spelled) + (spelling === "plain" ? 40 : 3);
					await store.writeText(source, complete.slice(0, cut));
					await store.drain();
					await store.rename(source, target);
					await store.drain();
					expect(await referencedBy(db, target)).toEqual([]);

					const writer = store.openWriter(target);
					await writer.append(complete.slice(cut));
					await writer.close();

					expect((await db.row(target))?.content).toBe(complete);
					expect(await referencedBy(db, target)).toEqual([hash]);
				},
			);
		}

		// The write landed though its COMMIT's answer was lost; the store read it back and counted it done.
		test.skipIf(!url)(
			`a full write cut inside a reference whose COMMIT's answer was lost, then an append, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lose = { armed: false };
				const store = await db.open({ claims: false, wrap: client => losingCommit(client, lose) });
				await seedBlob(db);
				const file = db.dir.join("session", "lost-answer.jsonl");
				const complete = `${header("lost-answer")}${JSON.stringify({ type: "custom", data: `see ${ref} end` })}\n`;
				const cut = complete.indexOf(ref) + 40;
				lose.armed = true;
				await store.writeTextAtomic(file, complete.slice(0, cut));
				// The premise: the write's COMMIT lost its answer, and the write landed.
				expect(lose.armed).toBe(false);
				expect((await db.row(file))?.content).toBe(complete.slice(0, cut));

				const writer = store.openWriter(file);
				await writer.append(complete.slice(cut));
				await writer.close();

				expect((await db.row(file))?.content).toBe(complete);
				expect(await referencedBy(db, file)).toEqual([hash]);
			},
		);

		// This store left the line open inside an escape; another store replaced the content, ending it inside a
		// string. This store's append holds an escaped reference whole, which a scan that goes on from the stale
		// escape reads as an escaped backslash.
		test.skipIf(!url)(
			`a line left open inside an escape, replaced by another store, then an escaped reference, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				const other = await db.open({ claims: false });
				await seedBlob(db);
				const file = db.dir.join("session", "stale-escape.jsonl");
				await store.writeText(file, `${header("stale-escape")}{"type":"custom","data":"a\\`);
				await store.drain();
				const replaced = `${header("stale-escape")}{"type":"custom","data":"see `;
				await other.writeText(file, replaced);
				await other.drain();
				await store.refresh();
				expect(await referencedBy(db, file)).toEqual([]);

				const rest = `${escapedRef} end"}\n`;
				const writer = store.openWriter(file);
				await writer.append(rest);
				await writer.close();

				expect((await db.row(file))?.content).toBe(`${replaced}${rest}`);
				expect(await referencedBy(db, file)).toEqual([hash]);
			},
		);

		// Control: the full write ends its line, and the append holds the whole reference.
		test.skipIf(!url)(
			`a full write that ends a line, then an append that holds a whole reference, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				await seedBlob(db);
				const file = db.dir.join("session", "append-whole.jsonl");
				const line = `${JSON.stringify({ type: "custom", data: `see ${ref} end` })}\n`;
				await store.writeText(file, header("append-whole"));
				await store.drain();
				expect(await referencedBy(db, file)).toEqual([]);

				const writer = store.openWriter(file);
				await writer.append(line);
				await writer.close();

				expect((await db.row(file))?.content).toBe(`${header("append-whole")}${line}`);
				expect(await referencedBy(db, file)).toEqual([hash]);
			},
		);
	}
});
