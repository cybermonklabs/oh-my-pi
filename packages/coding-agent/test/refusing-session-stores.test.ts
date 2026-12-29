import { expect, it } from "bun:test";
import { SQL } from "bun";
import { RefusingSqlClient } from "./helpers/refusing-session-stores";

it("refuses a data-changing WITH before sending it while read-only WITH queries remain readable", async () => {
	const sql = new SQL("sqlite::memory:");
	const client = new RefusingSqlClient(sql);
	try {
		await sql.unsafe("CREATE TABLE sessions (path TEXT PRIMARY KEY, content TEXT NOT NULL)");
		await sql.unsafe("INSERT INTO sessions (path, content) VALUES (?, ?)", ["/session.jsonl", "saved"]);
		client.refusal = "read-only";
		const appended = client.unsafe(
			"WITH size AS MATERIALIZED (SELECT byte_len FROM sessions WHERE path = ? FOR UPDATE), " +
				"grown AS (INSERT INTO sessions (path, content) SELECT ?, ? RETURNING content) SELECT content FROM grown",
			["/session.jsonl", "/other.jsonl", "must not be written"],
		);
		await expect(appended).rejects.toMatchObject({
			errno: "25006",
			message: "cannot execute INSERT in a read-only transaction",
		});
		expect(client.refused).toBe(1);
		expect(client.writes).toEqual(["/session.jsonl"]);
		const read = await client.unsafe(
			"WITH saved AS (SELECT content FROM sessions WHERE path = ?) SELECT content FROM saved",
			["/session.jsonl"],
		);
		expect(Array.from(read)).toEqual([{ content: "saved" }]);
		expect(client.refused).toBe(1);
		client.refusal = undefined;
		expect(Array.from(await client.unsafe("SELECT path, content FROM sessions"))).toEqual([
			{ path: "/session.jsonl", content: "saved" },
		]);
	} finally {
		await sql.end();
	}
});

it("keeps transaction statements on their supplied connection while sharing refusal counts", async () => {
	const pooled = new SQL("sqlite::memory:");
	const connection = new SQL("sqlite::memory:");
	const client = new RefusingSqlClient(pooled);
	try {
		await connection.unsafe("CREATE TABLE sessions (path TEXT PRIMARY KEY, content TEXT NOT NULL)");
		await connection.unsafe("INSERT INTO sessions (path, content) VALUES (?, ?)", ["/session.jsonl", "reserved"]);
		client.refusal = "read-only";
		await client.unsafe("BEGIN", undefined, connection);
		try {
			const read = await client.unsafe(
				"SELECT content FROM sessions WHERE path = ?",
				["/session.jsonl"],
				connection,
			);
			expect(Array.from(read)).toEqual([{ content: "reserved" }]);
			await expect(
				client.unsafe("UPDATE sessions SET content = ? WHERE path = ?", ["changed", "/session.jsonl"], connection),
			).rejects.toMatchObject({ errno: "25006" });
			expect(client.refused).toBe(1);
			expect(client.writes).toEqual(["/session.jsonl"]);
			client.refusal = undefined;
			await client.unsafe(
				"UPDATE sessions SET content = ? WHERE path = ?",
				["rolled back", "/session.jsonl"],
				connection,
			);
		} finally {
			await client.unsafe("ROLLBACK", undefined, connection);
		}
		expect(Array.from(await connection.unsafe("SELECT content FROM sessions"))).toEqual([{ content: "reserved" }]);
		expect(Array.from(await pooled.unsafe("SELECT name FROM sqlite_master WHERE name = 'sessions'"))).toEqual([]);
	} finally {
		await connection.end();
		await pooled.end();
	}
});
