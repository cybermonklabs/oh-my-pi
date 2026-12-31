/**
 * What a session's close waits for on a SQL store, and what a process exit waits for. Every in-process session writes
 * through one store, so on a busy process another session has a write open at almost every moment: a close in a
 * running process waits for its own sessions' writes alone, since a wait for the whole store to be idle can last
 * without end. The exit, when no session goes on, waits for every write still queued on the store, for at most 7 s,
 * and names on stderr and in the log each file whose write it did not store.
 *
 * A write is held open at a real await of the store's write path: a transcript write first lands the blobs its content
 * names (`SqlBlobTier.land`), outside the store's one-call-at-a-time SQLite queue, so the held write keeps its path's
 * op in flight and leaves every other statement free. The exit rows run on SQLite, and on PostgreSQL too when
 * `OMP_TEST_SQL_POSTGRES_URL` names one.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { openLeaseDb, userTurn } from "./sql-session-lease-fixture";

/** How long a step that should end may take before the case reports it held. Real time: SQLite has no fake timer. */
const STEP_MS = 10_000;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

type Outcome = "settled" | "held" | `rejected: ${string}`;

/** How `promise` ends within `ms`: settled, rejected (with its message), or still held. */
async function within(promise: Promise<unknown>, ms: number): Promise<Outcome> {
	const timer = Promise.withResolvers<"held">();
	const handle = setTimeout(() => timer.resolve("held"), ms);
	try {
		return await Promise.race([
			promise.then(
				() => "settled" as const,
				(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}` as const,
			),
			timer.promise,
		]);
	} finally {
		clearTimeout(handle);
	}
}

/**
 * Hold, until `open()`, every write of `storage` whose content names a stored blob: the write's op stays queued and in
 * flight on its path, as a write of a busy session does, before it reaches SQLite.
 */
async function holdWritesNamingABlob(storage: SqlSessionStorage) {
	const data = Buffer.from(`a session image ${crypto.randomUUID()}`);
	const hash = new Bun.SHA256().update(data).digest("hex");
	const tier = storage.blobTier as unknown as {
		store(hash: string, data: Buffer, mimeType: string | undefined): void;
		land(hashes?: Iterable<string>): Promise<void>;
	};
	tier.store(hash, data, "image/png");
	await tier.land([hash]);
	const land = tier.land.bind(tier);
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	vi.spyOn(tier, "land").mockImplementation(async hashes => {
		const named = hashes === undefined ? [] : [...hashes];
		if (named.includes(hash)) {
			reached.resolve();
			await gate.promise;
		}
		return land(hashes === undefined ? undefined : named);
	});
	return { ref: `blob:sha256:${hash}`, reached: reached.promise, open: () => gate.resolve() };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a session close in a running process on a SQL store that other sessions write to", () => {
	it("returns while another session of the store has a write held", async () => {
		// If this regresses, a close waits until no session of the process has a write open, which on a busy
		// process need not happen: one pod once had a close wait 129 minutes.
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ claims: false });
		const sessions = db.dir.join("sessions");
		const held = await holdWritesNamingABlob(storage);
		const closing = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
		closing.appendMessage(userTurn("the closing session's question"));
		await closing.ensureOnDisk();
		await closing.flush();
		const file = closing.getSessionFile() as string;
		const other = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
		try {
			other.appendMessage(userTurn(`the other session's turn, with ${held.ref}`));
			void other.ensureOnDisk().catch(() => undefined);
			expect(await within(held.reached, STEP_MS)).toBe("settled");
			expect(await within(closing.close(), STEP_MS)).toBe("settled");
			expect((await db.row(file))?.content).toContain("the closing session's question");
		} finally {
			held.open();
			await other.close();
		}
		expect((await db.row(other.getSessionFile() as string))?.content).toContain("the other session's turn");
	}, 60_000);
});

interface ExitRun {
	code: number;
	stderr: string;
	/** From the exit's start to the process's `exit` event, as the child measures it. */
	tookMs: number;
	stored: { a: string; b: string };
	files: { a: string; b: string };
	/** The log file's text. */
	log: string;
	/** Lease rows left behind (PostgreSQL). */
	leaseRows: number | undefined;
}

