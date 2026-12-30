import { describe, expect, it } from "bun:test";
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

function firstUserText(manager: SessionManager): string | undefined {
	const entry = manager.getEntry("u1");
	if (entry?.type !== "message" || entry.message.role !== "user") return undefined;
	const { content } = entry.message;
	return typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

const CONTESTED_ID = "01a1f100-0000-7000-8000-0000000000e4";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const REVOKED = "SYNTHETIC_REVOKED_TOOL_BODY_Q4ZP";

const EDITED = "REVISED BY ANOTHER WRITER";
const EDITED_SAME_LENGTH = "run the EDIT!";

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
		{ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd },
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

/** A turn another writer appends, a root of the tree as an older build's turns are. */
function racingTurn(index: number): string {
	return `${JSON.stringify({ type: "message", id: `race${index}`, parentId: null, timestamp: TIMESTAMP, message: { role: "user", content: `racing turn ${index}`, timestamp: 1 } })}\n`;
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
	describe.skipIf(!url)(`foreign entry changes notify the live session on ${adapter} storage`, () => {
		it("PROBE tells the live messages about an entry the fork reconcile took in from the journal it left", async () => {
			using dir = TempDir.createSync("@omp-fork-live-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const file = db
				? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${CONTESTED_ID}.jsonl`)
				: dir.join("session.jsonl");
			const read = async (at: string) => {
				const body = db ? (await db.row(at))?.content : await other.readText(at);
				if (!body) throw new Error(`UNKNOWN: missing journal ${at}`);
				return body;
			};
			await storage.writeText(file, transcript(CONTESTED_ID, dir.path()));
			await storage.drain();
			const ours = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const { session, lastRequest } = liveSession(ours);
			try {
				if (db) await ours.claimOpenedSession();
				else ours.claimForWriting();
				const notices: string[] = [];
				ours.onPersistenceNotice(notice => notices.push(notice.reason));
				const told: string[] = [];
				ours.onForeignEntryPatches(ids => told.push(...ids));
				const edited = EDITED_SAME_LENGTH;
				const rewriteUserMessage = async () => {
					const prior = await read(file);
					expect(prior).toContain('"content":"run the probe"');
					await other.writeText(file, prior.replace('"content":"run the probe"', `"content":"${edited}"`));
					await other.drain();
					expect(await read(file)).toContain(edited);
				};
				const append = async (index: number) => {
					const writer = other.openWriter(file);
					await writer.append(racingTurn(index));
					await writer.close();
					await other.drain();
				};
				let editedAt: number | undefined;
				await append(0);
				aroundReads(storage, file, {
					before: async read => {
						if (editedAt !== undefined || ours.getSessionFile() === file) return undefined;
						await rewriteUserMessage();
						editedAt = read;
						return undefined;
					},
					after: async read => {
						if (ours.getSessionFile() === file) await append(read);
					},
				});
				if (db) await session.prompt("first");
				else await ours.rewriteEntries();
				await ours.flush();
				expect(editedAt).toBeDefined();
				expect(firstUserText(ours)).toBe(edited);
				expect(told).toContain("u1");
				expect(notices).toEqual(["contested"]);
				await session.prompt("verify notice");
				const request = lastRequest();
				expect(request).toContain("verify notice");
				expect(request).toContain(edited);
				expect(request).not.toContain("run the probe");
			} finally {
				await session.dispose();
				await ours.close();
				await other.drain();
			}
		}, 60_000);

		it("PROBE control: tells the live messages about an entry a take-in of its own journal rebuilt", async () => {
			using dir = TempDir.createSync("@omp-fork-live-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const file = db
				? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${CONTESTED_ID}.jsonl`)
				: dir.join("session.jsonl");
			const read = async (at: string) => {
				const body = db ? (await db.row(at))?.content : await other.readText(at);
				if (!body) throw new Error(`UNKNOWN: missing journal ${at}`);
				return body;
			};
			await storage.writeText(file, transcript(CONTESTED_ID, dir.path()));
			await storage.drain();
			const ours = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const { session, lastRequest } = liveSession(ours);
			try {
				if (db) await ours.claimOpenedSession();
				else ours.claimForWriting();
				const notices: string[] = [];
				ours.onPersistenceNotice(notice => notices.push(notice.reason));
				const told: string[] = [];
				ours.onForeignEntryPatches(ids => told.push(...ids));
				const edited = EDITED;
				const rewriteUserMessage = async () => {
					const prior = await read(file);
					expect(prior).toContain('"content":"run the probe"');
					await other.writeText(file, prior.replace('"content":"run the probe"', `"content":"${edited}"`));
					await other.drain();
					expect(await read(file)).toContain(edited);
				};
				await rewriteUserMessage();
				expect(await ours.takeInForeignWrites()).toBe(true);
				expect(firstUserText(ours)).toBe(edited);
				expect(told).toContain("u1");
				expect(notices).toEqual([]);
				await session.prompt("verify notice");
				const request = lastRequest();
				expect(request).toContain("verify notice");
				expect(request).toContain(edited);
				expect(request).not.toContain("run the probe");
			} finally {
				await session.dispose();
				await ours.close();
				await other.drain();
			}
		}, 60_000);
	});
}
