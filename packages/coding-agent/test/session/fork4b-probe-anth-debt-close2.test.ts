import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000001a1";
/** The session another writer puts at this session's sibling, which then no longer holds this session. */
const OTHER_ID = "01a1f100-0000-7000-8000-0000000002b2";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
/** A note's body the other writer revokes, and what it puts in its place (or marks the retired note with). */
const REVOKED_NOTE = "SYNTHETIC_REVOKED_NOTE_K7Q2";
/** What a read of the journal fails with where a case injects an I/O error. */
const READ_ERROR = "EIO: i/o error, read";
/** The label the user put on the assistant reply, and the one the other writer rewrites it to. */
const OLD_LABEL = "SYNTHETIC_OLD_LABEL_R2D4";
/** A tool call's argument the other writer rewrites in the assistant reply, and the value it writes. */
const REVOKED_ARGUMENT = "SYNTHETIC_REVOKED_ARGUMENT_H5T1";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function line(record: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...record })}\n`;
}

/** A `title_change` record: `t1` follows the label, any other follows `t1`. */
function titleLine(title: string, id = "t1"): string {
	return line({ type: "title_change", id, parentId: id === "t1" ? "l1" : "t1", source: "user", title });
}

/** The custom note the model is sent, whose body the other writer revokes. */
const NOTE_LINE = line({
	type: "custom_message",
	id: "n1",
	parentId: "r1",
	customType: "probe_note",
	content: REVOKED_NOTE,
	display: true,
	attribution: "agent",
});

/** The user's label on the assistant reply: a record the index, not the live messages, holds. */
function labelLine(label: string): string {
	return line({ type: "label", id: "l1", parentId: "n1", targetId: "a1", label });
}

/**
 * The session's journal, which has no title slot: a header titled "Old", a user turn, an assistant reply whose tool
 * call carries {@link REVOKED_ARGUMENT}, the tool's result, the note {@link NOTE_LINE}, the user's label on the reply,
 * the user's `title_change` record that set "Old", and a held `entry_patch` record that patches nothing yet
 * ({@link heldPatchLine}).
 */
function journal(): string {
	return (
		line({ type: "session", version: 3, id: ID, cwd: "/project", title: "Old", titleSource: "user" }) +
		line({
			type: "message",
			id: "u1",
			parentId: null,
			message: { role: "user", content: "run the probe", timestamp: 1 },
		}) +
		line({
			type: "message",
			id: "a1",
			parentId: "u1",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { note: REVOKED_ARGUMENT } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage,
				stopReason: "toolUse",
				timestamp: 2,
			},
		}) +
		line({
			type: "message",
			id: "r1",
			parentId: "a1",
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "probe",
				content: [{ type: "text", text: "probed" }],
				isError: false,
				timestamp: 3,
			},
		}) +
		NOTE_LINE +
		labelLine(OLD_LABEL) +
		titleLine("Old") +
		heldPatchLine()
	);
}

/**
 * The `entry_patch` record `p2` the journal holds, setting `patches`: none as the journal is written, and what the
 * other writer rewrites it to set.
 */
function heldPatchLine(patches: object[] = []): string {
	return line({ type: "custom", customType: "entry_patch", id: "p2", parentId: "t1", data: { patches } });
}

/** A root turn another writer appends, as an older build's turns are: each keeps this session's recovery failing. */
function racingTurn(index: number): string {
	return line({
		type: "message",
		id: `race${index}`,
		parentId: null,
		message: { role: "user", content: `racing turn ${index}`, timestamp: 1 },
	});
}

/**
 * Run `before(n)` as the `n`th read of `file` through `storage.readChunks` starts, and `after(n)` once it has read
 * every chunk, before it returns: what each does to the journal, the read it runs in sees. An error `before` returns
 * fails that read part-way, after its first chunk, as an I/O error does.
 */
function aroundReads(
	storage: SessionStorage,
	file: string,
	hooks: { before: (read: number) => Promise<Error | undefined>; after: (read: number) => Promise<void> },
): void {
	const readChunks = storage.readChunks?.bind(storage);
	if (!readChunks) throw new Error("the storage has no chunked read");
	let reads = 0;
	storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
		if (filePath !== file) {
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
			return;
		}
		const read = ++reads;
		const failure = await hooks.before(read);
		for await (const chunk of Reflect.apply(readChunks, storage, [filePath, ...rest])) {
			yield chunk;
			if (failure && chunk instanceof Uint8Array) throw failure;
		}
		await hooks.after(read);
	};
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`PROBE a queued fork debt across close, on ${adapter} storage`, () => {
		for (const first of ["replaced", "deleted"] as const) {
			it(`PROBE Z the second debt is paid before close when the first is ${first}`, async () => {
				using dir = TempDir.createSync("@omp-fork-debt-close-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const file = db
					? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
					: dir.join("session.jsonl");
				await storage.writeText(file, journal());
				await storage.drain();
				const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
				let closed = false;
				try {
					if (db) await manager.claimOpenedSession();
					else manager.claimForWriting();
					const notices: string[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice.reason));
					const read = async (at: string) =>
						(db ? (await db.row(at))?.content : fs.existsSync(at) ? fs.readFileSync(at, "utf8") : "") ?? "";
					const append = async (at: string, record: string) => {
						const writer = other.openWriter(at);
						await writer.append(record);
						await writer.close();
						await other.drain();
					};
					// First move, with every reconcile read of the journal left failing while the session writes the
					// first sibling: debt A stays owed.
					const expectReadError = (error: unknown) => expect(String(error)).toContain(READ_ERROR);
					let firstSibling: string | undefined;
					let failedReads = 0;
					await append(file, racingTurn(0));
					aroundReads(storage, file, {
						before: async () => {
							const now = manager.getSessionFile();
							if (now === file) return undefined;
							if (firstSibling === undefined) firstSibling = now;
							if (now !== firstSibling) return undefined;
							failedReads++;
							return Object.assign(new Error(READ_ERROR), { code: "EIO" });
						},
						after: async n => {
							if (manager.getSessionFile() === file) await append(file, racingTurn(n));
						},
					});
					// The reconcile read's failure rejects the write that met it (it is reported): the move has happened.
					await manager.rewriteEntries().catch(expectReadError);
					await manager.flush().catch(expectReadError);
					const firstAt = manager.getSessionFile() ?? "";
					if (!firstSibling) throw new Error("UNKNOWN: the first sibling was never observed");
					expect(firstAt).toBe(firstSibling);
					expect(failedReads).toBeGreaterThanOrEqual(2);
					expect(await read(firstAt)).toContain(REVOKED_NOTE);
					// Debt A's journal: read as it is, or put another session there, or deleted.
					if (first === "replaced") {
						await other.writeText(file, journal().replaceAll(ID, OTHER_ID));
						await other.drain();
						expect(await read(file)).toContain(OTHER_ID);
					} else {
						await other.unlink(file);
						await other.drain();
						expect(await read(file)).toBe("");
					}
					// Second move: the other writer appends to the first sibling after each read of it, so the session
					// leaves it as contested, and debt B queues behind debt A.
					let lastRace = 0;
					const raceAt = async (index: number) => {
						await append(firstAt, racingTurn(index));
						lastRace = index;
					};
					await raceAt(100);
					aroundReads(storage, firstAt, {
						before: async () => undefined,
						after: async n => {
							if (manager.getSessionFile() === firstAt) await raceAt(100 + n);
						},
					});
					await manager.rewriteEntries().catch(expectReadError);
					await manager.flush().catch(expectReadError);
					const finalAt = manager.getSessionFile() ?? "";
					// The session writes nothing more: it closes.
					await manager.close();
					closed = true;
					expect(lastRace).toBeGreaterThan(100);
					const stored = await read(finalAt);
					expect(stored).toContain("run the probe");
					expect({
						moves: [firstAt !== file, finalAt !== firstAt && finalAt !== file],
						notices,
						lastRaceStored: stored.includes(`"race${lastRace}"`),
					}).toEqual({
						moves: [true, true],
						notices: ["contested", "contested"],
						lastRaceStored: true,
					});
				} finally {
					if (!closed) await manager.close().catch(() => undefined);
					await other.drain();
				}
			}, 60_000);
		}
	});
}
