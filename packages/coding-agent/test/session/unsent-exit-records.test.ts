/**
 * The entries an exit kept because the session store had not taken them: written to a folder only the user can
 * read, and stored by the next open of their session only over a transcript that is theirs: a byte prefix of the
 * kept body (the writes that landed were the session's own), or exactly the transcript the session last knew. Any
 * other stored transcript is another writer's: the record stays, and the stored transcript is not replaced.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type UnsentRecordBasis,
	unsentRecordsOf,
	writeUnsentRecord,
} from "@oh-my-pi/pi-coding-agent/session/unsent-exit-records";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { assistant } from "../helpers/refusing-session-stores";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** The secret of unsent-exit-child.ts's secrets.yml, which both last entries hold. */
const SECRET = "unsent-exit-secret-6f1d2c9a";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	SessionManager.keepUnsentAtExit(undefined);
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@pi-unsent-exit-records-");
	tempDirs.push(dir);
	return dir;
}

const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const linesOf = (text: string): string[] => text.split(/(?<=\n)/);

/**
 * A stored session with two states of its transcript: `first`, with one answer, and `second`, with a second answer
 * after it. The file holds `second` when this returns.
 */
async function twoStates(dir: TempDir, name: string) {
	const manager = SessionManager.create(dir.path(), dir.join(name), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendMessage(assistant(`${name}: first answer`));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile() as string;
	const first = fs.readFileSync(file, "utf8");
	manager.appendMessage(assistant(`${name}: second answer`));
	await manager.flush();
	const second = fs.readFileSync(file, "utf8");
	const sessionId = manager.getSessionId();
	await manager.close();
	// The prefix case below is one only while the second state extends the first byte for byte.
	expect(second.startsWith(first) && second.length > first.length).toBe(true);
	return { file, first, second, sessionId, sessionDir: dir.join(name) };
}

function keep(
	records: string,
	session: { file: string; sessionId: string },
	body: string,
	basis: UnsentRecordBasis,
): string {
	return writeUnsentRecord(records, {
		sessionFile: session.file,
		sessionId: session.sessionId,
		reason: "refused",
		basis,
		lines: () => linesOf(body),
	});
}

/** Open the session the way a person's next start does, with exit records on. */
async function reopen(records: string, session: { file: string; sessionDir: string }): Promise<SessionManager> {
	SessionManager.keepUnsentAtExit(records);
	return SessionManager.open(session.file, session.sessionDir, new FileSessionStorage());
}

const answers = (manager: SessionManager): string => JSON.stringify(manager.getEntries());

/** Whether a log line's context names the record `record`. */
function namesRecord(context: unknown, record: string): boolean {
	return typeof context === "object" && context !== null && "record" in context && context.record === record;
}

describe("an exit record", () => {
	it("is written whole into a folder and a file only the user can read", () => {
		const dir = tempDir();
		const records = dir.join("records");
		fs.mkdirSync(records, { mode: 0o755 });
		fs.chmodSync(records, 0o755);
		const record = writeUnsentRecord(records, {
			sessionFile: dir.join("s.jsonl"),
			sessionId: "s",
			reason: "held",
			basis: { kind: "absent" },
			lines: () => ['{"type":"session","id":"s"}\n', '{"type":"message","id":"a"}\n'],
		});
		expect(fs.statSync(records).mode & 0o777).toBe(0o700);
		expect(fs.statSync(record).mode & 0o777).toBe(0o600);
		expect(fs.readdirSync(records)).toEqual([record.slice(records.length + 1)]);
		expect(record.endsWith(".jsonl")).toBe(true);
		const text = fs.readFileSync(record, "utf8");
		const trailer = JSON.parse(text.trimEnd().split("\n").at(-1) as string);
		expect(trailer).toMatchObject({ ompUnsentRecord: 1, sessionId: "s", reason: "held", basis: { kind: "absent" } });
		expect(unsentRecordsOf(records, dir.join("s.jsonl"))).toEqual([record]);
		expect(unsentRecordsOf(records, dir.join("other.jsonl"))).toEqual([]);
	});
});

describe("the next open of the session stores an exit record", () => {
	it("over a stored byte prefix of it: the writes that landed were the session's own", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const session = await twoStates(dir, "prefix");
		fs.writeFileSync(session.file, session.first);
		keep(records, session, session.second, { kind: "unknown" });
		const manager = await reopen(records, session);
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.second);
		expect(answers(manager)).toContain("prefix: second answer");
		expect(unsentRecordsOf(records, session.file)).toEqual([]);
		await manager.close();
	});

	it("that the store already holds exactly: the record goes and the file stays as it is", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const session = await twoStates(dir, "equal");
		keep(records, session, session.second, { kind: "size", size: session.first.length });
		const manager = await reopen(records, session);
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.second);
		expect(unsentRecordsOf(records, session.file)).toEqual([]);
		await manager.close();
	});

	it("over exactly the transcript the session last knew, by its length and header or by its digest", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		for (const by of ["size", "held", "absent"] as const) {
			const session = await twoStates(dir, `known-${by}`);
			// Not a byte prefix: an edit of an answer the store holds, as a rewrite carries one.
			const edited = session.second.replace(`known-${by}: first answer`, `known-${by}: first answer, edited`);
			expect(edited.startsWith(session.first)).toBe(false);
			if (by === "absent") fs.rmSync(session.file);
			else fs.writeFileSync(session.file, session.first);
			const basis: UnsentRecordBasis =
				by === "size"
					? { kind: "size", size: Buffer.byteLength(session.first) }
					: by === "held"
						? { kind: "held", size: Buffer.byteLength(session.first), storedSha256: sha256(session.first) }
						: { kind: "absent" };
			keep(records, session, edited, basis);
			const manager = await reopen(records, session);
			expect({ by, stored: fs.readFileSync(session.file, "utf8") === edited }).toEqual({ by, stored: true });
			expect(answers(manager)).toContain(`known-${by}: first answer, edited`);
			expect(unsentRecordsOf(records, session.file)).toEqual([]);
			await manager.close();
		}
	});

	it("never over another writer's transcript: the record stays and the stored one is not replaced", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await twoStates(dir, "other");
		// Another writer rewrote the session after the one the exit kept: neither a prefix nor the known transcript.
		const theirs = session.second.replace("other: second answer", "other: another writer's answer");
		fs.writeFileSync(session.file, theirs);
		const record = keep(records, session, session.second, { kind: "size", size: Buffer.byteLength(session.first) });
		const manager = await reopen(records, session);
		expect(fs.readFileSync(session.file, "utf8")).toBe(theirs);
		expect(unsentRecordsOf(records, session.file)).toEqual([record]);
		expect(warn.mock.calls.some(([, context]) => namesRecord(context, record))).toBe(true);
		await manager.close();
	});

	it("only whole: a record cut short stays, and the stored transcript is not replaced", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await twoStates(dir, "cut");
		fs.writeFileSync(session.file, session.first);
		const damages: Record<string, (record: string) => void> = {
			"its last line feed": record => fs.truncateSync(record, fs.statSync(record).size - 1),
			"part of its trailer": record => fs.truncateSync(record, fs.statSync(record).size - 40),
			// One byte of the body changed in place: the length still fits, the digest does not.
			"a byte of its body": record => {
				const fd = fs.openSync(record, "r+");
				fs.writeSync(fd, Buffer.from("X"), 0, 1, Buffer.byteLength(session.first) + 10);
				fs.closeSync(fd);
			},
		};
		for (const [damage, apply] of Object.entries(damages)) {
			const record = keep(records, session, session.second, { kind: "unknown" });
			apply(record);
			const manager = await reopen(records, session);
			expect({ damage, stored: fs.readFileSync(session.file, "utf8") === session.first }).toEqual({
				damage,
				stored: true,
			});
			expect(unsentRecordsOf(records, session.file)).toEqual([record]);
			expect(warn.mock.calls.filter(([, context]) => namesRecord(context, record))).toHaveLength(1);
			await manager.close();
			fs.rmSync(record);
		}
	});

	it("at a switch to the session too, as a resume inside a running process makes", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const session = await twoStates(dir, "switch");
		fs.writeFileSync(session.file, session.first);
		keep(records, session, session.second, { kind: "unknown" });
		SessionManager.keepUnsentAtExit(records);
		const manager = SessionManager.create(dir.path(), session.sessionDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		await manager.setSessionFile(session.file);
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.second);
		expect(answers(manager)).toContain("switch: second answer");
		expect(unsentRecordsOf(records, session.file)).toEqual([]);
		await manager.close();
	});

	it("not without exit records on: an open that did not opt in leaves the record", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const session = await twoStates(dir, "off");
		fs.writeFileSync(session.file, session.first);
		const record = keep(records, session, session.second, { kind: "unknown" });
		const manager = await SessionManager.open(session.file, session.sessionDir, new FileSessionStorage());
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.first);
		expect(unsentRecordsOf(records, session.file)).toEqual([record]);
		await manager.close();
	});
});