/** Run session-close-exit-child.ts (see there for `hold` and `scenario`) and read what its store holds. */
async function runExit(hold: string, scenario: string, dsn?: string): Promise<ExitRun> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-close-exit-"));
	try {
		const script = path.join(import.meta.dir, "session-close-exit-child.ts");
		// Bun's own `timeout`, not the `timeout` binary: a runner that clears the environment has no PATH to find it.
		const child = Bun.spawn([process.execPath, script, dir, hold, scenario, ...(dsn ? [dsn] : [])], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 30_000,
		});
		const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		const files = (await Bun.file(path.join(dir, "files.json")).json()) as {
			table: string;
			a: string;
			b: string;
			log?: string;
		};
		const sql = new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`);
		try {
			const value = dsn ? "$1" : "?";
			const stored = async (file: string): Promise<string> => {
				const rows = (await sql.unsafe(`SELECT content FROM ${files.table} WHERE path = ${value}`, [
					file,
				])) as Array<{
					content: string;
				}>;
				const parts = (await sql.unsafe(
					`SELECT content FROM ${files.table}_parts WHERE path = ${value} ORDER BY start_offset`,
					[file],
				)) as Array<{ content: string }>;
				return rows.map(row => String(row.content)).join("") + parts.map(part => String(part.content)).join("");
			};
			const leaseCount = dsn
				? ((await sql.unsafe(`SELECT COUNT(*) AS n FROM ${files.table}_leases`)) as Array<{ n: unknown }>)
				: undefined;
			return {
				code,
				stderr,
				tookMs: Number(/exit took (\d+) ms/.exec(stderr)?.[1]),
				stored: { a: await stored(files.a), b: await stored(files.b) },
				files: { a: files.a, b: files.b },
				log: files.log ? await Bun.file(files.log).text() : "",
				leaseRows: leaseCount === undefined ? undefined : Number(leaseCount[0]?.n),
			};
		} finally {
			if (dsn) await dropSessionStoreTables(sql, files.table, `${files.table}_leases`);
			await sql.close();
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("process exit while another session's write is queued", () => {
	for (const { adapter, dsn } of [
		{ adapter: "sqlite", dsn: undefined },
		{ adapter: "postgres", dsn: POSTGRES_URL },
	]) {
		const skip = adapter === "postgres" && !dsn;
		for (const { hold, scenario, what } of [
			{ hold: "none", scenario: "close", what: "with nothing held (the control)" },
			{ hold: "500", scenario: "close", what: "held 500 ms while its close is in flight" },
			{ hold: "4000", scenario: "close", what: "held 4000 ms while its close is in flight" },
			{ hold: "500", scenario: "open", what: "held 500 ms while the session stays open" },
			{ hold: "500", scenario: "late", what: "appended after the exit started, held 500 ms" },
			{ hold: "500", scenario: "bare", what: "written under no claim, held 500 ms" },
		]) {
			it.skipIf(skip)(
				`stores the last entry ${what}, on ${adapter}`,
				async () => {
					// If this regresses, a normal exit (postmortem's pass, as `/exit` and the end of a `-p` run) ends
					// once the mode's own session closed, and the entry another session still had queued is lost
					// (measured on d4fa0562 on 2026-12-31 on SQLite; on PostgreSQL for a write under no held claim).
					const run = await runExit(hold, scenario, dsn);
					expect({ code: run.code, unstored: run.stderr.includes("did not store") }).toEqual({
						code: 0,
						unstored: false,
					});
					expect(run.stored.a).toContain("A: the session the mode closes");
					expect(run.stored.b).toContain("B: LAST ENTRY");
				},
				30_000,
			);
		}

		it.skipIf(skip)(
			`names the entry a store that never answers did not store, within 7 s, on ${adapter}`,
			async () => {
				// If this regresses, an exit whose store holds a write for good either waits until postmortem's 10 s pass
				// deadline, or longer, or ends without saying which session lost its last entry.
				const run = await runExit("never", "close", dsn);
				expect(run.code).toBe(0);
				expect(run.stored.b).not.toContain("B: LAST ENTRY");
				expect(run.tookMs).toBeGreaterThanOrEqual(6_900);
				expect(run.tookMs).toBeLessThan(9_500);
				expect(run.stderr).toContain(
					`the session store did not store a write to ${run.files.b} within 7 s of exit`,
				);
				const logged = run.log
					.split("\n")
					.filter(line => line.includes("a write was not stored when the exit stopped waiting"))
					.map(line => {
						const record: unknown = JSON.parse(line);
						return record && typeof record === "object" && "file" in record ? record.file : undefined;
					});
				expect(logged).toEqual([run.files.b]);
				// The claim with the write still queued keeps its lease row, which expires on its own.
				if (adapter === "postgres") expect(run.leaseRows).toBe(1);
			},
			30_000,
		);

		it.skipIf(skip)(
			`stops waiting at 7 s for a session that goes on writing all through the exit, on ${adapter}`,
			async () => {
				// If this regresses, a session whose writes keep landing holds the exit past the 7 s bound (until
				// postmortem's 10 s pass deadline, measured on d4fa0562 on PostgreSQL), or the exit does not wait for it.
				const run = await runExit("none", "busy", dsn);
				expect(run.code).toBe(0);
				expect(run.tookMs).toBeGreaterThanOrEqual(6_900);
				expect(run.tookMs).toBeLessThan(9_500);
				expect(run.stderr).toContain(
					`the session store did not store a write to ${run.files.b} within 7 s of exit`,
				);
				if (adapter === "postgres") expect(run.leaseRows).toBe(1);
			},
			30_000,
		);
	}
});

interface AfterRelease {
	rowKept: boolean;
	taker?: string;
	rowsBeforeWrite: number;
	write: string;
	content: string;
	file: string;
	table: string;
}

/** Run session-exit-lease-child.ts (see there for `mode` and `owner`) and read what it saw after the release. */
async function runAfterRelease(dsn: string, mode: "queued" | "sent", owner: "other" | "none"): Promise<AfterRelease> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-exit-lease-"));
	try {
		const script = path.join(import.meta.dir, "session-exit-lease-child.ts");
		const child = Bun.spawn([process.execPath, script, dir, dsn, mode, owner], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 60_000,
		});
		expect(await child.exited).toBe(0);
		const seen = (await Bun.file(path.join(dir, "after.json")).json()) as AfterRelease;
		const sql = new SQL(dsn);
		try {
			await dropSessionStoreTables(sql, seen.table, `${seen.table}_leases`);
		} finally {
			await sql.close();
		}
		return seen;
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Whether every line of `content` is a whole JSON record: no write is stored in part. */
function wholeLines(content: string): boolean {
	return content
		.split("\n")
		.filter(Boolean)
		.every(line => {
			try {
				JSON.parse(line);
				return true;
			} catch {
				return false;
			}
		});
}

describe("a write still queued when the exit's lease release stops waiting, on postgres", () => {
	// The exit's lease release stops waiting for a claim's queued writes at the exit's 7 s bound, and keeps that
	// claim's lease row. If one of these regresses, the row goes while the write can still land, and another process
	// can take the session and write it too, or the write lands in part or twice.
	const skip = !POSTGRES_URL;
	const dsn = POSTGRES_URL ?? "";

	for (const mode of ["queued", "sent"] as const) {
		for (const owner of ["other", "none"] as const) {
			it.skipIf(skip)(
				`keeps the row, and stores the write ${mode === "queued" ? "not yet sent" : "already sent"} whole and once (${owner === "other" ? "another process opens the session" : "nobody opens it"})`,
				async () => {
					const seen = await runAfterRelease(dsn, mode, owner);
					expect({ rowKept: seen.rowKept, rows: seen.rowsBeforeWrite, write: seen.write }).toEqual({
						rowKept: true,
						rows: 1,
						write: "settled",
					});
					if (owner === "other") {
						// It waits for the row, or moves to a session of its own; it does not write B's file.
						const ready = seen.taker?.startsWith("ready ") ? JSON.parse(seen.taker.slice(6)) : undefined;
						expect(ready?.at === seen.file).toBe(false);
					}
					expect(seen.content.split("B: LAST ENTRY").length - 1).toBe(1);
					expect(seen.content).not.toContain("NEW OWNER ENTRY");
					expect(wholeLines(seen.content)).toBe(true);
				},
				60_000,
			);
		}
	}
});
