/**
 * A session whose journal another writer keeps changing leaves it for a sibling (`contested`) and owes the journal it
 * left one reconcile read. That read takes in what the other writer committed after this session's last read of the
 * journal: its new records, and its in-place rewrites of entries both hold, whose fields (and type) go onto this
 * session's own entries (`#takeRewrittenEntries`). An entry taken in that way must reach everything a rebuilt one
 * reaches: the live messages the next model request is built from, the session's title when the entry is a
 * `title_change` record, the index's label and usage totals, the revision a cache of the entries keys on
 * (`readRevision`), and a subscriber of `onForeignEntryPatches`, which gets the entry's id and, for an assistant
 * reply, its copy from before. Otherwise the session stores the other writer's version and keeps sending its own: a
 * note the other writer revoked, or retired into another type under its id, goes to the model again.
 *
 * The same changes made before any read of the journal, which a whole read takes in by rebuilding the entries, are the
 * control, and so are records the other writer appends (a patch, a new title) in the same window. A reconcile whose
 * first read fails part-way takes the change in on its next read, the same way. A title taken in any of these ways
 * is stored: a fresh opener of the journal the session now writes reads it after `flush()`, also when that journal
 * has no title slot and the take-in's read left no append frontier. Each case runs on file storage, and on SQL
 * storage that claims sessions (SQLite always, PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database).
 *
 * A reconcile that stays owed (its read and its one retry both fail) belongs to the entries that owe it, not to the
 * session id they had: when the session then moves off its sibling (the sibling now holds another session:
 * `replaced`; or another writer races the sibling too: `contested`, which owes the sibling a reconcile of its own),
 * the next sibling owes the first reconcile and pays it there, once, and a second one is paid after it, not instead.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000001a1";
/** The session another writer puts at this session's sibling, which then no longer holds this session. */
const OTHER_ID = "01a1f100-0000-7000-8000-0000000002b2";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
/** What `#takeRewrittenEntries` logs when it takes in at least one entry: the reconcile's field copy ran. */
const FIELD_COPY = "Took in the session journal's own copy of entries another writer rewrote";
/** A note's body the other writer revokes, and what it puts in its place (or marks the retired note with). */
const REVOKED_NOTE = "SYNTHETIC_REVOKED_NOTE_K7Q2";
const PUBLIC_NOTE = "public notes remain for the continuation and the following conversation";
/** What a read of the journal fails with where a case injects an I/O error. */
const READ_ERROR = "EIO: i/o error, read";
/** The label the user put on the assistant reply, and the one the other writer rewrites it to. */
const OLD_LABEL = "SYNTHETIC_OLD_LABEL_R2D4";
const NEW_LABEL = "SYNTHETIC_NEW_LABEL_V6N1_LONGER";
/** A tool call's argument the other writer rewrites in the assistant reply, and the value it writes. */
const REVOKED_ARGUMENT = "SYNTHETIC_REVOKED_ARGUMENT_H5T1";
const PUBLIC_ARGUMENT = "SYNTHETIC_PUBLIC_ARGUMENT_Z9C4";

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

/** The same note retired under its id: a `custom` record, which no request carries. */
const RETIRED_NOTE_LINE = line({
	type: "custom",
	id: "n1",
	parentId: "r1",
	customType: "retired_note",
	data: { marker: PUBLIC_NOTE },
});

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

/** How the other writer changes the journal, and what this session must then hold, show and send. */
interface Change {
	/** `rewrite`: the stored text is replaced in place; `append`: a record is added after it. */
	how: "rewrite" | "append";
	/** The entry the change sets a value on. */
	entryId: string;
	/** The value before and after: a body, an argument or a marker, or the title. */
	old: string;
	fresh: string;
	title: boolean;
	/** What the session shows of the value where no live message carries it: the title, a label. */
	view?: (manager: SessionManager) => string | undefined;
	/** Whether the next request carries `fresh` (a retired note sends nothing). */
	sent: boolean;
	/** The new text (`rewrite`, given the stored text) or the appended record (`append`). */
	apply: (stored: string) => string;
}

