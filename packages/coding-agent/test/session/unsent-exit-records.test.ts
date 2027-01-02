/**
 * The entries an exit kept because the session store had not taken them: written to a folder only the user can
 * read, and stored by the next open of their session only over a transcript that is theirs: a byte prefix of the
 * kept body (the writes that landed were the session's own), or exactly the transcript the session last knew, which a
 * tail record follows. Any other stored transcript is another writer's: the record stays, and the stored transcript is
 * not replaced or appended to.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotLine, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	keepUnsentRecords,
	type UnsentRecordBasis,
	type UnsentRecordSource,
	unsentRecordsOf,
	writeUnsentRecord,
} from "@oh-my-pi/pi-coding-agent/session/unsent-exit-records";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { assistant, fsError, installFullDisk } from "../helpers/refusing-session-stores";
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

/** A stored session's file and id, and three states of its transcript ({@link threeStates}). */
interface ThreeStates {
	file: string;
	first: string;
	second: string;
	third: string;
	sessionId: string;
	sessionDir: string;
}

/**
 * A stored session with three states of its transcript, each one answer longer than the last; each answer holds a
 * character of two bytes. The file holds the third when this returns.
 */
async function threeStates(dir: TempDir, name: string): Promise<ThreeStates> {
	const manager = SessionManager.create(dir.path(), dir.join(name), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const states: string[] = [];
	for (const answer of ["first", "second", "third"]) {
		manager.appendMessage(assistant(`${name}: ${answer} answer, ü`));
		await manager.ensureOnDisk();
		await manager.flush();
		states.push(fs.readFileSync(manager.getSessionFile() as string, "utf8"));
	}
	const file = manager.getSessionFile() as string;
	const sessionId = manager.getSessionId();
	await manager.close();
	const [first, second, third] = states as [string, string, string];
	expect(third.startsWith(second) && second.startsWith(first) && second.length > first.length).toBe(true);
	return { file, first, second, third, sessionId, sessionDir: dir.join(name) };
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
		form: "whole",
		basis,
		editsOwed: false,
		entryCount: linesOf(body).length,
		lines: () => linesOf(body),
	});
}

/**
 * Keep, as a tail of `session` after `after`, the bytes of `upTo` past it; with `head`, those lines before it, as a
 * session that owed a whole rewrite keeps its head.
 */
function keepTail(
	records: string,
	session: { file: string; sessionId: string },
	after: string,
	upTo: string,
	by: "size" | "held",
	{ editsOwed = false, head }: { editsOwed?: boolean; head?: string } = {},
): string {
	const size = Buffer.byteLength(after);
	const tail = Buffer.from(upTo).subarray(size).toString("utf8");
	return writeUnsentRecord(records, {
		sessionFile: session.file,
		sessionId: session.sessionId,
		reason: "refused",
		form: "tail",
		basis: by === "size" ? { kind: "size", size } : { kind: "held", size, storedSha256: sha256(after) },
		editsOwed,
		entryCount: linesOf(tail).length,
		lines: () => linesOf(tail),
		head: head === undefined ? undefined : () => linesOf(head),
	});
}

/** The head of `transcript`, its title slot and header lines, renamed to `title` and with request capture stopped. */
function renamedHead(transcript: string, title: string): string {
	const [slot, header] = linesOf(transcript) as [string, string];
	expect(parseTitleSlotLine(slot.trimEnd())).toBeDefined();
	const renamed = { ...JSON.parse(header), title, titleSource: "user", requestCaptureStop: "credential-match" };
	return `${serializeTitleSlot({ title, source: "user", updatedAt: new Date().toISOString() })}${JSON.stringify(renamed)}\n`;
}

/** `transcript` past its head. */
const pastHead = (transcript: string): string => linesOf(transcript).slice(2).join("");

/** The title in the title slot, and the header, that the stored transcript at `file` begins with. */
function storedHead(file: string): { title: string | undefined; header: Record<string, unknown> } {
	const [slot, header] = linesOf(fs.readFileSync(file, "utf8")) as [string, string];
	return { title: parseTitleSlotLine(slot.trimEnd())?.title, header: JSON.parse(header) };
}

/** A write the store refuses as a full disk does. */
const fullDisk = (): Error => fsError("ENOSPC", "ENOSPC: no space left on device, write");

