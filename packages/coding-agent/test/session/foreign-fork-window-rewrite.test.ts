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
 * the next sibling owes the first reconcile and pays it there, once, and a second one is paid after it, not instead,
 * before the session closes, also when the first is settled because its journal is gone. A change the session took in
 * from its first sibling is newer than the copy the journal it left first holds: the first reconcile keeps it.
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
import { type ForeignPatchedEntryBefore, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
const PUBLIC_NOTE = "SYNTHETIC_PUBLIC_NOTE_W3M8";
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

/**
 * When the other writer's change lands: before this session reads the journal again (a whole read takes it in), or
 * after this session moved to a sibling and before the reconcile read of the journal it left, whose first read may
 * fail.
 */
const WINDOWS = ["before any read", "in the fork window", "in the fork window, past a failed read"] as const;

/** What a case must undo after it when it fails before its own `finally`: its log spy. */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`another writer's change of a session's journal, on ${adapter} storage`, () => {
		for (const [name, change] of Object.entries(CHANGES)) {
			for (const window of WINDOWS) {
				const fork = window !== "before any read";
				// The reconcile's first read of the journal left fails part-way (an I/O error): the reconcile stays owed,
				// and its next read takes the change in.
				const failsFirstRead = window === "in the fork window, past a failed read";
				it(`${name} ${window}: the session holds, shows, sends and stores the other writer's version`, async () => {
					using dir = TempDir.createSync("@omp-fork-window-rewrite-");
					await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
					const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
					const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
					const file = db
						? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
						: dir.join("session.jsonl");
					await storage.writeText(file, journal());
					await storage.drain();
					const manager = await SessionManager.open(file, path.dirname(file), storage, {
						suppressBreadcrumb: true,
					});
					const { session, lastRequest } = liveSession(manager);
					// The session and the manager close before the database the fixture disposes at the end of the case.
					try {
						if (db) await manager.claimOpenedSession();
						else manager.claimForWriting();
						const errors: string[] = [];
						manager.onPersistenceError(error => errors.push(String(error)));
						const told: string[] = [];
						const toldBefore = new Map<string, ForeignPatchedEntryBefore>();
						manager.onForeignEntryPatches((entryIds, before) => {
							told.push(...entryIds);
							for (const [id, prior] of before) if (!toldBefore.has(id)) toldBefore.set(id, prior);
						});
						const live = () => JSON.stringify(session.agent.state.messages);
						const read = async (at: string) =>
							(db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8")) ?? "";
						const append = async (record: string) => {
							const writer = other.openWriter(file);
							await writer.append(record);
							await writer.close();
							await other.drain();
						};
						const edit = async () => {
							if (change.how === "append") return append(change.apply(""));
							await other.writeText(file, change.apply(await read(file)));
							await other.drain();
						};
						const initial = [
							live().includes(change.view ? REVOKED_NOTE : change.old),
							manager.getSessionName(),
							change.view?.(manager) ?? null,
						];
						expect(initial).toEqual([true, "Old", change.view ? change.old : null]);

						const warn = spyOn(logger, "warn");
						cleanups.push(() => warn.mockRestore());
						let editedAt: number | undefined;
						let readRevision = manager.readRevision;
						if (fork) {
							// Another writer's turns keep the recovery's reads failing until the session moves to a sibling;
							// the change lands after the move, before the reconcile read of the journal it left starts.
							await append(racingTurn(0));
							aroundReads(storage, file, {
								before: async read => {
									if (editedAt !== undefined || manager.getSessionFile() === file) return undefined;
									editedAt = read;
									readRevision = manager.readRevision;
									await edit();
									return failsFirstRead ? Object.assign(new Error(READ_ERROR), { code: "EIO" }) : undefined;
								},
								after: async read => {
									if (manager.getSessionFile() === file) await append(racingTurn(read));
								},
							});
							if (db) await session.prompt("first");
							else await manager.rewriteEntries();
						} else {
							await edit();
							expect(await manager.takeInForeignWrites()).toBe(true);
						}
						await manager.flush();
						const fieldCopies = warn.mock.calls.filter(([message]) => message === FIELD_COPY).length;
						warn.mockRestore();

						const sibling = manager.getSessionFile() ?? "";
						const stored = await read(sibling);
						const source = await read(file);
						const entry = JSON.stringify(manager.getEntry(change.entryId) ?? null);
						const shown = change.view
							? change.view(manager)
							: [live().includes(change.old), live().includes(change.fresh)];
						const prior = toldBefore.get(change.entryId);
						const readRevisionAdvanced = manager.readRevision > readRevision;
						// A fresh opener of the journal the session now writes.
						await other.refresh?.({ paths: [sibling] });
						const opener = await SessionManager.open(sibling, path.dirname(sibling), other, {
							suppressBreadcrumb: true,
						});
						const reopened = opener.getSessionName();
						// The usage totals the session keeps, against a fresh read's.
						const usageAsRead = manager.getUsageStatistics().output === opener.getUsageStatistics().output;
						await opener.close();
						await session.prompt("verify");
						await manager.flush();
						const sent = lastRequest();

						expect({
							moved: sibling !== file,
							editedInWindow: fork ? editedAt !== undefined : null,
							fieldCopies,
							errors,
							source: source.includes(change.fresh),
							stored: stored.includes(change.fresh),
							staleInSibling: fork && !change.title ? stored.includes(change.old) : null,
							entry: [entry.includes(change.old), entry.includes(change.fresh)],
							readRevisionAdvanced: change.how === "rewrite" ? readRevisionAdvanced : null,
							shown,
							reopened,
							usageAsRead,
							told: change.title ? null : told.includes(change.entryId),
							before:
								change.entryId === "a1"
									? prior?.type === "message" && JSON.stringify(prior.message).includes(change.old)
									: null,
							request: change.title ? null : [sent.includes(change.old), sent.includes(change.fresh)],
						}).toEqual({
							moved: fork,
							editedInWindow: fork ? true : null,
							fieldCopies: fork && change.how === "rewrite" ? 1 : 0,
							errors: failsFirstRead ? [expect.stringContaining(READ_ERROR)] : [],
							source: true,
							stored: true,
							staleInSibling: fork && !change.title ? false : null,
							entry: [false, true],
							readRevisionAdvanced: change.how === "rewrite" ? true : null,
							shown: change.view ? change.fresh : [false, change.sent],
							reopened: change.title ? "Renamed" : "Old",
							usageAsRead: true,
							told: change.title ? null : true,
							before: change.entryId === "a1" ? true : null,
							request: change.title ? null : [false, change.sent],
						});
					} finally {
						await session.dispose();
						await manager.close();
						await other.drain();
					}
				}, 60_000);
			}
		}
	});
}

