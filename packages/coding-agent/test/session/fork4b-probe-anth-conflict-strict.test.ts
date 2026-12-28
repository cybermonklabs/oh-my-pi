import { describe, expect, it } from "bun:test";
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
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000001a1";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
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

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(
		`PROBE C a note revoked in the journal left and edited otherwise in the sibling, on ${adapter} storage`,
		() => {
			for (const siblingEdit of [true]) {
				it(`PROBE C the revocation reaches the final journal and the request (sibling edit: ${siblingEdit})`, async () => {
					using dir = TempDir.createSync("@omp-fork-debt-conflict-");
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
					try {
						if (db) await manager.claimOpenedSession();
						else manager.claimForWriting();
						const notices: string[] = [];
						manager.onPersistenceNotice(notice => notices.push(notice.reason));
						const read = async (at: string) => {
							const body = db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8");
							if (!body) throw new Error(`UNKNOWN: missing journal ${at}`);
							return body;
						};
						const append = async (at: string, record: string) => {
							const writer = other.openWriter(at);
							await writer.append(record);
							await writer.close();
							await other.drain();
						};
						// First move; the other writer revokes the note in the journal left after the move, and every reconcile
						// read of it fails while the session writes the first sibling.
						let firstSibling: string | undefined;
						let failedReads = 0;
						expect(manager.getEntry("n1")).toMatchObject({ content: REVOKED_NOTE, attribution: "agent" });
						await append(file, racingTurn(0));
						aroundReads(storage, file, {
							before: async () => {
								const now = manager.getSessionFile();
								if (now === file) return undefined;
								if (firstSibling === undefined) {
									firstSibling = now;
									const prior = await read(file);
									expect(prior).toContain(REVOKED_NOTE);
									await other.writeText(file, prior.replace(REVOKED_NOTE, PUBLIC_NOTE));
									await other.drain();
								}
								if (now !== firstSibling) return undefined;
								failedReads++;
								return Object.assign(new Error(READ_ERROR), { code: "EIO" });
							},
							after: async n => {
								if (manager.getSessionFile() === file) await append(file, racingTurn(n));
							},
						});
						if (db) await session.prompt("first");
						else await manager.rewriteEntries();
						await manager.flush();
						const firstAt = manager.getSessionFile() ?? "";
						if (!firstSibling) throw new Error("UNKNOWN: the first sibling was never observed");
						expect(firstAt).toBe(firstSibling);
						expect(failedReads).toBeGreaterThanOrEqual(2);
						expect(await read(file)).toContain(PUBLIC_NOTE);
						// A third writer edits the same note in the first sibling in place, without revoking it: it marks the
						// note as the user's. The session takes that in from the journal it writes.
						if (siblingEdit) {
							const prior = await read(firstAt);
							expect(prior).toContain('"attribution":"agent"');
							await other.writeText(firstAt, prior.replace('"attribution":"agent"', '"attribution":"user"'));
							await other.drain();
						}
						// Second move: contested.
						const raceAt = async (index: number) => append(firstAt, racingTurn(index));
						await raceAt(100);
						aroundReads(storage, firstAt, {
							before: async () => undefined,
							after: async n => {
								if (manager.getSessionFile() === firstAt) await raceAt(100 + n);
							},
						});
						if (db) await session.prompt("next");
						else await manager.rewriteEntries();
						await manager.flush();
						const finalAt = manager.getSessionFile() ?? "";
						await session.prompt("verify");
						await manager.flush();
						const stored = await read(finalAt);
						const sent = lastRequest();
						expect(sent).toContain("verify");
						const note = JSON.stringify(manager.getEntry("n1") ?? null);
						expect(stored).toContain('"attribution":"user"');
						expect({
							moves: [firstAt !== file, finalAt !== firstAt && finalAt !== file],
							notices,
							siblingEditHeld: siblingEdit ? note.includes('"attribution":"user"') : null,
							held: [note.includes(REVOKED_NOTE), note.includes(PUBLIC_NOTE)],
							stored: [stored.includes(REVOKED_NOTE), stored.includes(PUBLIC_NOTE)],
							request: [sent.includes(REVOKED_NOTE), sent.includes(PUBLIC_NOTE)],
						}).toEqual({
							moves: [true, true],
							notices: ["contested", "contested"],
							siblingEditHeld: siblingEdit ? true : null,
							held: [false, true],
							stored: [false, true],
							request: [false, true],
						});
					} finally {
						await session.dispose();
						await manager.close();
						await other.drain();
					}
				}, 60_000);
			}
		},
	);
}