/** Wait, a turn at a time for at most 5 s, until `done` holds. */
async function until(done: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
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
			form: "whole",
			basis: { kind: "absent" },
			editsOwed: false,
			entryCount: 1,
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

	it("only with a head it can hold: a whole record with one, or a head longer than the body, stays", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await twoStates(dir, "heads");
		fs.writeFileSync(session.file, session.first);
		const edits: Record<string, (trailer: { form: string; headBytes: number; bodyBytes: number }) => void> = {
			"a whole record with a head": trailer => {
				trailer.form = "whole";
			},
			"a head longer than the body": trailer => {
				trailer.headBytes = trailer.bodyBytes + 1;
			},
		};
		for (const [edit, apply] of Object.entries(edits)) {
			const head = renamedHead(session.first, "heads renamed");
			const record = keepTail(records, session, session.first, session.second, "size", { head });
			// The trailer is the line before the last line feed; the body's length and digest still fit.
			const lines = fs.readFileSync(record, "utf8").split("\n");
			const trailer = JSON.parse(lines.at(-2) ?? "");
			apply(trailer);
			lines[lines.length - 2] = JSON.stringify(trailer);
			fs.writeFileSync(record, lines.join("\n"), { mode: 0o600 });
			const manager = await reopen(records, session);
			expect({
				edit,
				stored: fs.readFileSync(session.file, "utf8") === session.first,
				kept: unsentRecordsOf(records, session.file),
				notWhole: warn.mock.calls.some(
					([line, context]) => String(line).includes("that is not whole") && namesRecord(context, record),
				),
			}).toEqual({ edit, stored: true, kept: [record], notWhole: true });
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

describe("the next open of the session appends an exit record's tail", () => {
	it("after exactly the transcript it follows, by its length and header or by its digest", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		for (const by of ["size", "held"] as const) {
			const session = await threeStates(dir, `follows-${by}`);
			fs.writeFileSync(session.file, session.first);
			keepTail(records, session, session.first, session.third, by);
			const manager = await reopen(records, session);
			expect({ by, stored: fs.readFileSync(session.file, "utf8") === session.third }).toEqual({ by, stored: true });
			expect(answers(manager)).toContain(`follows-${by}: third answer`);
			expect(unsentRecordsOf(records, session.file)).toEqual([]);
			await manager.close();
		}
	});

	it("the rest of it, where part of it is stored already: whole lines, or up to the middle of a line", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const stored: Record<string, (session: ThreeStates) => Buffer> = {
			"whole lines": session => Buffer.from(session.second),
			"inside a line": session => Buffer.from(session.second).subarray(0, Buffer.byteLength(session.first) + 20),
		};
		for (const [part, bytes] of Object.entries(stored)) {
			const session = await threeStates(dir, `landed-${part.replaceAll(" ", "-")}`);
			fs.writeFileSync(session.file, bytes(session));
			keepTail(records, session, session.first, session.third, "size");
			const manager = await reopen(records, session);
			expect({ part, stored: fs.readFileSync(session.file, "utf8") === session.third }).toEqual({
				part,
				stored: true,
			});
			expect(unsentRecordsOf(records, session.file)).toEqual([]);
			await manager.close();
		}
	});

	it("once: a record stored already, as a crash between the append and the delete leaves it, is only deleted", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const session = await threeStates(dir, "twice");
		fs.writeFileSync(session.file, session.first);
		const record = keepTail(records, session, session.first, session.third, "held");
		const copy = fs.readFileSync(record);
		const first = await reopen(records, session);
		await first.close();
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.third);
		fs.writeFileSync(record, copy, { mode: 0o600 });
		const second = await reopen(records, session);
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.third);
		expect(unsentRecordsOf(records, session.file)).toEqual([]);
		await second.close();
	});

	it("never after a transcript it does not follow: the record stays, and nothing is appended", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const cases: Record<string, { by: "size" | "held"; stored: (session: ThreeStates) => Buffer | undefined }> = {
			"another writer's append after it": {
				by: "size",
				stored: s =>
					Buffer.from(s.first + s.third.slice(s.second.length).replace("third answer", "another writer's answer")),
			},
			"its bytes changed and its length kept": {
				by: "held",
				stored: s => Buffer.from(s.first.replace("first answer", "first ANSWER")),
			},
			"the header of another session of its length": {
				by: "size",
				stored: s => Buffer.from(s.first.replaceAll(s.sessionId, `${s.sessionId.slice(0, -1)}#`)),
			},
			"a part of it": { by: "size", stored: s => Buffer.from(s.first).subarray(0, Buffer.byteLength(s.first) - 12) },
			"the middle of a character of the tail": {
				by: "size",
				stored: s => {
					const bytes = Buffer.from(s.second);
					return bytes.subarray(0, bytes.indexOf(Buffer.from("ü"), Buffer.byteLength(s.first)) + 1);
				},
			},
			"no transcript": { by: "size", stored: () => undefined },
		};
		for (const [name, { by, stored }] of Object.entries(cases)) {
			const session = await threeStates(dir, `not-${name.replaceAll(" ", "-").replaceAll("'", "")}`);
			const bytes = stored(session);
			if (bytes) fs.writeFileSync(session.file, bytes);
			else fs.rmSync(session.file);
			const record = keepTail(records, session, session.first, session.third, by);
			const before = bytes ? fs.readFileSync(session.file) : undefined;
			const manager = await reopen(records, session);
			const after = fs.existsSync(session.file) ? fs.readFileSync(session.file) : undefined;
			// Without a stored transcript, the open starts the session's file anew, with none of the tail's entries.
			const unchanged =
				before === undefined ? !after?.toString("utf8").includes("second answer") : after?.equals(before);
			expect({ name, unchanged }).toEqual({ name, unchanged: true });
			expect({ name, kept: unsentRecordsOf(records, session.file) }).toEqual({ name, kept: [record] });
			// Kept by the rule, as a line that names the record says, not by a store that failed midway.
			const lines = warn.mock.calls
				.filter(([, context]) => namesRecord(context, record))
				.map(([line]) => String(line));
			expect({
				name,
				named: lines.length > 0,
				failed: lines.some(line => line.includes("storing it failed")),
			}).toEqual({
				name,
				named: true,
				failed: false,
			});
			await manager.close();
			fs.rmSync(record);
		}
	});

	it("written while edits were owed: the entries are stored, and the log says the edits were not", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "edits");
		fs.writeFileSync(session.file, session.first);
		const record = keepTail(records, session, session.first, session.third, "size", { editsOwed: true });
		const manager = await reopen(records, session);
		expect(fs.readFileSync(session.file, "utf8")).toBe(session.third);
		expect(
			warn.mock.calls.some(
				([message, context]) => String(message).includes("in-place edits") && namesRecord(context, record),
			),
		).toBe(true);
		await manager.close();
	});

	it("with the head of a session that owed a whole rewrite: the entries; the session the open loads takes the head, the record goes, and the session's whole write stores the head", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "head");
		fs.writeFileSync(session.file, session.first);
		const record = keepTail(records, session, session.first, session.third, "size", {
			head: renamedHead(session.first, "head renamed"),
		});
		const opens = [];
		for (const open of [0, 1]) {
			const manager = await reopen(records, session);
			const { title, header } = storedHead(session.file);
			opens.push({
				open,
				entries: pastHead(fs.readFileSync(session.file, "utf8")) === pastHead(session.third),
				storedTitle: title,
				storedStop: header.requestCaptureStop,
				title: manager.getSessionName(),
				stop: manager.getHeader()?.requestCaptureStop,
				records: fs.readdirSync(records),
			});
			await manager.close();
		}
		expect(opens).toEqual(
			[0, 1].map(open => ({
				open,
				entries: true,
				storedTitle: "head renamed",
				storedStop: "credential-match",
				title: "head renamed",
				stop: "credential-match",
				records: [],
			})),
		);
		expect(
			warn.mock.calls.some(
				([line, context]) => String(line).includes("Took the session head") && namesRecord(context, record),
			),
		).toBe(true);
	});

	it("with a head, once: after a kill between its tail stored and its head taken, the next open takes only the head", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		const session = await threeStates(dir, "head-once");
		keepTail(records, session, session.first, session.third, "size", {
			head: renamedHead(session.first, "once renamed"),
		});
		// The file holds the third state: the tail is stored, the head is not.
		const manager = await reopen(records, session);
		const { title, header } = storedHead(session.file);
		expect({
			entries: pastHead(fs.readFileSync(session.file, "utf8")) === pastHead(session.third),
			title,
			stop: header.requestCaptureStop,
			records: fs.readdirSync(records),
			name: manager.getSessionName(),
		}).toEqual({ entries: true, title: "once renamed", stop: "credential-match", records: [], name: "once renamed" });
		await manager.close();
	});

	it("with heads in two records: the session takes the newest head, the stop of the request capture in the older still counts, and both records go", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "two-heads");
		fs.writeFileSync(session.file, session.first);
		keepTail(records, session, session.first, session.second, "size", {
			head: renamedHead(session.first, "older renamed"),
		});
		const newer = renamedHead(session.first, "newer renamed").replace(',"requestCaptureStop":"credential-match"', "");
		expect(newer).not.toContain("requestCaptureStop");
		keepTail(records, session, session.second, session.third, "size", { head: newer });
		const manager = await reopen(records, session);
		const { title, header } = storedHead(session.file);
		expect({
			entries: pastHead(fs.readFileSync(session.file, "utf8")) === pastHead(session.third),
			storedTitle: title,
			storedStop: header.requestCaptureStop,
			title: manager.getSessionName(),
			records: fs.readdirSync(records),
		}).toEqual({
			entries: true,
			storedTitle: "newer renamed",
			storedStop: "credential-match",
			title: "newer renamed",
			records: [],
		});
		await manager.close();
	});

	it("after the tail an earlier record of the same open stored, where both followed one transcript, as two exits in one outage keep them", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "chain");
		fs.writeFileSync(session.file, session.first);
		keepTail(records, session, session.first, session.second, "size");
		// The second exit's session opened the first state again: its answer follows the first answer, not the second.
		const [firstAnswer] = linesOf(pastHead(session.first)).map(line => JSON.parse(line));
		const third = JSON.parse(linesOf(session.third).at(-1) ?? "");
		const branch = `${JSON.stringify({ ...third, parentId: firstAnswer.id })}\n`;
		keepTail(records, session, session.first, session.first + branch, "size");
		const manager = await reopen(records, session);
		expect({ stored: fs.readFileSync(session.file, "utf8"), records: fs.readdirSync(records) }).toEqual({
			stored: session.second + branch,
			records: [],
		});
		expect(manager.getLeafId()).toBe(third.id);
		await manager.close();
	});

	it("with a head, never over a stored title renamed after the exit: the stored title stays, the rest of the head and the entries are stored", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "newer");
		const head = renamedHead(session.first, "renamed at the exit");
		// Another process renamed the session later, in place: the title slot keeps its length, so the tail follows.
		const later = new Date(Date.now() + 60_000).toISOString();
		const first = `${serializeTitleSlot({ title: "renamed later", source: "user", updatedAt: later })}${linesOf(session.first).slice(1).join("")}`;
		fs.writeFileSync(session.file, first);
		const record = keepTail(records, session, session.first, session.third, "size", { head });
		const manager = await reopen(records, session);
		const { title, header } = storedHead(session.file);
		expect({
			entries: pastHead(fs.readFileSync(session.file, "utf8")) === pastHead(session.third),
			storedTitle: title,
			headerTitle: header.title,
			storedStop: header.requestCaptureStop,
			title: manager.getSessionName(),
			stop: manager.getHeader()?.requestCaptureStop,
			records: fs.readdirSync(records),
			named: warn.mock.calls.some(
				([line, context]) => String(line).includes("renamed after that exit") && namesRecord(context, record),
			),
		}).toEqual({
			entries: true,
			storedTitle: "renamed later",
			headerTitle: "renamed later",
			storedStop: "credential-match",
			title: "renamed later",
			stop: "credential-match",
			records: [],
			named: true,
		});
		await manager.close();
	});

	it("with a head whose whole write the store refuses: the session holds the stop of the request capture and the title from its load on, the record is gone, and the close stores them", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		for (const via of ["open", "switch"] as const) {
			const session = await threeStates(dir, `refused-${via}`);
			fs.writeFileSync(session.file, session.first);
			const before = storedHead(session.file);
			keepTail(records, session, session.first, session.third, "size", {
				head: renamedHead(session.first, `${via} renamed`),
			});
			SessionManager.keepUnsentAtExit(records);
			const probe =
				via === "switch"
					? SessionManager.create(dir.path(), session.sessionDir, new FileSessionStorage(), {
							suppressBreadcrumb: true,
						})
					: undefined;
			// The stop the switching session holds at its first write, which is the first thing after its load.
			const seen: Array<string | undefined> = [];
			const refused = spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockImplementation(async () => {
				if (probe) seen.push(probe.getHeader()?.requestCaptureStop);
				throw fullDisk();
			});
			const manager =
				probe ?? (await SessionManager.open(session.file, session.sessionDir, new FileSessionStorage()));
			if (probe) await probe.setSessionFile(session.file);
			refused.mockRestore();
			const stored = storedHead(session.file);
			expect({
				via,
				seen,
				stop: manager.getHeader()?.requestCaptureStop,
				title: manager.getSessionName(),
				records: fs.readdirSync(records),
				entries: fs.readFileSync(session.file, "utf8") === session.third,
				storedTitle: stored.title,
				storedStop: stored.header.requestCaptureStop,
			}).toEqual({
				via,
				seen: probe ? ["credential-match"] : [],
				stop: "credential-match",
				title: `${via} renamed`,
				records: [],
				entries: true,
				storedTitle: before.title,
				storedStop: undefined,
			});
			manager.seal();
			await manager.close();
			const closed = storedHead(session.file);
			expect({ via, title: closed.title, stop: closed.header.requestCaptureStop }).toEqual({
				via,
				title: `${via} renamed`,
				stop: "credential-match",
			});
		}
	});

	it("with a head the store could not take at the open: the session holds only its stop of the request capture, in memory, and the record stays for the next open, which takes the head", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "outage");
		fs.writeFileSync(session.file, session.first);
		const record = keepTail(records, session, session.first, session.third, "size", {
			head: renamedHead(session.first, "outage renamed"),
		});
		const disk = installFullDisk(target => target.startsWith(session.sessionDir));
		disk.dirs = false;
		const manager = await reopen(records, session);
		expect({
			stop: manager.getHeader()?.requestCaptureStop,
			title: manager.getSessionName(),
			stored: fs.readFileSync(session.file, "utf8") === session.first,
			records: unsentRecordsOf(records, session.file),
			named: warn.mock.calls.some(
				([line, context]) => String(line).includes("stop of the request capture") && namesRecord(context, record),
			),
		}).toEqual({ stop: "credential-match", title: undefined, stored: true, records: [record], named: true });
		await manager.close();
		disk.full = false;
		const next = await reopen(records, session);
		const { title, header } = storedHead(session.file);
		expect({
			entries: pastHead(fs.readFileSync(session.file, "utf8")) === pastHead(session.third),
			title,
			stop: header.requestCaptureStop,
			name: next.getSessionName(),
			records: fs.readdirSync(records),
		}).toEqual({
			entries: true,
			title: "outage renamed",
			stop: "credential-match",
			name: "outage renamed",
			records: [],
		});
		await next.close();
	});

	it("never from an open that only reads: it leaves a record with a head and the records after it, and the next open that writes takes them", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await threeStates(dir, "read-only");
		fs.writeFileSync(session.file, session.first);
		const withHead = keepTail(records, session, session.first, session.second, "size", {
			head: renamedHead(session.first, "read-only renamed"),
		});
		const after = keepTail(records, session, session.second, session.third, "size");
		SessionManager.keepUnsentAtExit(records);
		const reader = await SessionManager.open(session.file, session.sessionDir, new FileSessionStorage(), {
			readOnly: true,
		});
		expect({
			stored: fs.readFileSync(session.file, "utf8") === session.first,
			records: unsentRecordsOf(records, session.file),
			stop: reader.getHeader()?.requestCaptureStop,
		}).toEqual({ stored: true, records: [withHead, after], stop: undefined });
		await reader.close();
		const writer = await reopen(records, session);
		const { title, header } = storedHead(session.file);
		expect({
			entries: pastHead(fs.readFileSync(session.file, "utf8")) === pastHead(session.third),
			title,
			stop: header.requestCaptureStop,
			records: fs.readdirSync(records),
		}).toEqual({ entries: true, title: "read-only renamed", stop: "credential-match", records: [] });
		await writer.close();
	});

	it("after deleting the partial records of exits that died while they wrote them, never one whose writer lives or wrote it lately", async () => {
		const dir = tempDir();
		const records = dir.join("records");
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await twoStates(dir, "partials");
		// A record of the stored transcript: it goes at the open, and its name gives the session's key.
		const key = path.basename(keep(records, session, session.second, { kind: "unknown" })).slice(0, 32);
		// Above the largest process id Linux gives: no process has it.
		const gone = 4_194_305;
		const longAgo = (Date.now() - 120_000) / 1000;
		let made = 0;
		const partial = (pid: number, written: "long ago" | "now", ofKey = key): string => {
			const name = `${ofKey}-${Date.now()}-${pid}-${made++}.partial`;
			fs.writeFileSync(path.join(records, name), '{"type":"message"}\n');
			if (written === "long ago") fs.utimesSync(path.join(records, name), longAgo, longAgo);
			return name;
		};
		partial(gone, "long ago");
		const kept = [
			partial(process.pid, "long ago"),
			partial(gone, "now"),
			partial(gone, "long ago", "0".repeat(32)),
		].sort();
		const manager = await reopen(records, session);
		expect(fs.readdirSync(records).sort()).toEqual(kept);
		await manager.close();
	});
});

