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

const CHANGES: Record<string, Change> = {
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
		for (const change of [
			"first inline",
			"first patch",
			"second inline",
			"second held patch",
			"second appended patch",
			"second late",
		] as const) {
			const first = change === "first inline" || change === "first patch";
			const siblingPatch = change === "second held patch" || change === "second appended patch";
			const update = (body: string) => {
				if (change === "second appended patch") return body + CHANGES["appends a patch of the note"].apply(body);
				if (change === "first patch" || change === "second held patch") {
					return body.replace(
						heldPatchLine(),
						heldPatchLine([{ entryId: "n1", entry: { content: PUBLIC_NOTE } }]),
					);
				}
				return body.replace(REVOKED_NOTE, PUBLIC_NOTE);
			};
			it(`goes with the session to the next sibling (${change}), which pays it once`, async () => {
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
					const toldBodies: unknown[] = [];
					manager.onForeignEntryPatches(entryIds => {
						if (!entryIds.has("n1")) return;
						const note = manager.getEntry("n1");
						toldBodies.push(note?.type === "custom_message" ? note.content : undefined);
					});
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
					const revoke = async (at: string) => {
						const before = await read(at);
						expect(before).toContain(REVOKED_NOTE);
						await other.writeText(at, update(before));
						await other.drain();
						expect(await read(at)).toContain(PUBLIC_NOTE);
					};
					const warn = spyOn(logger, "warn");
					cleanups.push(() => warn.mockRestore());

					// Racing turns move the session to a first sibling. The other writer revokes the note after the move,
					// and every read of the journal left fails part-way while the session writes that sibling: the
					// reconcile and its retry both fail, so the reconcile stays owed.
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
								if (first) await revoke(file);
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

					// A second contested move queues the debt for the first sibling behind the debt for the source.
					const firstAt = owed.sibling;
					if (!firstAt || firstAt === file) throw new Error("UNKNOWN: the first sibling was never published");
					let lastRace = 0;
					const raceAt = async (index: number) => {
						const writer = other.openWriter(firstAt);
						await writer.append(racingTurn(index));
						await writer.close();
						await other.drain();
						lastRace = index;
					};
					if (!first && change !== "second late") await revoke(firstAt);
					await raceAt(100);
					let lateRevoked = false;
					aroundReads(storage, firstAt, {
						before: async () => {
							if (change === "second late" && !lateRevoked && manager.getSessionFile() !== firstAt) {
								await revoke(firstAt);
								lateRevoked = true;
							}
							return undefined;
						},
						after: async n => {
							if (manager.getSessionFile() === firstAt) await raceAt(100 + n);
						},
					});
					if (db) await session.prompt("next");
					else await manager.rewriteEntries();
					await manager.flush();
					const paid = { sibling: manager.getSessionFile() ?? "", reads: sourceReads };
					const fieldCopies = warn.mock.calls.filter(([message]) => message === FIELD_COPY).length;
					warn.mockRestore();
					await session.prompt("verify");
					await manager.flush();
					const stored = await read(paid.sibling);
					const sent = lastRequest();
					expect(sent).toContain("verify");
					if (siblingPatch) expect(toldBodies).toEqual([PUBLIC_NOTE]);
					expect(await read(first ? file : firstAt)).toContain(PUBLIC_NOTE);
					expect(lastRace).toBeGreaterThan(100);
					const secondPaid = stored.includes(`"race${lastRace}"`);

					expect({
						firstMove: owed.sibling !== file && owed.sibling === firstSibling,
						failedReads: owed.failedReads >= 2,
						errors: errors.length > 0 && errors.every(error => error.includes(READ_ERROR)),
						secondMove: paid.sibling !== file && paid.sibling !== owed.sibling,
						notices,
						paidOnce: {
							fieldCopies,
							told: toldBodies.length,
							readsAfter: sourceReads - paid.reads,
						},
						stored: [stored.includes(REVOKED_NOTE), stored.includes(PUBLIC_NOTE)],
						request: [sent.includes(REVOKED_NOTE), sent.includes(PUBLIC_NOTE)],
						secondPaid,
					}).toEqual({
						firstMove: true,
						failedReads: true,
						errors: true,
						secondMove: true,
						notices: ["contested", "contested"],
						paidOnce: {
							fieldCopies: siblingPatch ? 0 : expect.any(Number),
							told: siblingPatch ? 1 : expect.any(Number),
							readsAfter: 0,
						},
						stored: [false, true],
						request: [false, true],
						secondPaid: true,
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
