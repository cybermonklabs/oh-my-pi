import { expect, it } from "bun:test";
import { storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";
for (const c of [
	{ kind: "sqlite" as const, url: "sqlite" },
	{ kind: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL },
]) {
	it.skipIf(!c.url)(`the row names the encoded stored header, not its pre-UTF8 input: ${c.kind}`, async () => {
		await using db = await openLeaseDb(c.kind, c.url!);
		const storage = await db.open({ claims: false });
		const body = '{"type":"session","id":"' + String.fromCharCode(0xd800) + '"}\n';
		const results: { way: string; actual: string; id: string | undefined; rows: string[]; found: boolean }[] = [];
		for (const way of ["full", "staged", "append"]) {
			const file = "/sessions/project/" + way + ".jsonl";
			if (way === "full") await storage.writeText(file, body);
			if (way === "staged") await storage.writeLinesAtomic(file, [body]);
			if (way === "append") {
				const w = storage.openWriter(file);
				try {
					await w.append(body.slice(0, -1));
					await w.append("\n");
				} finally {
					await w.close();
				}
			}
			await storage.drain();
			const actual = await storage.readText(file);
			const id = storedSessionId(actual);
			const rows = (await storage.findPathsById!(id!))?.map(r => r.path) ?? [];
			results.push({ way, actual, id, rows, found: rows.includes(file) });
		}
		console.log("ENCODED_HEADER", c.kind, JSON.stringify(results));
		expect(results.every(r => r.found)).toBe(true);
	});
}
