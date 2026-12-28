import { describe, expect, it, spyOn } from "bun:test";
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

const ID = "01a1f100-0000-7000-8000-0000000000e1";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const REVOKED = "SYNTHETIC_REVOKED_TOOL_BODY_Q4ZP";
const READ_ERROR = "EIO: i/o error, read";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Session `id`: a user turn, a tool call, and the tool's result, whose body is {@link REVOKED}. */
function transcript(id: string, cwd: string): string {
	return `${[
		{ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd, title: "Old", titleSource: "user" },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: { role: "user", content: "run the probe", timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: TIMESTAMP,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: {} }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage,
				stopReason: "toolUse",
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			timestamp: TIMESTAMP,
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "probe",
				content: [{ type: "text", text: REVOKED }],
				isError: false,
				timestamp: 3,
			},
		},
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/** A turn another writer appends, a root of the tree as an older build's turns are. */
function racingTurn(index: number): string {
	return `${JSON.stringify({ type: "message", id: `race${index}`, parentId: null, timestamp: TIMESTAMP, message: { role: "user", content: `racing turn ${index}`, timestamp: 1 } })}\n`;
}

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

const OLD_NOTE = "REVOKED_NOTE_907";
const SAFE = "PUBLIC_REPLACEMENT_1316";
const FIELD_COPY = "Took in the session journal's own copy of entries another writer rewrote";

function line(record: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...record })}\n`;
}

const note = line({
	type: "custom_message",
	id: "n1",
	parentId: "r1",
	customType: "secret_note",
	content: OLD_NOTE,
	display: true,
	attribution: "agent",
});
const title = line({ type: "title_change", id: "t1", parentId: "n1", source: "user", title: "Old" });
const patch = line({
	type: "custom",
	customType: "entry_patch",
	parentId: "t1",
	id: "p1",
	data: { patches: [{ entryId: "n1", entry: { content: SAFE } }] },
});
const emptyPatch = line({ type: "custom", customType: "entry_patch", parentId: "t1", id: "p1", data: { patches: [] } });
const marker = line({ type: "custom", customType: "marker", parentId: "t1", id: "p1", data: {} });

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`fork patch records on ${adapter} storage`, () => {
		for (const stage of ["own", "fork"]) {
			for (const change of ["inline", "patch", "rewrite patch", "convert patch", "rewrite patch after read error"]) {
				it(`${stage} ${change}`, async () => {
					using dir = TempDir.createSync("@omp-fork-adopt-");
					await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
					const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
					const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
					const file = db
						? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
						: dir.join("session.jsonl");
					const before = change.startsWith("rewrite patch")
						? emptyPatch
						: change === "convert patch"
							? marker
							: "";
					await storage.writeText(file, transcript(ID, dir.path()) + note + title + before);
					await storage.drain();
					const manager = await SessionManager.open(file, path.dirname(file), storage, {
						suppressBreadcrumb: true,
					});
					const { session, lastRequest } = liveSession(manager);
					const log = spyOn(logger, "warn");
					try {
						if (db) await manager.claimOpenedSession();
						else manager.claimForWriting();
						const errors: string[] = [];
						manager.onPersistenceError(error => errors.push(String(error)));
						const notices: string[] = [];
						manager.onPersistenceNotice(notice => notices.push(notice.reason));
						const ids: string[] = [];
						manager.onForeignEntryPatches(entryIds => ids.push(...entryIds));
						const live = () => JSON.stringify(session.agent.state.messages);
						const read = async (at: string) => {
							const body = db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8");
							if (!body) throw new Error(`UNKNOWN: missing journal ${at}`);
							return body;
						};
						const append = async (content: string) => {
							const writer = other.openWriter(file);
							await writer.append(content);
							await writer.close();
							await other.drain();
						};
						const edit = async () => {
							const body = await read(file);
							expect(body).toContain(OLD_NOTE);
							if (change === "patch") await append(patch);
							else {
								if (change !== "inline") expect(body).toContain(before);
								const updated =
									change === "inline" ? body.replace(OLD_NOTE, SAFE) : body.replace(before, patch);
								await other.writeText(file, updated);
								await other.drain();
							}
						};
						expect(live()).toContain(OLD_NOTE);
						expect(manager.getSessionName()).toBe("Old");
						let injected = 0;
						let editRead: number | undefined;
						const fork = stage === "fork";
						const failFirstRead = change === "rewrite patch after read error";
						if (fork) await append(racingTurn(0));
						else await edit();
						aroundReads(storage, file, {
							before: async read => {
								if (fork && manager.getSessionFile() === file) return undefined;
								if (editRead !== undefined) return undefined;
								if (fork) await edit();
								editRead = read;
								if (!failFirstRead) return undefined;
								injected++;
								return Object.assign(new Error(READ_ERROR), { code: "EIO" });
							},
							after: async read => {
								if (fork && manager.getSessionFile() === file) await append(racingTurn(read));
							},
						});
						if (fork && db) await session.prompt("first");
						else if (fork || failFirstRead) await manager.rewriteEntries();
						else expect(await manager.takeInForeignWrites()).toBe(true);
						await manager.flush();
						const sibling = manager.getSessionFile();
						if (!sibling) throw new Error("UNKNOWN: session has no stored journal after recovery");
						const body = await read(sibling);
						const foreign = await read(file);
						const copies = log.mock.calls.filter(([message]) => message === FIELD_COPY).length;
						if (fork) expect(editRead).toBeDefined();
						expect(sibling !== file).toBe(fork);
						expect(injected).toBe(failFirstRead ? 1 : 0);
						expect(errors).toEqual(fork && failFirstRead ? [expect.stringContaining("EIO")] : []);
						expect(notices).toEqual(fork ? ["contested"] : []);
						if (!fork) expect(copies).toBe(0);
						if (fork && change !== "patch") expect(copies).toBe(1);
						expect(foreign).toContain(SAFE);
						expect(body).toContain(SAFE);
						expect(manager.getEntry("n1")).toMatchObject({ content: SAFE });
						expect(live()).toContain(SAFE);
						expect(ids).toContain("n1");
						await session.prompt("verify");
						await manager.flush();
						const sent = lastRequest();
						expect(sent).toContain("verify");
						expect(sent).toContain(SAFE);
						expect(sent).not.toContain(OLD_NOTE);
					} finally {
						log.mockRestore();
						await session.dispose();
						await manager.close();
						await other.drain();
					}
				}, 60_000);
			}
		}
	});
}
