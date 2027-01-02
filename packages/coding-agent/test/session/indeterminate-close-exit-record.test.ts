/**
 * A session's close that ends without knowing what its store holds (another program rewrote the stored transcript
 * whole while the session was open, or the store's reply was lost) keeps the entries the store never confirmed: the
 * agent session's dispose leaves them to the session manager, and the exit keeps them in a record. If this regresses,
 * the close counts as closed for good and the session's own last turn is lost at exit, with nothing kept. Each row
 * runs indeterminate-close-child.ts: one process closes and exits, the next opens the session.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

async function runChild(
	dir: string,
	mode: "other" | "signal" | "lost" | "unkept" | "reopen",
	store: string,
	dsn?: string,
) {
	const script = path.join(import.meta.dir, "indeterminate-close-child.ts");
	const child = Bun.spawn([process.execPath, script, dir, mode, store, ...(dsn ? [dsn] : [])], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
		env: { ...process.env },
	});
	const [code, stderr, stdout] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
		new Response(child.stdout).text(),
	]);
	return { code, stderr, stdout };
}

interface Closed {
	table: string;
	file: string;
	closed: string;
	keeps: boolean;
	entries: number;
}

interface Reopened {
	before: string[];
	after: string[];
	stored: string;
	entries: string;
	stop: string | null;
}

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;

/** What the closing child wrote, or its stderr when it ended before it wrote it. */
function closedOf(dir: string, exited: { code: number; stderr: string; stdout: string }): Closed {
	const file = path.join(dir, "closed.json");
	if (!fs.existsSync(file))
		throw new Error(`the child ended (${exited.code}) before it wrote closed.json: ${exited.stderr}${exited.stdout}`);
	return readJson<Closed>(file);
}
const count = (text: string, part: string): number => text.split(part).length - 1;

