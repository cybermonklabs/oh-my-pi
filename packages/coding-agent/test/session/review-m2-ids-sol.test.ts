import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

const A = "01a1f600-0000-7000-8000-00000000000a";
const B = "01a1f600-0000-7000-8000-00000000000b";
const P = "/sessions/review/current.jsonl";
const header = (id: string, extra = {}) =>
	`${JSON.stringify({ type: "session", version: 3, id, cwd: "/review", ...extra })}\n`;
const title = serializeTitleSlot({ title: "Review", source: "user", updatedAt: "2026-12-05T00:00:00.000Z" });
const backends = [
	{ name: "sqlite", url: "sqlite" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];
async function open(name: string, url: string) {
	const db = await openLeaseDb(name as SqlSessionStorageAdapter, url);
	const storage = await db.open({ claims: false });
	return {
		storage,
		another: () => db.open({ claims: false }),
		rows: async () =>
			(await db.sql(`SELECT path, session_id FROM ${db.table}_ids ORDER BY path`)).map(r => [
				String(r.path),
				String(r.session_id),
			]),
		async [Symbol.asyncDispose]() {
			await db[Symbol.asyncDispose]();
		},
	};
}
let cleanup: AsyncDisposableStack;
beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	const dir = cleanup.adopt(TempDir.createSync("@id-review-"), dir => dir.removeSync());
	useAgentDir(cleanup, dir.path());
});
afterEach(async () => {
	await cleanup.disposeAsync();
});

for (const b of backends)
	describe(b.name, () => {
		it.skipIf(!b.url)("separate title-slot and header appends keep the header's row", async () => {
			await using h = await open(b.name, b.url!);
			const writer = h.storage.openWriter(P);
			await writer.append(title);
			await writer.append(header(A));
			await writer.close();
			const text = await h.storage.readText(P);
			expect(text).toBe(title + header(A));
			console.log("TITLE_APPEND", b.name, JSON.stringify(await h.rows()));
			expect(await h.rows()).toEqual([[P, A]]);
		});
		it.skipIf(!b.url)("a stored 256-character header id has no id row", async () => {
			await using h = await open(b.name, b.url!);
			await h.storage.writeText(P, header(A));
			const id = "a".repeat(256);
			await h.storage.writeText(P, header(id));
			expect(JSON.parse((await h.storage.readText(P)).split("\n")[0]).id).toBe(id);
			console.log("LONG_ID", b.name, JSON.stringify(await h.rows()));
			// Id rows cap ids at 255 characters; the rewrite removes the preceding shorter id's row.
			expect(await h.rows()).toEqual([]);
		});
		it.skipIf(!b.url)("a valid header past the id parser's byte limit has no row", async () => {
			await using h = await open(b.name, b.url!);
			const body = header(A, { metadata: "x".repeat(65536) });
			await h.storage.writeText(P, body);
			expect(JSON.parse((await h.storage.readText(P)).split("\n")[0]).id).toBe(A);
			console.log("LONG_HEADER", b.name, JSON.stringify(await h.rows()));
			// The header line counts only when it ends within the file's first 64 KiB, the store's window on every path.
			expect(await h.rows()).toEqual([]);
		});
		it.skipIf(!b.url)("a batch landing at zero after a peer truncate uses the new header", async () => {
			await using h = await open(b.name, b.url!);
			await h.storage.writeText(P, header(A));
			const peer = await h.another();
			const trunc = h.storage.openWriter(P, { flags: "w" });
			await trunc.close();
			const writer = peer.openWriter(P);
			await Promise.all([writer.append(header(B)), writer.append('{"type":"note"}\n')]);
			await writer.close();
			expect(await h.rows()).toEqual([[P, B]]);
		});
		it.skipIf(!b.url)("two stores rewriting one path leave the final header's row", async () => {
			await using h = await open(b.name, b.url!);
			const peer = await h.another();
			for (let i = 0; i < 10; i++) {
				await Promise.all([h.storage.writeText(P, header(A)), peer.writeText(P, header(B))]);
				const id = JSON.parse((await h.storage.readText(P)).split("\n")[0]).id;
				expect(await h.rows()).toEqual([[P, id]]);
			}
		});
		it.skipIf(!b.url)("replacing a second path of the same id keeps whole-id and prefix lookups", async () => {
			await using h = await open(b.name, b.url!);
			const dst = P + ".bak";
			await h.storage.writeText(P, header(A));
			await h.storage.writeText(dst, header(A));
			await h.storage.rename(P, dst);
			expect(await h.rows()).toEqual([[dst, A]]);
			expect((await h.storage.findPathsById(A))?.map(r => r.path)).toEqual([dst]);
			expect((await h.storage.findPathsByIdPrefix("01a1"))?.map(r => r.path)).toEqual([dst]);
		});
	});
