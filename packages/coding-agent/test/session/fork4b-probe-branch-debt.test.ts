import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f100-0000-7000-8000-0000000001a1";
const ROOT = "The original conversation";
const OLD_NOTE = "SYNTHETIC_REVOKED_NOTE_K7Q2";
const NEW_NOTE = "SYNTHETIC_PUBLIC_NOTE_W3M8";
const INNER_NOTE = "SYNTHETIC_INNER_NOTE_H2J7";
const OUTER_NOTE = "SYNTHETIC_OUTER_NOTE_P4M9";
const REVOKED_OUTER = "SYNTHETIC_OUTER_NOTE_REMOVED";
const LATE_ID = "late-source-turn";
const LATE_TEXT = "Written in the original journal after the sibling was published";
const COPY_TURN = "Continue from this copy";

const CASES = [
	{ name: "a branch retaining the note takes in its revocation", firstCut: undefined, lastCut: "outer", excluded: [] },
	{ name: "a full fork takes in the revocation", firstCut: undefined, lastCut: undefined, excluded: [] },
	{ name: "a branch never imports the note it cut", firstCut: undefined, lastCut: "inner", excluded: ["outer"] },
	{
		name: "a branch of a branch excludes both cuts",
		firstCut: "inner",
		lastCut: "kept",
		excluded: ["inner", "outer"],
	},
	{ name: "a fork of a branch preserves the first cut", firstCut: "inner", lastCut: undefined, excluded: ["outer"] },
] as const;