/** The assistant reply's usage as the other writer corrects it: more output than this session recorded. */
const CORRECTED_USAGE = `"usage":${JSON.stringify({ ...usage, output: 5, totalTokens: 6 })}`;

const CHANGES: Record<string, Change> = {
	"rewrites the note's body": {
		how: "rewrite",
		entryId: "n1",
		old: REVOKED_NOTE,
		fresh: PUBLIC_NOTE,
		title: false,
		sent: true,
		apply: stored => stored.replace(REVOKED_NOTE, PUBLIC_NOTE),
	},
	"retires the note under its id": {
		how: "rewrite",
		entryId: "n1",
		old: REVOKED_NOTE,
		fresh: PUBLIC_NOTE,
		title: false,
		sent: false,
		apply: stored => stored.replace(NOTE_LINE, RETIRED_NOTE_LINE),
	},
	"rewrites the assistant reply": {
		how: "rewrite",
		entryId: "a1",
		old: REVOKED_ARGUMENT,
		fresh: PUBLIC_ARGUMENT,
		title: false,
		sent: true,
		// The other writer also corrects the reply's recorded usage: the session's usage totals, which its index keeps,
		// must follow, as a fresh read of the journal gives them.
		apply: stored =>
			stored.replace(REVOKED_ARGUMENT, PUBLIC_ARGUMENT).replace(`"usage":${JSON.stringify(usage)}`, CORRECTED_USAGE),
	},
	"rewrites the title record": {
		how: "rewrite",
		entryId: "t1",
		old: "Old",
		fresh: "Renamed",
		title: true,
		view: manager => manager.getSessionName(),
		sent: false,
		apply: stored => stored.replace(titleLine("Old"), titleLine("Renamed")),
	},
	"rewrites the label record": {
		how: "rewrite",
		entryId: "l1",
		old: OLD_LABEL,
		fresh: NEW_LABEL,
		title: false,
		view: manager => manager.getLabel("a1"),
		sent: false,
		apply: stored => stored.replace(labelLine(OLD_LABEL), labelLine(NEW_LABEL)),
	},
	"rewrites a held patch record to patch the note": {
		how: "rewrite",
		entryId: "n1",
		old: REVOKED_NOTE,
		fresh: PUBLIC_NOTE,
		title: false,
		sent: true,
		apply: stored =>
			stored.replace(heldPatchLine(), heldPatchLine([{ entryId: "n1", entry: { content: PUBLIC_NOTE } }])),
	},
	"rewrites a held patch record to patch the assistant reply": {
		how: "rewrite",
		entryId: "a1",
		old: REVOKED_ARGUMENT,
		fresh: PUBLIC_ARGUMENT,
		title: false,
		sent: true,
		apply: stored =>
			stored.replace(
				heldPatchLine(),
				heldPatchLine([
					{
						entryId: "a1",
						message: {
							content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { note: PUBLIC_ARGUMENT } }],
						},
					},
				]),
			),
	},
	"appends a patch of the note": {
		how: "append",
		entryId: "n1",
		old: REVOKED_NOTE,
		fresh: PUBLIC_NOTE,
		title: false,
		sent: true,
		apply: () =>
			line({
				type: "custom",
				customType: "entry_patch",
				id: "p1",
				parentId: "t1",
				data: { patches: [{ entryId: "n1", entry: { content: PUBLIC_NOTE } }] },
			}),
	},
	"appends a new title record": {
		how: "append",
		entryId: "t2",
		old: "Old",
		fresh: "Renamed",
		title: true,
		view: manager => manager.getSessionName(),
		sent: false,
		apply: () => titleLine("Renamed", "t2"),
	},
};

/**
 * An agent session on `manager`, resumed with the messages the session holds, whose model answers each request with
 * a short reply; `lastRequest()` is the newest request's messages as the model's stream got them.
 */