/** Run unsent-exit-child.ts in `mode` on `dir` (see there). */
async function runChild(dir: string, mode: "exit" | "closing" | "reopen", dsn: string | undefined) {
	const script = path.join(import.meta.dir, "unsent-exit-child.ts");
	const child = Bun.spawn([process.execPath, script, dir, mode, ...(dsn ? [dsn] : [])], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
		env: { ...process.env },
	});
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	return { code, stderr };
}

interface ChildFiles {
	table: string;
	b: string;
	c: string;
	closed: string;
	held: boolean;
}

function readJson(file: string): unknown {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function childFiles(dir: string): ChildFiles {
	const value = readJson(path.join(dir, "files.json"));
	if (
		typeof value !== "object" ||
		value === null ||
		!("table" in value && "b" in value && "c" in value && "closed" in value && "held" in value)
	)
		throw new Error("files.json is not the child's");
	return {
		table: String(value.table),
		b: String(value.b),
		c: String(value.c),
		closed: String(value.closed),
		held: value.held === true,
	};
}

describe("a process that exits while its store takes no session writes", () => {
	for (const { adapter, dsn } of [
		{ adapter: "sqlite", dsn: undefined },
		{ adapter: "postgres", dsn: POSTGRES_URL },
	]) {
		it.skipIf(adapter === "postgres" && !dsn)(
			`keeps the entries the store never took, masked, in a private folder, and the next open stores them (${adapter})`,
			async () => {
				const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-"));
				const sql = new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`);
				let table: string | undefined;
				try {
					const exited = await runChild(dir, "exit", dsn);
					if (!fs.existsSync(path.join(dir, "files.json")))
						throw new Error(`the child ended (${exited.code}) before it wrote files.json: ${exited.stderr}`);
					const files = childFiles(dir);
					table = files.table;
					const value = dsn ? "$1" : "?";
					const stored = async (file: string): Promise<string> => {
						const rows: Array<{ content: unknown }> = await sql.unsafe(
							`SELECT content FROM ${files.table} WHERE path = ${value}`,
							[file],
						);
						const parts: Array<{ content: unknown }> = await sql.unsafe(
							`SELECT content FROM ${files.table}_parts WHERE path = ${value} ORDER BY start_offset`,
							[file],
						);
						return [...rows, ...parts].map(row => String(row.content)).join("");
					};
					// B's close was refused and holds its transcript; C is live; neither last entry reached the store.
					expect({ code: exited.code, held: files.held, closed: files.closed.startsWith("rejected") }).toEqual({
						code: 0,
						held: true,
						closed: true,
					});
					for (const file of [files.b, files.c]) {
						expect(await stored(file)).toContain(": first entry");
						expect(await stored(file)).not.toContain("LAST ENTRY");
					}
					const records = path.join(dir, "unsent-sessions");
					expect(exited.stderr).toContain(
						`kept the last entries of 2 session files the session store had not taken in ${records}`,
					);
					expect(fs.statSync(records).mode & 0o777).toBe(0o700);
					const kept = fs.readdirSync(records);
					expect(kept).toHaveLength(2);
					for (const name of kept) {
						const record = path.join(records, name);
						expect(fs.statSync(record).mode & 0o777).toBe(0o600);
						const text = fs.readFileSync(record, "utf8");
						expect(text).toContain("LAST ENTRY");
						expect(text).toContain("[REDACTED:secrets.yml:");
						expect(text).not.toContain(SECRET);
					}

					const reopened = await runChild(dir, "reopen", dsn);
					expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
						code: 0,
						stderr: "",
					});
					const loaded = readJson(path.join(dir, "reopened.json"));
					for (const [name, file] of [
						["b", files.b],
						["c", files.c],
					] as const) {
						const content = await stored(file);
						expect(content).toContain(`${name.toUpperCase()}: LAST ENTRY`);
						expect(content).toContain("[REDACTED:secrets.yml:");
						expect(content).not.toContain(SECRET);
						expect(JSON.stringify(loaded)).toContain(`${name.toUpperCase()}: LAST ENTRY`);
					}
					expect(fs.readdirSync(records)).toEqual([]);
				} finally {
					if (dsn && table) await dropSessionStoreTables(sql, table, `${table}_leases`);
					await sql.close();
					await fs.promises.rm(dir, { recursive: true, force: true });
				}
			},
			120_000,
		);

		it.skipIf(adapter === "postgres" && !dsn)(
			`keeps the entries of a session whose close still runs when the exit stops waiting for the store (${adapter})`,
			async () => {
				// The close's write never ends, so the exit keeps the claim's lease row and no reopen is run here: the next
				// open of the session waits for that row, and stores the record once it takes the claim.
				const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-"));
				const sql = new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`);
				let table: string | undefined;
				try {
					const exited = await runChild(dir, "closing", dsn);
					if (!fs.existsSync(path.join(dir, "files.json")))
						throw new Error(`the child ended (${exited.code}) before it wrote files.json: ${exited.stderr}`);
					table = childFiles(dir).table;
					const records = path.join(dir, "unsent-sessions");
					expect(exited.stderr).toContain(
						`kept the last entries of 1 session file the session store had not taken in ${records}`,
					);
					const [name, ...others] = fs.readdirSync(records);
					expect(others).toEqual([]);
					const text = fs.readFileSync(path.join(records, String(name)), "utf8");
					const trailer = JSON.parse(text.trimEnd().split("\n").at(-1) ?? "");
					expect(trailer.reason).toBe("closing");
					expect(text).toContain("B: LAST ENTRY");
					expect(text).toContain("[REDACTED:secrets.yml:");
					expect(text).not.toContain(SECRET);
				} finally {
					if (dsn && table) await dropSessionStoreTables(sql, table, `${table}_leases`);
					await sql.close();
					await fs.promises.rm(dir, { recursive: true, force: true });
				}
			},
			120_000,
		);
	}
});