describe("an exit keeps the records of its sessions", () => {
	it("those with the fewest entries first, within its time: stderr names each session it had no time for", () => {
		const dir = tempDir();
		const records = dir.join("records");
		let now = 1_000_000;
		spyOn(Date, "now").mockImplementation(() => now);
		const source = (name: string, entryCount: number, lines: () => Iterable<string>): UnsentRecordSource => ({
			sessionFile: dir.join(`${name}.jsonl`),
			sessionId: name,
			reason: "refused",
			form: "tail",
			basis: { kind: "size", size: 100 },
			editsOwed: false,
			entryCount,
			lines,
		});
		// Each of its windows takes 120 ms of the exit's 100.
		const huge = source("huge", 1000, function* () {
			for (let line = 0; line < 4; line++) {
				now += 60;
				yield `${"x".repeat(600 * 1024)}\n`;
			}
		});
		const after = source("after", 5000, () => ['{"type":"message","id":"c"}\n']);
		const small = source("small", 2, () => ['{"type":"message","id":"a"}\n']);
		const middle = source("middle", 50, () => ['{"type":"message","id":"b"}\n']);
		const said: string[] = [];
		keepUnsentRecords(records, [huge, after, small, middle], 100, line => said.push(line));
		const kept = (item: UnsentRecordSource): number => unsentRecordsOf(records, item.sessionFile).length;
		expect([kept(small), kept(middle), kept(huge), kept(after)]).toEqual([1, 1, 0, 0]);
		expect(fs.readdirSync(records).filter(name => name.endsWith(".partial"))).toEqual([]);
		expect(said).toHaveLength(2);
		expect(said[0]).toContain(
			`kept the last entries of 2 session files the session store had not taken in ${records}`,
		);
		expect(said[1]).toContain("could not keep the last entries of 2 session files");
		expect(said[1]).toContain("the exit had no time left to write them (100 ms)");
		expect(said[1]).toContain(`${huge.sessionFile}, ${after.sessionFile}`);
	});
});