function liveSession(manager: SessionManager): { session: AgentSession; lastRequest: () => string } {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic model");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["ok"], stopReason: "stop" }) });
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
			streamFn: mock.stream,
			convertToLlm,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
			"todo.enabled": false,
		}),
		modelRegistry: new ModelRegistry(authStorage),
	});
	return { session, lastRequest: () => JSON.stringify(mock.calls.at(-1)?.context.messages ?? []) };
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

/** What a case must undo after it when it fails before its own `finally`: its log spy. */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`a reconcile still owed when the session moves off its sibling, on ${adapter} storage`, () => {
		for (const olderPatch of [false, true]) {
			const change = "second inline" as string;
			const leaves = String("contested");
			const first = change.startsWith("first");
			const trace: string[] = [];
			const update = (body: string) =>
				change === "second appended patch"
					? body + CHANGES["appends a patch of the note"].apply(body)
					: change.includes("patch")
						? body.replace(heldPatchLine(), heldPatchLine([{ entryId: "n1", entry: { content: PUBLIC_NOTE } }]))
						: body.replace(REVOKED_NOTE, PUBLIC_NOTE);
			it(`goes with the session to the next sibling (${olderPatch ? "older patch moves the text later in the same string" : "ordinary turns only"}), which pays it once`, async () => {
				using dir = TempDir.createSync("@omp-fork-debt-carried-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const file = db
					? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
					: dir.join("session.jsonl");
				await storage.writeText(file, journal().replace(REVOKED_NOTE, `${REVOKED_NOTE} ${PUBLIC_NOTE}`));
				await storage.drain();
				const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
				const { session, lastRequest } = liveSession(manager);
				try {
					if (db) await manager.claimOpenedSession();
					else manager.claimForWriting();
					const errors: string[] = [];
					manager.onPersistenceError(error => errors.push(String(error)));
					const notices: string[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice.reason));
					const told: string[] = [];
					manager.onForeignEntryPatches(entryIds => {
						told.push(...entryIds);
						if (entryIds.has("n1"))
							trace.push(
								"notify:" + (JSON.stringify(manager.getEntry("n1")).includes(PUBLIC_NOTE) ? "fresh" : "old"),
							);
					});
					const read = async (at: string) =>
						(db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8")) ?? "";
					const append = async (record: string) => {
						const writer = other.openWriter(file);
						await writer.append(record);
						await writer.close();
						await other.drain();
					};
					const warn = spyOn(logger, "warn");
					cleanups.push(() => warn.mockRestore());

					// Racing turns move the session to a first sibling. The other writer revokes the note after the move,
					// and every read of the journal left fails part-way while the session writes that sibling: the
					// reconcile and its retry both fail, so the reconcile stays owed.
					let firstSibling: string | undefined;
					let olderPatchWasCommitted = false;
					const observations: string[] = [];
					manager.onForeignEntryPatches(ids => {
						if (!ids.has("n1")) return;
						const body = JSON.stringify(manager.getEntry("n1"));
						observations.push(
							body.includes(REVOKED_NOTE) ? "old" : body.includes(PUBLIC_NOTE) ? "fresh" : "other",
						);
					});
					let sourceReads = 0;
					await append(racingTurn(0));
					aroundReads(storage, file, {
						before: async () => {
							const now = manager.getSessionFile();
							if (now === file) return undefined;
							sourceReads++;
							trace.push(
								"source" +
									String(sourceReads) +
									":" +
									(JSON.stringify(manager.getEntry("n1")).includes(PUBLIC_NOTE) ? "fresh" : "old"),
							);
							if (firstSibling === undefined) {
								firstSibling = now;
								if (olderPatch) {
									await append(
										line({
											type: "custom",
											customType: "entry_patch",
											id: "older_patch",
											parentId: "t1",
											data: {
												patches: [{ entryId: "n1", entry: { content: `${PUBLIC_NOTE} ${REVOKED_NOTE}` } }],
											},
										}),
									);
									olderPatchWasCommitted = (await read(file)).includes(`${PUBLIC_NOTE} ${REVOKED_NOTE}`);
								}
								await other.drain();
							}
							return now === firstSibling ? Object.assign(new Error(READ_ERROR), { code: "EIO" }) : undefined;
						},
						after: async n => {
							if (manager.getSessionFile() === file) await append(racingTurn(n));
						},
					});
					if (db) await session.prompt("first");
					else await manager.rewriteEntries();
					await manager.flush();
					const owed = { sibling: manager.getSessionFile(), failedReads: sourceReads };

					// The session's next write moves it off the first sibling: another writer put another session there
					// (`replaced`), or it keeps appending turns there before each of the session's writes (`contested`),
					// which opens a second reconcile, of the first sibling, while the first is still owed.
					const firstAt = owed.sibling ?? "";
					let lastRace = 0;
					if (leaves === "replaced") {
						await other.writeText(firstAt, journal().replaceAll(ID, OTHER_ID));
						await other.drain();
					} else {
						const raceAt = async (index: number) => {
							const writer = other.openWriter(firstAt);
							await writer.append(racingTurn(index));
							await writer.close();
							await other.drain();
							lastRace = index;
						};
						if (!first && change !== "second late") {
							const prior = await read(firstAt);
							expect(prior.includes(REVOKED_NOTE)).toBe(true);
							await other.writeText(firstAt, prior.replace(`${REVOKED_NOTE} `, ""));
							await other.drain();
							expect((await read(firstAt)).includes(PUBLIC_NOTE)).toBe(true);
							if (olderPatch) expect(olderPatchWasCommitted).toBe(true);
						}
						await raceAt(100);
						aroundReads(storage, firstAt, {
							before: async () => {
								if (change === "second late" && manager.getSessionFile() !== firstAt) {
									const pre = await read(firstAt);
									await other.writeText(firstAt, update(pre));
									await other.drain();
								}
								return undefined;
							},
							after: async n => {
								if (manager.getSessionFile() === firstAt) await raceAt(100 + n);
							},
						});
					}
					// A whole rewrite is what reads the journal back on file storage, as for the first move.
					if (db || leaves === "replaced") await session.prompt("next");
					else await manager.rewriteEntries();
					await manager.flush();
					const paid = { sibling: manager.getSessionFile() ?? "", reads: sourceReads };
					const fieldCopies = warn.mock.calls.filter(([message]) => message === FIELD_COPY).length;
					warn.mockRestore();
					await session.prompt("verify");
					await manager.flush();
					const stored = await read(paid.sibling);
					const sent = lastRequest();

					// The second reconcile takes in the turn the other writer appended to the first sibling after the
					// session's last read of it.
					const secondPaid = leaves === "contested" ? stored.includes(`"race${lastRace}"`) : null;

					expect({
						firstMove: owed.sibling !== file && owed.sibling === firstSibling,
						failedReads: owed.failedReads >= 2,
						errors: errors.length > 0 && errors.every(error => error.includes(READ_ERROR)),
						secondMove: paid.sibling !== file && paid.sibling !== owed.sibling,
						notices,
						paidOnce: {
							fieldCopies,
							told: told.filter(id => id === "n1").length,
							readsAfter: sourceReads - paid.reads,
						},
						stored: [stored.includes(REVOKED_NOTE), stored.includes(PUBLIC_NOTE)],
						request: [sent.includes(REVOKED_NOTE), sent.includes(PUBLIC_NOTE)],
						withheld: /withheld/i.test(sent),
						secondPaid,
					}).toEqual({
						firstMove: true,
						failedReads: true,
						errors: true,
						secondMove: true,
						notices: ["contested", leaves],
						paidOnce: { fieldCopies: expect.any(Number), told: expect.any(Number), readsAfter: 0 },
						stored: [false, true],
						request: [false, !olderPatch],
						withheld: olderPatch,
						secondPaid: leaves === "contested" ? true : null,
					});
				} finally {
					await session.dispose();
					await manager.close();
					await other.drain();
				}
			}, 60_000);
		}
	});
}
