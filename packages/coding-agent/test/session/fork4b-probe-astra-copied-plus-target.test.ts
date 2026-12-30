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
	"rewrites a held patch record to patch the note": {
		how: "rewrite",
		entryId: "n1",
		old: REVOKED_NOTE,
		fresh: PUBLIC_NOTE,
		title: false,
		sent: true,
		apply: stored =>
			stored
				.replace(REVOKED_NOTE, "INTERMEDIATE_NOTE_OTHER")
				.replace(heldPatchLine(), heldPatchLine([{ entryId: "n1", entry: { content: PUBLIC_NOTE } }])),
	},
	"rewrites a held patch record to patch the assistant reply": {
		how: "rewrite",
		entryId: "a1",
		old: REVOKED_ARGUMENT,
		fresh: PUBLIC_ARGUMENT,
		title: false,
		sent: true,
		apply: stored =>
			stored.replace(REVOKED_ARGUMENT, "INTERMEDIATE_ARGUMENT_OTHER").replace(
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
						const read = async (at: string) => {
							const body = db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8");
							if (!body) throw new Error(`UNKNOWN: missing journal ${at}`);
							return body;
						};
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
						expect(sent).toContain("verify");
						if (name.includes("held patch record")) {
							const intermediate =
								change.entryId === "n1" ? "INTERMEDIATE_NOTE_OTHER" : "INTERMEDIATE_ARGUMENT_OTHER";
							expect(source).toContain(intermediate);
							expect(sent).not.toContain(intermediate);
							if (fork) expect(stored).not.toContain(intermediate);
							expect(told.filter(id => id === change.entryId)).toHaveLength(1);
						}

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