describe("a close stores a whole rewrite owed since the store refused it", () => {
	it("a stop of the request capture: the close stores it, or, refused again, holds the session, whose send stores it", async () => {
		const dir = tempDir();
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const storage = new FileSessionStorage();
		const disk = installFullDisk(target => target.startsWith(dir.path()), false);
		disk.dirs = false;
		for (const close of ["lands", "refused again"] as const) {
			const session = await twoStates(dir, `stop-${close.replace(" ", "-")}`);
			const manager = await SessionManager.open(session.file, session.sessionDir, storage);
			disk.full = true;
			await manager.stopRequestCapture(manager.getSessionId(), "credential-match").catch(() => undefined);
			const refused = storedHead(session.file).header.requestCaptureStop;
			disk.full = close === "refused again";
			manager.seal();
			const closed = await manager.close().then(
				() => "closed",
				() => "rejected",
			);
			const held = manager.holdsTranscript();
			if (close === "refused again") {
				// The store takes writes again, and another session's write lands: that wakes the held send.
				disk.full = false;
				const waker = SessionManager.create(dir.path(), dir.join("waker"), storage, { suppressBreadcrumb: true });
				waker.appendMessage(assistant("one landed append"));
				await waker.ensureOnDisk();
				await waker.flush();
				await until(() => !manager.holdsTranscript(), "the held send");
				await waker.close();
			}
			expect({ close, refused, closed, held, stop: storedHead(session.file).header.requestCaptureStop }).toEqual({
				close,
				refused: undefined,
				closed: close === "lands" ? "closed" : "rejected",
				held: close !== "lands",
				stop: "credential-match",
			});
			manager.releaseRetainedEntries();
		}
	});

	it("nothing for a session whose load alone owes a whole rewrite: its open and its close write nothing", async () => {
		const dir = tempDir();
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const session = await twoStates(dir, "unchanged");
		// A malformed line between the entries: the load owes the whole rewrite that drops it, and no write was refused.
		const [slot, header, ...entries] = linesOf(session.second) as [string, string, ...string[]];
		const malformed = `${slot}${header}{"type":"message",\n${entries.join("")}`;
		fs.writeFileSync(session.file, malformed);
		const writes = spyOn(FileSessionStorage.prototype, "writeLinesAtomic");
		const manager = await SessionManager.open(session.file, session.sessionDir, new FileSessionStorage());
		manager.seal();
		await manager.close();
		expect({
			writes: writes.mock.calls.length,
			stored: fs.readFileSync(session.file, "utf8") === malformed,
		}).toEqual({ writes: 0, stored: true });
	});
});

