/**
 * What an older build stored on a compaction for its short resume (`resume`, or `resumeLeftOut`) reaches nothing but
 * its own stored line. The record copies entries from before the compaction, extension state and system prompts among
 * them, unredacted. So an open drops both fields, and gives the entries it gives for a copy of the session without
 * them; a share and a collab guest get neither; and the drop changes nothing stored: the session owes no write, and an
 * append, also after another writer's, leaves every older line as it was.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type ReplicatedEntry,
	serializeReplicatedEntry,
	withoutResumeRecord,
} from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant } from "../helpers/refusing-session-stores";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	openLeaseDb,
	rejection,
	STILL,
	userTurn,
} from "./sql-session-lease-fixture";

/** A value that only the records hold: in memory, in an upload or in a guest's frame it came from one. */
const COPIED = "copied-from-before-the-compaction";
const RECORD = {
	version: 9,
	sessionId: "s",
	carried: [{ entry: { type: "custom", data: COPIED } }],
	states: { a: COPIED },
};

interface OldSession {
	/** The transcript as the older build stored it: a compaction with a record, and one with the mark of none. */
	stored: string;
	/** The same transcript without the two fields. */
	plain: string;
	name: string;
}

/** A session with two compactions, model usage on a branch that was left behind, and `padding` bytes in its first turn. */
async function oldSession(padding = 0): Promise<OldSession> {
	using dir = TempDir.createSync("@omp-old-records-");
	const session = SessionManager.create(dir.path(), dir.join("sessions"));
	session.appendMessage(userTurn(`the first question ${"x".repeat(padding)}`));
	const kept = session.appendMessage(assistant("the first answer"));
	session.appendCompaction("the first summary", undefined, kept, 100);
	session.appendMessage(assistant("an answer on the branch that is left behind"));
	session.branch(kept);
	const second = session.appendMessage(userTurn("the second question"));
	session.appendCompaction("the second summary", undefined, second, 100);
	session.appendMessage(assistant("the last answer"));
	await session.close();
	const file = session.getSessionFile() as string;
	const fields = [{ resume: RECORD }, { resumeLeftOut: { reason: COPIED } }];
	const plain = fs
		.readFileSync(file, "utf8")
		.split("\n")
		.map(line => {
			if (!line.includes('"type":"compaction"')) return line;
			const { resume: _built, ...entry } = JSON.parse(line);
			return JSON.stringify(entry);
		})
		.join("\n");
	const stored = plain
		.split("\n")
		.map(line =>
			line.includes('"type":"compaction"') ? JSON.stringify({ ...JSON.parse(line), ...fields.shift() }) : line,
		)
		.join("\n");
	expect(fields).toEqual([]);
	return { stored, plain, name: path.basename(file) };
}

/** The entries and the usage an open of `text` at `file` gives, and whether the session then owes a write. */
async function opened(file: string, storage: SessionStorage) {
	const session = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const read = {
		entries: JSON.stringify(session.getEntries()),
		usage: session.getUsageStatistics(),
		owes: session.holdsUnsavedChange(),
	};
	await session.close();
	return read;
}

const STREAMED = 9 * 1024 * 1024;