/**
 * Where and how the other writer revokes the note in the owed-debt rows, and how the session leaves its first sibling.
 * `source`: in the journal the session first left, after the fork, so the first reconcile takes it in. `sibling`: in
 * the first sibling before the session leaves it, so the session takes it in from the journal it writes, and the
 * first reconcile, of a journal that still holds the note's older copy, must keep it. `sibling, late`: in the first
 * sibling after the session left it, so the second reconcile takes it in. `how` names the change in {@link CHANGES}.
 */
const REVOCATIONS = [
	{ leaves: "replaced", at: "source", how: "rewrites the note's body" },
	{ leaves: "contested", at: "source", how: "rewrites the note's body" },
	{ leaves: "contested", at: "source", how: "rewrites a held patch record to patch the note" },
	{ leaves: "contested", at: "sibling", how: "rewrites the note's body" },
	{ leaves: "contested", at: "sibling", how: "rewrites a held patch record to patch the note" },
	{ leaves: "contested", at: "sibling", how: "appends a patch of the note" },
	{ leaves: "contested", at: "sibling, late", how: "rewrites the note's body" },
] as const;

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`a reconcile still owed when the session moves off its sibling, on ${adapter} storage`, () => {
		for (const { leaves, at, how } of REVOCATIONS) {
			it(`goes with the session to the next sibling (${leaves}), which pays it once: ${how} (${at})`, async () => {
				using dir = TempDir.createSync("@omp-fork-debt-carried-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const file = db
					? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
					: dir.join("session.jsonl");
				await storage.writeText(file, journal());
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
					// Whether a notice of the note ever showed it with the revoked body again.
					let toldStale = false;
					manager.onForeignEntryPatches(entryIds => {
						told.push(...entryIds);
						const note = JSON.stringify(manager.getEntry("n1"));
						if (entryIds.has("n1") && note.includes(REVOKED_NOTE)) toldStale = true;
					});
					const read = async (at: string) =>
						(db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8")) ?? "";
					const append = async (record: string) => {
						const writer = other.openWriter(file);
						await writer.append(record);
						await writer.close();
						await other.drain();
					};
					const change = CHANGES[how];
					const revoke = async (journalAt: string) => {
						const stored = await read(journalAt);
						const revoked = change.how === "append" ? stored + change.apply(stored) : change.apply(stored);
						await other.writeText(journalAt, revoked);
						await other.drain();
					};
					const warn = spyOn(logger, "warn");
					cleanups.push(() => warn.mockRestore());

					// Racing turns move the session to a first sibling. Every read of the journal left fails part-way while
					// the session writes that sibling: the reconcile and its retry both fail, so the reconcile stays owed.
					// A `source` case revokes the note there after the move.
					let firstSibling: string | undefined;
					let sourceReads = 0;
					await append(racingTurn(0));
					aroundReads(storage, file, {
						before: async () => {
							const now = manager.getSessionFile();
							if (now === file) return undefined;
							sourceReads++;
							if (firstSibling === undefined) {
								firstSibling = now;
								if (at === "source") await revoke(file);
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
					// which opens a second reconcile, of the first sibling, while the first is still owed. A `sibling`
					// case revokes the note there before that write, a `sibling, late` case once the session left it.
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
						if (at === "sibling") await revoke(firstAt);
						await raceAt(100);
						let lateRevoked = false;
						aroundReads(storage, firstAt, {
							before: async () => {
								const late = at === "sibling, late" && !lateRevoked && manager.getSessionFile() !== firstAt;
								if (!late) return undefined;
								lateRevoked = true;
								await revoke(firstAt);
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
						revoked: {
							source: (await read(file)).includes(PUBLIC_NOTE),
							sibling: (await read(firstAt)).includes(PUBLIC_NOTE),
						},
						paidOnce: {
							fieldCopies,
							told: told.filter(id => id === "n1").length,
							readsAfter: sourceReads - paid.reads,
						},
						toldStale,
						stored: [stored.includes(REVOKED_NOTE), stored.includes(PUBLIC_NOTE)],
						request: [sent.includes(REVOKED_NOTE), sent.includes(PUBLIC_NOTE)],
						secondPaid,
					}).toEqual({
						firstMove: true,
						failedReads: true,
						errors: true,
						secondMove: true,
						notices: ["contested", leaves],
						revoked: { source: at === "source", sibling: at !== "source" },
						// A revocation the session takes in from the journal it writes is rebuilt, not copied field by field,
						// and the first reconcile copies nothing. Through a patch record, the first sibling still holds the
						// note's line from before the patch, which the second reconcile copies once more (the patch, which
						// the session holds, applies over it again): one copy and one more notice, the body unchanged.
						paidOnce: {
							fieldCopies: at !== "sibling" ? 1 : how === "rewrites the note's body" ? 0 : 1,
							told: at === "sibling" && how !== "rewrites the note's body" ? 2 : 1,
							readsAfter: 0,
						},
						toldStale: false,
						stored: [false, true],
						request: [false, true],
						secondPaid: leaves === "contested" ? true : null,
					});
				} finally {
					await session.dispose();
					await manager.close();
					await other.drain();
				}
			}, 60_000);
		}

		// The session writes nothing after its second move and closes: the debt queued behind the first is paid before
		// that, also when the first is settled without a read because its journal is gone (`replaced`: it holds another
		// session; `deleted`). The first paid by its read is the control.
		for (const first of ["paid", "replaced", "deleted"] as const) {
			it(`pays the debt queued behind the first before it closes, the first ${first}`, async () => {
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
					// first sibling: the first debt stays owed. The failed read rejects the write that met it.
					let firstSibling: string | undefined;
					await append(file, racingTurn(0));
					aroundReads(storage, file, {
						before: async () => {
							const now = manager.getSessionFile();
							if (now === file) return undefined;
							firstSibling ??= now;
							return now === firstSibling ? Object.assign(new Error(READ_ERROR), { code: "EIO" }) : undefined;
						},
						after: async n => {
							if (manager.getSessionFile() === file) await append(file, racingTurn(n));
						},
					});
					await manager.rewriteEntries().catch(() => undefined);
					await manager.flush().catch(() => undefined);
					const firstAt = manager.getSessionFile() ?? "";
					if (first === "replaced") {
						await other.writeText(file, journal().replaceAll(ID, OTHER_ID));
						await other.drain();
					} else if (first === "deleted") {
						await other.unlink(file);
						await other.drain();
					}
					// Second move: the other writer appends to the first sibling after each read of it, so the session
					// leaves it as contested, and the second debt queues behind the first.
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
					await manager.rewriteEntries().catch(() => undefined);
					await manager.flush().catch(() => undefined);
					const finalAt = manager.getSessionFile() ?? "";
					await manager.close();
					closed = true;
					expect({
						moves: [firstAt !== file, finalAt !== firstAt && finalAt !== file],
						notices,
						firstGone: first === "paid" ? null : !(await read(file)).includes(ID),
						lastRaceStored: (await read(finalAt)).includes(`"race${lastRace}"`),
					}).toEqual({
						moves: [true, true],
						notices: ["contested", "contested"],
						firstGone: first === "paid" ? null : true,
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
