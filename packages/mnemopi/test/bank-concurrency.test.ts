import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Opening a file-backed bank creates its schema and runs its migrations; on a loaded host (load ~1,900 on 288 cores) that took over 30 s. */
const FILE_BANK_TIMEOUT_MS = 120_000;

function bankPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "mnemopi-concurrency-"));
	dirs.push(dir);
	return join(dir, "bank.db");
}

/**
 * Runs `onFirst` the first time a statement whose SQL starts with `sqlPrefix` returns from
 * `method`: the moment a second connection's commit would land between a read and the writes
 * that depend on it.
 */
function interleaveAfter(db: Database, sqlPrefix: string, method: "get" | "all", onFirst: () => void) {
	const originalQuery = db.query.bind(db);
	let fired = false;
	return spyOn(db, "query").mockImplementation(((sql: string) => {
		const statement = originalQuery(sql) as Statement;
		if (!sql.startsWith(sqlPrefix)) return statement;
		return new Proxy(statement, {
			get(target, key) {
				if (key === method)
					return (...params: SQLQueryBindings[]) => {
						const result = (target[method] as (...args: SQLQueryBindings[]) => unknown)(...params);
						if (!fired) {
							fired = true;
							onFirst();
						}
						return result;
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}) as Database["query"]);
}

describe("bank writes that depend on a read hold against a second connection", () => {
	it(
		"an import cannot commit an id another connection adds to the other tier after the conflict check",
		() => {
			const path = bankPath();
			const beam = new BeamMemory({ dbPath: path, sessionId: "s1" });
			const writer = new Database(path);
			writer.exec("PRAGMA busy_timeout = 100");
			// Assigned in the hook below, so the checker must not narrow it to its first value.
			let competingInsert = "not tried" as "committed" | "refused" | "not tried";
			const query = interleaveAfter(beam.db, "SELECT 1 FROM episodic_memory WHERE id = ?", "get", () => {
				try {
					writer.run(
						"INSERT INTO episodic_memory (id, content, session_id, timestamp) VALUES ('shared', 'competing episode', 's1', ?)",
						[new Date().toISOString()],
					);
					competingInsert = "committed";
				} catch {
					competingInsert = "refused";
				}
			});
			try {
				let refused = false;
				try {
					beam.importFromDict({
						working_memory: [{ id: "shared", content: "imported working row", session_id: "s1" }],
					});
				} catch {
					refused = true;
				}
				query.mockRestore();
				const rows = writer
					.query(
						"SELECT (SELECT COUNT(*) FROM working_memory WHERE id = 'shared') AS working, (SELECT COUNT(*) FROM episodic_memory WHERE id = 'shared') AS episodic",
					)
					.get() as { working: number; episodic: number };
				// The competing episode waited for the import's write lock, taken before the conflict
				// check, and was refused; the import committed its row. One tier holds the id.
				expect(competingInsert).toBe("refused");
				expect(refused).toBe(false);
				expect(rows).toEqual({ working: 1, episodic: 0 });
			} finally {
				query.mockRestore();
				writer.close();
				beam.close();
			}
		},
		FILE_BANK_TIMEOUT_MS,
	);

	it(
		"the expiry rewrite at open never overwrites an expiry another connection changed after its read",
		() => {
			const path = bankPath();
			const setup = new Database(path, { create: true, readwrite: true });
			initBeam(setup);
			// An older client's future expiry, spelled with a basic offset, and a fact from that row.
			const future = new Date(Date.now() + 3_600_000);
			const futureAtPlus2 = `${new Date(future.getTime() + 7_200_000).toISOString().slice(0, -1)}+0200`;
			setup.run(
				"INSERT INTO working_memory (id, content, session_id, timestamp, valid_until) VALUES ('source', 'zirconium source', 's1', ?, ?)",
				[new Date().toISOString(), futureAtPlus2],
			);
			setup.run(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence, source_msg_id) VALUES ('fact', 's1', 'zirconium', 'uses', 'old value', ?, 0.9, 'source')",
				[new Date().toISOString()],
			);
			setup.close();

			const db = new Database(path, { readwrite: true });
			const writer = new Database(path);
			writer.exec("PRAGMA busy_timeout = 100");
			const invalidatedAt = new Date(Date.now() - 60_000).toISOString();
			let invalidated = false;
			// The migration's first read, the one with no lock that decides whether to rewrite.
			const query = interleaveAfter(db, "SELECT 1 FROM working_memory WHERE valid_until", "get", () => {
				writer.run("UPDATE working_memory SET valid_until = ? WHERE id = 'source'", [invalidatedAt]);
				invalidated = true;
			});
			try {
				initBeam(db);
				query.mockRestore();
				expect(invalidated).toBe(true);
				expect(writer.query("SELECT valid_until FROM working_memory WHERE id = 'source'").get()).toEqual({
					valid_until: invalidatedAt,
				});
			} finally {
				query.mockRestore();
				writer.close();
				db.close();
			}
			const beam = new BeamMemory({ dbPath: path, sessionId: "s1" });
			try {
				expect(beam.factRecall("zirconium", 10).map(row => row.id)).toEqual([]);
			} finally {
				beam.close();
			}
		},
		FILE_BANK_TIMEOUT_MS,
	);
});