describe("a session with an older build's resume records", () => {
	for (const [how, padding] of [
		["parsed whole", 0],
		["streamed", STREAMED],
	] as const) {
		it(`opens from a file as its copy without them does, and is not written, ${how}`, async () => {
			const { stored, plain, name } = await oldSession(padding);
			using dir = TempDir.createSync("@omp-old-records-");
			const file = dir.join(name);
			fs.writeFileSync(file, plain);
			const expected = await opened(file, new FileSessionStorage());
			fs.writeFileSync(file, stored);
			const read = await opened(file, new FileSessionStorage());

			expect(read.entries.includes(COPIED)).toBe(false);
			expect(read.entries === expected.entries).toBe(true);
			expect({ usage: read.usage, owes: read.owes }).toEqual({ usage: expected.usage, owes: false });
			expect(expected.usage.output).toBe(3);
			expect(fs.readFileSync(file, "utf8") === stored).toBe(true);
		}, 30_000);
	}

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`opens from ${adapter} as its copy without them does, and an append leaves them stored`,
			async () => {
				const { stored, plain, name } = await oldSession();
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const [file, copy] = [path.join(db.dir.path(), "old", name), path.join(db.dir.path(), "copy", name)];
				await storage.writeText(file, stored);
				await storage.writeText(copy, plain);
				await storage.drain();
				const expected = await opened(copy, storage);
				const read = await opened(file, storage);
				expect(read.entries.includes(COPIED)).toBe(false);
				expect(read).toEqual(expected);
				expect((await db.row(file))?.content).toBe(stored);

				const session = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
				session.appendMessage(userTurn("the next question"));
				await session.close();
				const content = (await db.row(file))?.content ?? "";
				expect(content.startsWith(stored)).toBe(true);
				expect(content.slice(stored.length)).toContain("the next question");
			},
			30_000,
		);

		it.skipIf(!url)(
			`stay as stored on ${adapter}, with another writer's line, when a close sealed before that conflict is refused`,
			async () => {
				const { stored, name } = await oldSession();
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = path.join(db.dir.path(), "old", name);
				await storage.writeText(file, stored);
				await storage.drain();
				const session = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
				await appendAsOlderBuild(db, file, "older1", "another writer's turn");
				const changed = (await db.row(file))?.content ?? "";
				expect(changed.startsWith(stored)).toBe(true);

				const next = session.appendMessage(userTurn("the next question"));
				session.seal({ keepEntries: true });
				expect(await rejection(session.close())).toBeInstanceOf(Error);
				expect((await db.row(file))?.content).toBe(changed);
				expect(session.getEntries().some(entry => entry.id === next)).toBe(true);
				session.releaseRetainedEntries();
			},
			30_000,
		);
	}

	it("appends after another writer's lines without a whole write, and leaves every stored record as it was", async () => {
		const { stored, name } = await oldSession();
		using dir = TempDir.createSync("@omp-old-records-");
		const file = dir.join(name);
		fs.writeFileSync(file, stored);
		const session = await SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });
		// An older build on the same file: it ends its turn, compacts, and stores a record of its own.
		const leaf = session.getLeafId();
		const timestamp = new Date().toISOString();
		const theirs = [
			{ type: "message", id: "aaaaaaaa", parentId: leaf, timestamp, message: assistant("another writer's answer") },
			{
				type: "compaction",
				id: "bbbbbbbb",
				parentId: "aaaaaaaa",
				timestamp,
				summary: "another writer's summary",
				firstKeptEntryId: "aaaaaaaa",
				tokensBefore: 100,
				resume: RECORD,
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		fs.appendFileSync(file, theirs);

		session.appendMessage(userTurn("the next question"));
		session.flushSync();
		expect(session.holdsUnsavedChange()).toBe(false);
		expect(JSON.stringify(session.getEntries()).includes(COPIED)).toBe(false);
		expect(session.getEntry("bbbbbbbb")).toMatchObject({ summary: "another writer's summary" });
		await session.close();
		const content = fs.readFileSync(file, "utf8");
		expect(content.startsWith(stored + theirs)).toBe(true);
		expect(
			content
				.slice((stored + theirs).length)
				.trimEnd()
				.split("\n"),
		).toHaveLength(1);
	});

	for (const [how, obfuscator] of [
		["with", new SecretObfuscator([{ type: "plain", content: "a-secret-that-is-nowhere-here" }])],
		["without", undefined],
	] as const) {
		it(`shares neither field, ${how} secrets to redact`, async () => {
			const { stored, name } = await oldSession();
			using dir = TempDir.createSync("@omp-old-records-");
			const file = dir.join(name);
			fs.writeFileSync(file, stored);
			const session = await SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });
			const upload = JSON.stringify(buildShareSnapshot(session, { obfuscator }));
			expect(upload).toContain("the second summary");
			expect(upload.includes(COPIED)).toBe(false);
			await session.close();
		});
	}

	it("sends a collab guest neither field of an entry that still holds them", () => {
		const entry = {
			type: "compaction",
			id: "bbbbbbbb",
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: "the summary",
			firstKeptEntryId: "aaaaaaaa",
			tokensBefore: 100,
			resume: RECORD,
			resumeLeftOut: { reason: COPIED },
		} as unknown as ReplicatedEntry;
		const { resume: _record, resumeLeftOut: _mark, ...rest } = entry as unknown as Record<string, unknown>;
		expect(withoutResumeRecord(entry)).toEqual(rest as unknown as ReplicatedEntry);
		expect(serializeReplicatedEntry(entry).json).toBe(JSON.stringify(rest));
		expect(entry).toHaveProperty("resume");
	});
});