function line(record: object): string {
	return `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
}

function note(id: string, parentId: string, content: string): string {
	return line({
		type: "custom_message",
		id,
		parentId,
		customType: "probe_note",
		content,
		display: true,
		attribution: "agent",
	});
}

function record(text: string, id: string): unknown {
	return Bun.JSONL.parse(text).find(entry => isRecord(entry) && entry.id === id);
}

async function copySession(manager: SessionManager, storage: SessionStorage, cut?: string): Promise<string> {
	const previous = manager.getSessionFile();
	const fork = cut === undefined ? await manager.fork() : undefined;
	const copy = cut === undefined ? fork?.newSessionFile : manager.createBranchedSession(cut);
	if (!copy || copy === previous || copy !== manager.getSessionFile()) {
		throw new Error("UNKNOWN: the copy did not get its own journal");
	}
	if (fork) await copySessionArtifacts(fork.oldSessionFile, fork.newSessionFile, storage);
	await manager.flush();
	return copy;
}

async function whileFileIsUnreadable(file: string, copy: () => Promise<void>): Promise<void> {
	// File storage can reconcile synchronously through the filesystem during a branch copy.
	const parked = `${file}.parked`;
	await fs.rename(file, parked);
	try {
		await fs.mkdir(file);
		try {
			await expect(fs.readFile(file)).rejects.toMatchObject({ code: "EISDIR" });
			await copy();
		} finally {
			await fs.rmdir(file);
		}
	} finally {
		await fs.rename(parked, file);
	}
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`live debt across session copies on ${adapter}`, () => {
		for (const scenario of CASES) {
			it(
				scenario.name,
				async () => {
					using dir = TempDir.createSync("@omp-fork4b-branch-debt-");
					await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
					const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
					const other = db ? await db.open({ claims: false }) : new FileSessionStorage();
					const sessionDir = db ? path.join(db.dir.path(), "sessions", "-project-") : dir.path();
					const timestamp = new Date().toISOString().replaceAll(":", "-").replace(".", "-");
					const left = path.join(sessionDir, `${timestamp}_${SESSION_ID}.jsonl`);
					const read = async (file: string) => {
						const text = db ? (await db.row(file))?.content : await fs.readFile(file, "utf8");
						if (!text) throw new Error(`UNKNOWN: could not read the journal at ${file}`);
						return text;
					};
					await storage.writeText(
						left,
						transcript(SESSION_ID, ROOT) +
							note("kept", "m1", OLD_NOTE) +
							note("inner", "kept", INNER_NOTE) +
							note("outer", "inner", OUTER_NOTE),
					);
					await storage.drain();
					const manager = await SessionManager.open(left, sessionDir, storage, {
						suppressBreadcrumb: true,
						throwIfMissing: true,
					});
					let parked = true;
					try {
						if (db) await manager.claimOpenedSession();
						else manager.claimForWriting();
						const notices: string[] = [];
						manager.onPersistenceNotice(notice => notices.push(notice.reason));
						const readChunks = storage.readChunks?.bind(storage);
						if (!readChunks) throw new Error("UNKNOWN: the fixture has no chunked read");
						let racingWrites = 0;
						let failedReads = 0;
						const appendRace = async () => {
							const writer = other.openWriter(left);
							await writer.append(
								line({
									type: "message",
									id: `race${racingWrites++}`,
									parentId: null,
									message: userTurn("The other writer still uses this journal"),
								}),
							);
							await writer.close();
							await other.drain();
						};
						storage.readChunks = async function* (file: string, ...args: unknown[]) {
							const leaving = file === left && manager.getSessionFile() !== left;
							for await (const chunk of Reflect.apply(readChunks, storage, [file, ...args])) {
								yield chunk;
								if (leaving && parked && chunk instanceof Uint8Array) {
									failedReads++;
									throw Object.assign(new Error("Source journal read interrupted"), { code: "EIO" });
								}
							}
							if (file === left && manager.getSessionFile() === left) await appendRace();
						};

						await appendRace();
						if (db) manager.appendMessage(userTurn("Write while the other writer is active"));
						else await manager.rewriteEntries();
						await manager.flush();
						const sibling = manager.getSessionFile();
						if (!sibling || sibling === left || failedReads === 0 || racingWrites < 2) {
							throw new Error("UNKNOWN: the contested write did not leave a debt with a failed source read");
						}
						expect(notices).toContain("contested");
						const siblingBody = await read(sibling);
						expect(record(siblingBody, "kept")).toMatchObject({ content: OLD_NOTE });
						expect(record(siblingBody, "outer")).toMatchObject({ content: OUTER_NOTE });

						const previous = await read(left);
						expect(record(previous, "kept")).toMatchObject({ content: OLD_NOTE });
						expect(record(previous, "inner")).toMatchObject({ content: INNER_NOTE });
						expect(record(previous, "outer")).toMatchObject({ content: OUTER_NOTE });
						expect(record(previous, LATE_ID)).toBeUndefined();
						const lateTurn = line({ type: "message", id: LATE_ID, parentId: null, message: userTurn(LATE_TEXT) });
						await other.writeText(left, previous.replace(OLD_NOTE, NEW_NOTE) + lateTurn);
						await other.drain();
						const amended = await read(left);
						expect(record(amended, "kept")).toMatchObject({ content: NEW_NOTE });
						expect(record(amended, LATE_ID)).toMatchObject({ message: { content: LATE_TEXT } });
						expect(manager.getEntry(LATE_ID)).toBeUndefined();

						if (scenario.excluded.length > 0) {
							const revokeAndBranch = async () => {
								await manager.patchEntries([{ entryId: "outer", entry: { content: REVOKED_OUTER } }]);
								await manager.flush();
								expect(manager.getEntry("outer")).toMatchObject({ content: REVOKED_OUTER });
								expect(await read(sibling)).toContain(REVOKED_OUTER);
								expect(manager.getEntry(LATE_ID)).toBeUndefined();

								if (scenario.firstCut !== undefined) {
									const copy = await copySession(manager, storage, scenario.firstCut);
									const body = await read(copy);
									expect(record(body, "inner")).toMatchObject({ content: INNER_NOTE });
									expect(record(body, "outer")).toBeUndefined();
									expect(record(body, LATE_ID)).toBeUndefined();
									expect(manager.getEntry("outer")).toBeUndefined();
									expect(manager.getEntry(LATE_ID)).toBeUndefined();
								}
							};
							if (db) await revokeAndBranch();
							else await whileFileIsUnreadable(left, revokeAndBranch);
						}
						parked = false;
						const copy = await copySession(manager, storage, scenario.lastCut);
						const ownTurn = manager.appendMessage(userTurn(COPY_TURN));
						await manager.rewriteEntries();
						await manager.flush();
						expect(manager.getSessionFile()).toBe(copy);
						const body = await read(copy);
						const request = JSON.stringify(manager.buildSessionContext().messages);
						expect(record(body, ownTurn)).toMatchObject({ message: { content: COPY_TURN } });
						expect(request).toContain(COPY_TURN);
						expect(record(body, LATE_ID)).toMatchObject({ message: { content: LATE_TEXT } });
						expect(manager.getEntry(LATE_ID)).toMatchObject({ message: { content: LATE_TEXT } });
						expect(record(body, "kept")).toMatchObject({ content: NEW_NOTE });
						expect(request).toContain(NEW_NOTE);
						expect(request).not.toContain(OLD_NOTE);
						for (const id of scenario.excluded) {
							expect(manager.getEntry(id)).toBeUndefined();
							expect(record(body, id)).toBeUndefined();
						}
						if (scenario.excluded.length > 0) expect(request).not.toContain(OUTER_NOTE);
						if (scenario.lastCut === "kept") expect(request).not.toContain(INNER_NOTE);
						else expect(request).toContain(INNER_NOTE);
					} finally {
						parked = false;
						await manager.close();
					}
				},
				60_000,
			);
		}
	});
}