/** Run `body` in a new directory; drops a PostgreSQL run's tables after. */
async function inDir(dsn: string | undefined, body: (dir: string) => Promise<void>): Promise<void> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "indeterminate-close-"));
	try {
		await body(dir);
	} finally {
		const closed = path.join(dir, "closed.json");
		if (dsn && fs.existsSync(closed)) {
			const sql = new SQL(dsn);
			const { table } = readJson<Closed>(closed);
			await dropSessionStoreTables(sql, table, `${table}_leases`);
			await sql.close();
		}
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

describe("a close that ends without knowing what the store holds", () => {
	for (const { store, dsn } of [
		{ store: "sqlite", dsn: undefined },
		{ store: "postgres", dsn: POSTGRES_URL },
	]) {
		it.skipIf(store === "postgres" && !dsn)(
			`keeps its last turn in an exit record when another program rewrote the session whole, and the next open keeps the record (${store})`,
			async () => {
				await inDir(dsn, async dir => {
					const exited = await runChild(dir, "other", store, dsn);
					const closed = closedOf(dir, exited);
					expect({ code: exited.code, closed: closed.closed.startsWith("rejected"), keeps: closed.keeps }).toEqual(
						{
							code: 0,
							closed: true,
							keeps: true,
						},
					);
					expect(closed.closed).toContain("indeterminate");
					const records = path.join(dir, "unsent-sessions");
					const kept = fs.readdirSync(records);
					expect(kept).toHaveLength(1);
					const record = path.join(records, String(kept[0]));
					expect(exited.stderr).toContain(
						`the last entries of ${closed.file} were not added to the session store because another program wrote the session while this one had it open; they are kept in ${record}`,
					);
					expect(exited.stderr).not.toContain("the next open of each session stores them");
					expect(fs.readFileSync(record, "utf8")).toContain("OWN_LAST_TURN");

					const reopened = await runChild(dir, "reopen", store, dsn);
					expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
						code: 0,
						stderr: "",
					});
					const after = readJson<Reopened>(path.join(dir, "reopened.json"));
					// The other program's transcript stands, and the record that holds the turn stays.
					expect(after.stored).toContain("FIRST_TURN_OTHER_WRITER");
					expect(after.stored).not.toContain("OWN_LAST_TURN");
					expect(after.after).toEqual(kept);
				});
			},
			120_000,
		);
	}

	it("stores nothing twice when the store had taken it after all (control)", async () => {
		await inDir(undefined, async dir => {
			const exited = await runChild(dir, "lost", "sqlite");
			const closed = closedOf(dir, exited);
			expect({ code: exited.code, closed: closed.closed.startsWith("rejected"), keeps: closed.keeps }).toEqual({
				code: 0,
				closed: true,
				keeps: true,
			});
			const records = path.join(dir, "unsent-sessions");
			expect(fs.readdirSync(records)).toHaveLength(1);
			expect(exited.stderr).toContain(
				`kept the last entries of 1 session file the session store had not taken in ${records}`,
			);
			expect(exited.stderr).not.toContain("another program wrote the session");

			const reopened = await runChild(dir, "reopen", "sqlite");
			expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
				code: 0,
				stderr: "",
			});
			const after = readJson<Reopened>(path.join(dir, "reopened.json"));
			// The close moved the session to a sibling when its whole write failed, so its record names that sibling: the
			// open of the session leaves no record of it, and the session holds the turn once.
			const ofSession = after.after.filter(name => {
				const text = fs.readFileSync(path.join(records, name), "utf8");
				return JSON.parse(text.trimEnd().split("\n").at(-1) ?? "{}").sessionFile === closed.file;
			});
			expect({
				turns: count(after.stored, "OWN_LAST_TURN"),
				loaded: count(after.entries, "OWN_LAST_TURN"),
				stop: after.stop,
				records: ofSession,
			}).toEqual({ turns: 1, loaded: 1, stop: "credential-match", records: [] });
		});
	}, 120_000);

	it("on file storage the same two writers keep both, and the close keeps no record (control)", async () => {
		await inDir(undefined, async dir => {
			const exited = await runChild(dir, "other", "file");
			const closed = closedOf(dir, exited);
			expect({ code: exited.code, closed: closed.closed, keeps: closed.keeps }).toEqual({
				code: 0,
				closed: "closed",
				keeps: false,
			});
			const stored = fs.readFileSync(closed.file, "utf8");
			expect({ theirs: count(stored, "FIRST_TURN_OTHER_WRITER"), own: count(stored, "OWN_LAST_TURN") }).toEqual({
				theirs: 1,
				own: 1,
			});
			const records = path.join(dir, "unsent-sessions");
			expect(fs.existsSync(records) ? fs.readdirSync(records) : []).toEqual([]);
		});
	}, 120_000);

	it("releases the entries as before in a process that keeps no exit records (control)", async () => {
		await inDir(undefined, async dir => {
			const exited = await runChild(dir, "unkept", "sqlite");
			const closed = closedOf(dir, exited);
			expect({ code: exited.code, rejected: closed.closed.startsWith("rejected"), keeps: closed.keeps }).toEqual({
				code: 0,
				rejected: true,
				keeps: false,
			});
			expect(closed.entries).toBe(0);
			expect(fs.existsSync(path.join(dir, "unsent-sessions"))).toBe(false);
		});
	}, 120_000);

	it("keeps the record when a SIGTERM stops the process after the close", async () => {
		await inDir(undefined, async dir => {
			const exited = await runChild(dir, "signal", "sqlite");
			const closed = closedOf(dir, exited);
			expect({ code: exited.code, keeps: closed.keeps }).toEqual({ code: 143, keeps: true });
			const records = path.join(dir, "unsent-sessions");
			const kept = fs.readdirSync(records);
			expect(kept).toHaveLength(1);
			expect(fs.readFileSync(path.join(records, String(kept[0])), "utf8")).toContain("OWN_LAST_TURN");
		});
	}, 120_000);
});
