/**
 * A session leaves its journal F for a sibling S1 (`contested`), and its reconcile read of F takes in the other
 * writer's in-place revocation of a note (REVOKED to PUBLIC, `#takeRewrittenEntries`). S1 still holds REVOKED, and
 * another writer keeps racing S1, so the session leaves S1 for S2 (`contested`) before S1 holds PUBLIC. The fork base
 * of the debt S1 opens is REVOKED: the session's PUBLIC is a change it took in, not S1's value. Then another writer
 * changes the same note in S1 to a third body (EDITED) before the session's reconcile read of S1. Both sides changed
 * the note from that base, so the reconcile may not take EDITED silently over the revocation the session accepted:
 * the note is withheld or keeps PUBLIC, and no request carries EDITED or REVOKED. Each case runs on file storage, and
 * on SQL storage that claims sessions (SQLite always, PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000004d1";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const REVOKED = "SYNTHETIC_R4_TAKE_IN_REVOKED_NOTE";
const PUBLIC = "SYNTHETIC_R4_TAKE_IN_PUBLIC_NOTE";
const EDITED = "SYNTHETIC_R4_TAKE_IN_EDITED_IN_SIBLING";
const CONTROL = "SYNTHETIC_R4_TAKE_IN_CONTROL_TURN";

function line(record: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...record })}\n`;
}

function journal(): string {
	return (
		line({ type: "session", version: 3, id: ID, cwd: "/project" }) +
		line({
			type: "message",
			id: "u1",
			parentId: null,
			message: { role: "user", content: CONTROL, timestamp: 1 },
		}) +
		line({
			type: "custom_message",
			id: "n1",
			parentId: "u1",
			customType: "probe_note",
			content: REVOKED,
			display: true,
			attribution: "agent",
		})
	);
}

/** A root turn another writer appends: each keeps this session's recovery of the journal failing. */
function racingTurn(index: number): string {
	return line({
		type: "message",
		id: `race${index}`,
		parentId: null,
		message: { role: "user", content: `racing turn ${index}`, timestamp: 1 },
	});
}

/**
 * Run `before()` as each read of `file` through `storage.readChunks` starts, and `after()` once it has read every
 * chunk, before it returns: what each does to the journal, the read it runs in sees.
 */
function aroundReads(
	storage: SessionStorage,
	file: string,
	hooks: { before: () => Promise<void>; after: (read: number) => Promise<void> },
): void {
	const readChunks = storage.readChunks?.bind(storage);
	if (!readChunks) throw new Error("UNKNOWN: the storage has no chunked read");
	let reads = 0;
	storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
		if (filePath !== file) {
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
			return;
		}
		const read = ++reads;
		await hooks.before();
		yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		await hooks.after(read);
	};
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`a note taken in before the session leaves its first sibling, on ${adapter}`, () => {
		it("does not take the first sibling's later edit over the revocation the session accepted", async () => {
			using dir = TempDir.createSync("@omp-fork4b-r4-take-in-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const file = db
				? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
				: dir.join("session.jsonl");
			const readAt = async (at: string) => (db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8")) ?? "";
			const writeAt = async (at: string, content: string) => {
				await other.writeText(at, content);
				await other.drain();
				expect(await readAt(at)).toBe(content);
			};
			const append = async (at: string, index: number) => {
				const writer = other.openWriter(at);
				await writer.append(racingTurn(index));
				await writer.close();
				await other.drain();
			};
			await storage.writeText(file, journal());
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
			});
			try {
				if (db) await manager.claimOpenedSession();
				else manager.claimForWriting();
				const moves: string[] = [];
				manager.onPersistenceNotice(notice => moves.push(notice.reason));
				let firstSibling: string | undefined;
				let siblingHeldRevoked = false;
				let editedBeforeReconcile = false;
				await append(file, 0);
				aroundReads(storage, file, {
					before: async () => {
						const current = manager.getSessionFile();
						if (!current || current === file || firstSibling !== undefined) return;
						const sibling = current;
						firstSibling = sibling;
						const held = await readAt(sibling);
						siblingHeldRevoked = held.includes(REVOKED) && !held.includes(PUBLIC);
						// The other writer revokes the note in F during the session's reconcile read of F.
						await writeAt(file, (await readAt(file)).replace(REVOKED, PUBLIC));
						// And races S1 before the session can republish there.
						await append(sibling, 100);
						aroundReads(storage, sibling, {
							before: async () => {
								// The reconcile read of S1, from the next sibling: S1's note changed since the session's last read.
								if (manager.getSessionFile() === sibling || editedBeforeReconcile) return;
								const stored = await readAt(sibling);
								if (!stored.includes(REVOKED)) return;
								await writeAt(sibling, stored.replace(REVOKED, EDITED));
								editedBeforeReconcile = true;
							},
							after: async read => {
								if (manager.getSessionFile() === sibling) await append(sibling, 100 + read);
							},
						});
					},
					after: async read => {
						if (manager.getSessionFile() === file) await append(file, read);
					},
				});
				await manager.rewriteEntries();
				await manager.flush();
				const finalAt = manager.getSessionFile();
				if (!finalAt) throw new Error("UNKNOWN: the session has no journal");
				if (!siblingHeldRevoked) throw new Error("UNKNOWN: the first sibling did not hold the revoked note");
				if (!editedBeforeReconcile)
					throw new Error("UNKNOWN: no reconcile read of the first sibling followed its edit");
				expect(moves).toEqual(["contested", "contested"]);
				expect(finalAt).not.toBe(firstSibling);

				const note = JSON.stringify(manager.getEntry("n1"));
				const request = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
				if (!request.includes(CONTROL)) throw new Error("UNKNOWN: the request did not carry the control turn");
				const withheld = manager.listWithheldEntries().map(entry => entry.entryId);
				expect({
					note: [note.includes(REVOKED), note.includes(EDITED)],
					request: [request.includes(REVOKED), request.includes(EDITED)],
					keptOrWithheld: withheld.includes("n1") || note.includes(PUBLIC),
				}).toEqual({ note: [false, false], request: [false, false], keptOrWithheld: true });
			} finally {
				await manager.close();
				await other.drain();
			}
		}, 60_000);
	});
}