/** Run unsent-exit-child.ts in `mode` on `dir` (see there). */
async function runChild(
	dir: string,
	mode: "exit" | "closing" | "torn" | "gone" | "renamed" | "readopt" | "reopen",
	dsn: string | undefined,
) {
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
	d: string;
	e: string;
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
		d: "d" in value ? String(value.d) : "",
		e: "e" in value ? String(value.e) : "",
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
					// B's close was refused and holds its transcript; C is live; D and E owe a whole rewrite for their new
					// titles and request-capture stops; no last entry reached the store.
					expect({ code: exited.code, held: files.held, closed: files.closed.startsWith("rejected") }).toEqual({
						code: 0,
						held: true,
						closed: true,
					});
					const sessionsOf = [
						["b", files.b],
						["c", files.c],
						["d", files.d],
						["e", files.e],
					] as const;
					for (const [, file] of sessionsOf) {
						expect(await stored(file)).toContain(": first entry");
						expect(await stored(file)).not.toContain("LAST ENTRY");
					}
					const records = path.join(dir, "unsent-sessions");
					expect(exited.stderr).toContain(
						`kept the last entries of 4 session files the session store had not taken in ${records}`,
					);
					expect(fs.statSync(records).mode & 0o777).toBe(0o700);
					const kept = fs.readdirSync(records);
					expect(kept).toHaveLength(4);
					const forms: Record<string, unknown> = {};
					for (const name of kept) {
						const record = path.join(records, name);
						expect(fs.statSync(record).mode & 0o777).toBe(0o600);
						const text = fs.readFileSync(record, "utf8");
						const lines = text.trimEnd().split("\n");
						const trailer = JSON.parse(lines.at(-1) ?? "");
						const session = sessionsOf.find(([, file]) => file === trailer.sessionFile)?.[0] ?? "none";
						const body = lines.slice(0, -1).join("\n");
						// A tail holds only the entries past the stored ones, and the session's head where it owed a rewrite;
						// the whole record holds them all.
						forms[session] = {
							form: trailer.form,
							editsOwed: trailer.editsOwed,
							head: trailer.headBytes > 0,
							last: body.includes(`${session.toUpperCase()}: LAST ENTRY`),
							first: body.includes(": first entry"),
						};
						expect(text).toContain("[REDACTED:secrets.yml:");
						expect(text).not.toContain(SECRET);
					}
					expect(forms).toEqual({
						b: { form: "tail", editsOwed: false, head: false, last: true, first: false },
						c: { form: "tail", editsOwed: false, head: false, last: true, first: false },
						d: { form: "whole", editsOwed: false, head: false, last: true, first: true },
						e: { form: "tail", editsOwed: false, head: true, last: true, first: false },
					});

					const reopened = await runChild(dir, "reopen", dsn);
					expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
						code: 0,
						stderr: "",
					});
					const { entries, heads } = readJson(path.join(dir, "reopened.json")) as {
						entries: Record<string, string>;
						heads: Record<string, unknown>;
					};
					for (const [name, file] of sessionsOf) {
						const content = await stored(file);
						expect(content).toContain(`${name.toUpperCase()}: LAST ENTRY`);
						expect(content).toContain("[REDACTED:secrets.yml:");
						expect(content).not.toContain(SECRET);
						expect(entries[name]).toContain(`${name.toUpperCase()}: LAST ENTRY`);
					}
					// The new titles and request-capture stops are stored, whole or with the tail, and stay at the next open.
					const renamed = (title: string) => [0, 1].map(() => ({ title, stop: "credential-match" }));
					expect(heads).toEqual({
						b: [0, 1].map(() => ({ title: null, stop: null })),
						c: [0, 1].map(() => ({ title: null, stop: null })),
						d: renamed("D renamed"),
						e: renamed("E renamed"),
					});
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

	for (const { mode, held, basis } of [
		{ mode: "torn", held: "more of than the entries it confirmed, as a torn append leaves it", basis: "held" },
		{ mode: "gone", held: "none of, its file deleted", basis: "absent" },
	] as const) {
		it(`keeps whole, with every entry, a held transcript the store holds ${held}`, async () => {
			const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-"));
			try {
				const exited = await runChild(dir, mode, undefined);
				if (!fs.existsSync(path.join(dir, "files.json")))
					throw new Error(`the child ended (${exited.code}) before it wrote files.json: ${exited.stderr}`);
				const files = childFiles(dir);
				expect({ code: exited.code, held: files.held }).toEqual({ code: 0, held: true });
				const records = path.join(dir, "unsent-sessions");
				const [name, ...others] = fs.readdirSync(records);
				expect(others).toEqual([]);
				const text = fs.readFileSync(path.join(records, String(name)), "utf8");
				const trailer = JSON.parse(text.trimEnd().split("\n").at(-1) ?? "");
				// A tail would follow the torn append's first bytes, or a stored transcript that is not there.
				expect({ form: trailer.form, basis: trailer.basis.kind }).toEqual({ form: "whole", basis });
				const reopened = await runChild(dir, "reopen", undefined);
				expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
					code: 0,
					stderr: "",
				});
				const stored = fs.readFileSync(files.b, "utf8");
				expect(stored).toContain("B: first entry");
				expect(stored).toContain("B: LAST ENTRY");
				expect(stored).not.toContain("torn-append");
				expect(fs.readdirSync(records)).toEqual([]);
			} finally {
				await fs.promises.rm(dir, { recursive: true, force: true });
			}
		}, 120_000);
	}

	it("keeps with the tail the new title and header field of a session too large for a whole record, and the next open stores them", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-"));
		try {
			const exited = await runChild(dir, "renamed", undefined);
			if (!fs.existsSync(path.join(dir, "files.json")))
				throw new Error(`the child ended (${exited.code}) before it wrote files.json: ${exited.stderr}`);
			const files = childFiles(dir);
			expect(exited.code).toBe(0);
			const records = path.join(dir, "unsent-sessions");
			const [name, ...others] = fs.readdirSync(records);
			expect(others).toEqual([]);
			const trailer = JSON.parse(
				fs
					.readFileSync(path.join(records, String(name)), "utf8")
					.trimEnd()
					.split("\n")
					.at(-1) ?? "",
			);
			expect({ form: trailer.form, head: trailer.headBytes > 0, editsOwed: trailer.editsOwed }).toEqual({
				form: "tail",
				head: true,
				editsOwed: false,
			});
			const reopened = await runChild(dir, "reopen", undefined);
			expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
				code: 0,
				stderr: "",
			});
			const { heads } = readJson(path.join(dir, "reopened.json")) as { heads: unknown };
			expect(heads).toEqual({ b: [0, 1].map(() => ({ title: "B renamed", stop: "credential-match" })) });
			expect(fs.readFileSync(files.b, "utf8")).toContain("B: LAST ENTRY");
			expect(fs.readdirSync(records)).toEqual([]);
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}, 120_000);

	it("keeps the head again at the exit of a session that took it from a record and whose whole write the store refused, and the next open stores it", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "unsent-exit-"));
		try {
			const renamed = await runChild(dir, "renamed", undefined);
			expect({ code: renamed.code, stderr: renamed.code === 0 ? "" : renamed.stderr }).toEqual({
				code: 0,
				stderr: "",
			});
			const files = childFiles(dir);
			const records = path.join(dir, "unsent-sessions");
			const [first] = fs.readdirSync(records);
			const readopted = await runChild(dir, "readopt", undefined);
			expect(readopted.code).toBe(0);
			expect(readopted.stderr).toContain(
				`kept the last entries of 1 session file the session store had not taken in ${records}`,
			);
			const seen = readJson(path.join(dir, "readopt.json")) as {
				before: string[];
				after: string[];
				title: string | null;
				stop: string | null;
				stored: string;
			};
			expect({
				before: seen.before,
				after: seen.after,
				title: seen.title,
				stop: seen.stop,
				last: seen.stored.includes("B: LAST ENTRY"),
				storedStop: JSON.parse(linesOf(seen.stored)[1] ?? "{}").requestCaptureStop ?? null,
			}).toEqual({
				before: [first],
				after: [],
				title: "B renamed",
				stop: "credential-match",
				last: true,
				storedStop: null,
			});
			// The exit kept the head again, in a tail of no entries: the store holds them all.
			const [again, ...others] = fs.readdirSync(records);
			expect({ others, same: again === first }).toEqual({ others: [], same: false });
			const trailer = JSON.parse(
				fs
					.readFileSync(path.join(records, String(again)), "utf8")
					.trimEnd()
					.split("\n")
					.at(-1) ?? "",
			);
			expect({
				form: trailer.form,
				head: trailer.headBytes > 0,
				entries: trailer.bodyBytes - trailer.headBytes,
			}).toEqual({ form: "tail", head: true, entries: 0 });
			const reopened = await runChild(dir, "reopen", undefined);
			expect({ code: reopened.code, stderr: reopened.code === 0 ? "" : reopened.stderr }).toEqual({
				code: 0,
				stderr: "",
			});
			const { heads } = readJson(path.join(dir, "reopened.json")) as { heads: unknown };
			expect(heads).toEqual({ b: [0, 1].map(() => ({ title: "B renamed", stop: "credential-match" })) });
			const stored = fs.readFileSync(files.b, "utf8");
			expect({
				last: stored.includes("B: LAST ENTRY"),
				stop: JSON.parse(linesOf(stored)[1] ?? "{}").requestCaptureStop,
			}).toEqual({ last: true, stop: "credential-match" });
			expect(fs.readdirSync(records)).toEqual([]);
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}, 120_000);
});
