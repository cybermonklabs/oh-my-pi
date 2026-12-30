import { describe, expect, it, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runAnonymizeCommand } from "@oh-my-pi/pi-coding-agent/cli/anonymize-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { exportSessionToHtml, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { shareSession } from "@oh-my-pi/pi-coding-agent/export/share";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	SYSTEM_PROMPT_CUSTOM_TYPE,
	systemPromptDigest,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import * as sessionPatches from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { convertToLlm, createCompactionSummaryMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { collectSubSessions, type SubSession } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TUI } from "@oh-my-pi/pi-tui";
import { ChatTranscriptBuilder } from "@oh-my-pi/pi-tui/chat/chat-transcript-builder";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as entryPatches from "@oh-my-pi/pi-utils/entry-patches";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { fakeRpcAgent } from "../helpers/fake-rpc-agent";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const ID = "01a1f100-0000-7000-8000-000000000b10";
const PARENT_ID = "01a1f100-0000-7000-8000-000000000b11";
const LEFT_ID = "01a1f100-0000-7000-8000-000000000b12";
const PUBLIC_ID = "4b730001";
const HELD_ID = "4b730002";
const PATCH_ID = "4b730003";
const CONFLICT_RECORD_ID = "4b730004";
const CONFLICT_ID = "f4b-surface-conflict";
const PUBLIC = "A public opening question";
const PUBLIC_PATCH = "The unrelated revised opening question";
const INLINE = "f4b disputed assistant answer from the stored line";
const PATCH = "f4b disputed assistant answer inside the appended patch";
const LEFT = "f4b disputed assistant answer kept in the other journal";
const REPLY = "Local fixture provider answered";
const QUESTION = "Continue with the next task";
const SUMMARY_QUOTE = "Quoting summary for the earlier answer";
const SUMMARY_ID = "4b730012";
const AFTER_CUT = "Unrelated user turn kept after the compaction";
const RESTORED_ONLY = "Stored-only turn from the restored prefix";
const LIVE_ONLY = "Unpersisted public turn alongside the stale live copy";
const STALE_LIVE = "Disputed stale assistant copy from before the stored patch";
const ASSISTANT_USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Backend = { adapter: "file" | (typeof LEASE_BACKENDS)[number]["adapter"]; url: string | undefined };

interface Fixture {
	dir: TempDir;
	storage: SessionStorage;
	writer: SessionStorage;
	file: string;
	parent: string;
	left: string;
	put(file: string, records: readonly FileEntry[]): Promise<void>;
	raw(file: string): Promise<string>;
}

function jsonl(records: readonly FileEntry[]): string {
	return records.map(record => `${JSON.stringify(record)}\n`).join("");
}

function header(id: string, cwd: string): FileEntry {
	return { type: "session", version: CURRENT_SESSION_VERSION, id, cwd, timestamp: TIMESTAMP };
}

function user(id: string, parentId: string | null, content: string, timestamp = 1): SessionEntry {
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message: { role: "user", content, timestamp } };
}

function reply(content: string): Extract<AgentMessage, { role: "assistant" }> {
	return {
		role: "assistant",
		content: [{ type: "text", text: content }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: ASSISTANT_USAGE,
		stopReason: "stop",
		timestamp: 2,
	};
}

function note(id: string, parentId: string, customType: string, data: unknown): SessionEntry {
	return { type: "custom", id, parentId, timestamp: TIMESTAMP, customType, data };
}

function conflict(left: string, parentId = PATCH_ID, entryId = HELD_ID): SessionEntry {
	return note(CONFLICT_RECORD_ID, parentId, "fork_conflict", {
		conflictId: CONFLICT_ID,
		entryId,
		journal: { path: left, sessionId: LEFT_ID },
		linePosition: 2,
	});
}

function transcript(fixture: Fixture, withheld: boolean): FileEntry[] {
	const records: FileEntry[] = [
		header(ID, fixture.dir.path()),
		user(PUBLIC_ID, null, PUBLIC),
		{ type: "message", id: HELD_ID, parentId: PUBLIC_ID, timestamp: TIMESTAMP, message: reply(INLINE) },
		note(PATCH_ID, HELD_ID, "entry_patch", {
			patches: [
				{ entryId: HELD_ID, message: { content: [{ type: "text", text: PATCH }] } },
				{ entryId: PUBLIC_ID, message: { content: PUBLIC_PATCH } },
			],
		}),
	];
	if (withheld) records.push(conflict(fixture.left));
	return records;
}

async function useFixture(backend: Backend, action: (fixture: Fixture) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-surfaces-");
	await using db = backend.adapter === "file" ? undefined : await openLeaseDb(backend.adapter, backend.url!);
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const writer = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const parent = dir.join("sessions", `2026-12-25T00-00-00-000Z_${PARENT_ID}.jsonl`);
	const file = path.join(parent.slice(0, -".jsonl".length), "WithheldSurfaceProbe.jsonl");
	const left = dir.join("sessions", `2026-12-25T00-00-00-000Z_${LEFT_ID}.jsonl`);
	const fixture: Fixture = {
		dir,
		storage,
		writer,
		file,
		parent,
		left,
		async put(file, records) {
			const body = jsonl(records);
			await writer.writeText(file, body);
			await writer.drain();
			await storage.refresh?.({ paths: [file] });
			expect(await fixture.raw(file)).toBe(body);
		},
		async raw(file) {
			const body = db ? (await db.row(file))?.content : await Bun.file(file).text();
			if (!body) throw new Error(`UNKNOWN: no journal bytes at ${file} on ${backend.adapter}`);
			return body;
		},
	};
	await fixture.put(left, [
		header(LEFT_ID, dir.path()),
		user(PUBLIC_ID, null, PUBLIC),
		{ type: "message", id: HELD_ID, parentId: PUBLIC_ID, timestamp: TIMESTAMP, message: reply(LEFT) },
	]);
	await fixture.put(parent, [
		header(PARENT_ID, dir.path()),
		user("4b730010", null, "The parent still has its own turn"),
	]);
	await action(fixture);
}

function expectProjected(exposure: unknown, publicText = PUBLIC_PATCH): void {
	const text = typeof exposure === "string" ? exposure : JSON.stringify(exposure);
	if (!text) throw new Error("UNKNOWN: the reader did not return the expected entry or record");
	expect(text).toContain(publicText);
	expect(text).not.toContain(INLINE);
	expect(text).not.toContain(PATCH);
	expect(text).not.toContain(LEFT);
	expect(text).toContain(HELD_ID);
	expect(text).toMatch(/\bwithheld\b/i);
}

async function openManager(fixture: Fixture, file = fixture.file): Promise<SessionManager> {
	const manager = await SessionManager.open(file, fixture.dir.path(), fixture.storage, { suppressBreadcrumb: true });
	await manager.loadHistory();
	return manager;
}

async function withMockSession(
	fixture: Fixture,
	use: (session: AgentSession, requests: string[]) => Promise<void>,
	selectedModel?: Model,
): Promise<void> {
	const model = selectedModel ?? getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("UNKNOWN: the local test model is missing");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime(model.provider, "test-key");
	const requests: string[] = [];
	const provider = createMockModel({
		handler: context => {
			requests.push(JSON.stringify(context.messages));
			return { content: [REPLY], stopReason: "stop" };
		},
	});
	const manager = await openManager(fixture);
	let session: AgentSession | undefined;
	try {
		await manager.claimOpenedSession();
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test session"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
				streamFn: provider.stream,
				convertToLlm,
			}),
			sessionManager: manager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"features.unexpectedStopDetection": "none",
				"provider.appendOnlyContext": "on",
				"providers.cacheWarming": "off",
				"retry.enabled": false,
				"todo.enabled": false,
			}),
			modelRegistry: new ModelRegistry(auth, fixture.dir.join("models.yml")),
			sideStreamFn: provider.stream,
		});
		await use(session, requests);
	} finally {
		try {
			if (session) await session.dispose();
			else await manager.close();
		} finally {
			auth.close();
		}
	}
}

async function appendConflict(fixture: Fixture, manager: SessionManager): Promise<void> {
	const writer = fixture.writer.openWriter(fixture.file);
	try {
		await writer.append(jsonl([conflict(fixture.left)]));
	} finally {
		await writer.close();
	}
	await fixture.writer.drain();
	const raw = await fixture.raw(fixture.file);
	expect(raw).toContain(PATCH);
	expect(raw).toContain(CONFLICT_ID);
	if (!(await manager.takeInForeignWrites()))
		throw new Error("UNKNOWN: the live manager did not take in the conflict record");
}

function captured(requests: readonly string[]): string {
	const request = requests.findLast(text => text.includes(QUESTION));
	if (!request) throw new Error("UNKNOWN: the question never reached the local test provider");
	return request;
}

async function decodeHtml(file: string): Promise<SessionData> {
	const html = await Bun.file(file).text();
	const encoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
	if (!encoded) throw new Error("UNKNOWN: the HTML export has no encoded session data");
	return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
}

function requireChild(sessions: Record<string, SubSession>) {
	const child = sessions.WithheldSurfaceProbe;
	if (!child) throw new Error("UNKNOWN: WithheldSurfaceProbe was not loaded from the parent journal tree");
	expect(child.header?.id).toBe(ID);
	return child;
}

async function readFromRpcClient(fixture: Fixture) {
	const server = fakeRpcAgent();
	using client = new RpcClient({ spawn: () => server.proc });
	await client.start();
	const raw = await fixture.raw(fixture.file);
	const entries = sessionLoader.parseSessionEntries(raw);
	expect(JSON.stringify(entries)).toContain(PATCH);
	const response = client.getSubagentMessages({ sessionFile: fixture.file, fromByte: 0 });
	const request = server.requests[0];
	if (!request) throw new Error("UNKNOWN: the client did not request its subagent transcript");
	expect(request).toMatchObject({ type: "get_subagent_messages", sessionFile: fixture.file, fromByte: 0 });
	server.reply(request, {
		sessionFile: fixture.file,
		fromByte: 0,
		nextByte: Buffer.byteLength(raw),
		reset: false,
		entries,
		messages: entries.flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
	});
	return await response;
}

async function readAnonymized(fixture: Fixture, name: string): Promise<FileEntry[]> {
	const previous = defaultSessionStorage();
	const out = fixture.dir.join(name);
	setDefaultSessionStorage(fixture.storage);
	try {
		await runAnonymizeCommand({ session: fixture.file, out });
	} finally {
		setDefaultSessionStorage(previous);
	}
	return sessionLoader.parseSessionEntries(await Bun.file(path.join(out, "session.jsonl")).text());
}

const directReaders = {
	loadSessionMessagesReadOnly: (fixture: Fixture) =>
		sessionLoader.loadSessionMessagesReadOnly(fixture.file, fixture.storage),
	"sub-session collector": async (fixture: Fixture) =>
		requireChild(await collectSubSessions(fixture.parent, { storage: fixture.storage })).entries,
	"RPC subagent server": async (fixture: Fixture) => {
		const result = await readRpcSubagentTranscript(fixture.file, 0, fixture.storage);
		expect(result.nextByte).toBe(Buffer.byteLength(await fixture.raw(fixture.file)));
		return result;
	},
	"RPC subagent client": readFromRpcClient,
	"Agent Hub transcript viewer": async (fixture: Fixture) => {
		const source = createAgentHubRuntime({ storage: fixture.storage }).transcript;
		if (!source) throw new Error("UNKNOWN: the Agent Hub transcript source is unavailable");
		expect(await fixture.raw(fixture.file)).toContain(PATCH);
		const bytes = await source.readFrom(fixture.file, 0);
		return source.parseEntries(bytes);
	},
};

const readEntryPoints = new Set<PropertyKey>(["readText", "readChunks", "readBytesRange", "readTextFrom"]);
const readerModules: Record<string, true> = {
	"cli/anonymize-cli.ts": true,
	"export/html/index.ts": true,
	"internal-urls/history-protocol.ts": true,
	"modes/agent-hub-runtime.ts": true,
	"modes/rpc/rpc-subagents.ts": true,
	"session/session-loader.ts": true,
	"session/session-manager.ts": true,
	"session/sub-sessions.ts": true,
};
const rawPatchModules: Record<string, true> = {
	"cli/gc-strip.ts": true,
	"session/fork-merge.ts": true,
	"session/session-manager.ts": true,
	"session/withheld.ts": true,
	"session-reader-projection.ts": true,
};

function callingModule(stack: string | undefined, through: readonly string[]): string {
	for (const frame of (stack ?? "").split("\n")) {
		const module = /packages\/(?:coding-agent|utils)\/src\/([\w./-]+\.ts):\d+:\d+/.exec(frame)?.[1];
		if (module && (!through.includes(module) || frame.includes("loadSessionMessagesReadOnly"))) return module;
	}
	return "UNKNOWN";
}

function watchStorageReads(
	fixture: Fixture,
	observations: Set<string>,
	caller: AsyncLocalStorage<string>,
): SessionStorage {
	const through = ["session/session-loader.ts", "session/session-storage.ts", "session/sql-session-storage.ts"];
	return new Proxy(fixture.storage, {
		get(storage, key) {
			const member = Reflect.get(storage, key, storage);
			if (typeof member !== "function") return member;
			if (!readEntryPoints.has(key)) return member.bind(storage);
			return (...args: unknown[]) => {
				if (args[0] === fixture.file || args[0] === fixture.parent) {
					const module = callingModule(new Error().stack, through);
					observations.add(module === "UNKNOWN" ? (caller.getStore() ?? module) : module);
				}
				return Reflect.apply(member, storage, args);
			};
		},
	});
}

function unclassified(observations: Iterable<string>, classified: Readonly<Record<string, true>>): string[] {
	return [...observations].filter(module => !Object.hasOwn(classified, module)).sort();
}

for (const backend of [{ adapter: "file", url: "file" } as const, ...LEASE_BACKENDS]) {
	describe.skipIf(!backend.url)(`fork 4b withheld surfaces on ${backend.adapter}`, () => {
		it("replays an accepted replacement while idle when the held turn is out of the live messages", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, true));
				await withMockSession(fixture, async (session, requests) => {
					const accepted = "A replacement accepted while the session is idle";
					const before = session.messages;
					expectProjected(before);
					const live = before.filter(
						message => message.role !== "custom" || message.customType !== "withheld_entry",
					);
					expect(live).toHaveLength(before.length - 1);
					session.agent.replaceMessages(live);
					const manager = session.sessionManager;
					expect(manager.isHistoryLoaded()).toBe(true);
					expect(await manager.resolveWithheldEntry(CONFLICT_ID, { kind: "replace", text: accepted })).toEqual({
						ok: true,
					});
					expect(JSON.stringify(manager.getEntry(HELD_ID))).toContain(accepted);
					expect(requests).toEqual([]);
					const display = JSON.stringify(session.messages);
					expect(display).toContain(PUBLIC_PATCH);
					expect(display).toContain(accepted);
					expect(display).not.toContain(PATCH);
				});
			});
		}, 60_000);

		it("withholds a live reply after the live session takes in a conflict record", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, false));
				await withMockSession(fixture, async (session, requests) => {
					expect(JSON.stringify(session.messages)).toContain(PATCH);
					await appendConflict(fixture, session.sessionManager as SessionManager);
					await session.prompt(QUESTION);
					expectProjected(captured(requests));
				});
			});
		}, 60_000);

		it("sends the withheld placeholder in a prompt rebuilt from a stored journal", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, true));
				await withMockSession(fixture, async (session, requests) => {
					await session.prompt(QUESTION);
					expectProjected(captured(requests));
				});
			});
		}, 60_000);

		it("projects an already-live reply in the /btw provider request", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, false));
				await withMockSession(fixture, async (session, requests) => {
					expect(JSON.stringify(session.messages)).toContain(PATCH);
					await appendConflict(fixture, session.sessionManager as SessionManager);
					const result = await runBtwTurn(session, {
						question: QUESTION,
						conversationKey: "btw:withheld-surface",
						onTextDelta: () => {},
						signal: new AbortController().signal,
					});
					expect(result.replyText).toContain(REPLY);
					expectProjected(captured(requests));
				});
			});
		}, 60_000);

		it.each([false, true])(
			"replays an unmatched live tail with a stored conflict: %s",
			async withheld => {
				await useFixture(backend, async fixture => {
					const model = buildModel({
						api: "openai-responses",
						provider: "openai",
						id: "fork4b-local-responses",
						name: "Fork 4b local Responses",
						baseUrl: "https://unused.invalid/v1",
						input: ["text"],
						contextWindow: 200_000,
						maxTokens: 8192,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						reasoning: true,
						thinking: { mode: "effort", efforts: [Effort.Low], prefixBinding: true },
						compat: { supportsDeveloperRole: true, statefulResponses: true },
					});
					const storedOnlyId = "4b730013";
					const blocks = ["Test session"];
					await fixture.put(fixture.file, [
						...transcript(fixture, withheld),
						user(storedOnlyId, withheld ? CONFLICT_RECORD_ID : PATCH_ID, RESTORED_ONLY, 3),
						note("4b730014", storedOnlyId, SYSTEM_PROMPT_CUSTOM_TYPE, {
							modelKey: promptCacheModelKey(model, undefined),
							blocks,
							digest: systemPromptDigest(blocks),
							reasoningBoundary: { through: 1, epoch: "f4b-visible-replay" },
						}),
					]);
					await withMockSession(
						fixture,
						async (session, requests) => {
							// The retained copy has the journal entry's persistence key, but still carries its old body.
							const native = createCompactionSummaryMessage("Native summary seed", 100, TIMESTAMP, {
								providerPayload: { type: "openaiResponsesHistory", provider: "openai", items: [] },
							});
							session.agent.replaceMessages([
								native,
								reply(STALE_LIVE),
								{ role: "user", content: LIVE_ONLY, timestamp: 4 },
							]);
							const before = JSON.stringify(session.agent.state.messages);
							expect(before).toContain(STALE_LIVE);
							expect(before).toContain("openaiResponsesHistory");
							expect(before).not.toContain(RESTORED_ONLY);
							if (withheld) expect(JSON.stringify(session.messages)).not.toContain(STALE_LIVE);
							await session.prompt(QUESTION);
							const request = captured(requests);
							expect(request).toContain(RESTORED_ONLY);
							expect(request).toContain(LIVE_ONLY);
							if (withheld) {
								expect(request).not.toContain(STALE_LIVE);
								expectProjected(request);
							} else {
								expect(request).toContain(PATCH);
								expect(request).toContain(STALE_LIVE);
							}
						},
						model,
					);
				});
			},
			60_000,
		);

		it("does not replay a quoting compaction before or after its covered entry is retired", async () => {
			await useFixture(backend, async fixture => {
				const keptId = "4b730015";
				const body: FileEntry[] = [
					...transcript(fixture, false),
					user(keptId, PATCH_ID, AFTER_CUT, 3),
					{
						type: "compaction",
						id: SUMMARY_ID,
						parentId: keptId,
						timestamp: TIMESTAMP,
						firstKeptEntryId: keptId,
						tokensBefore: 100,
						summary: `${SUMMARY_QUOTE}: ${PATCH}`,
					},
				];
				const observation = async (records: readonly FileEntry[]) => {
					await fixture.put(fixture.file, records);
					const manager = await openManager(fixture);
					try {
						const rendered = JSON.stringify(manager.buildSessionContext().messages);
						expect(rendered).toContain(AFTER_CUT);
						return JSON.parse(rendered) as AgentMessage[];
					} finally {
						await manager.close();
					}
				};
				const control = await observation(body);
				expect(control.find(message => message.role === "compactionSummary")).toMatchObject({
					summary: `${SUMMARY_QUOTE}: ${PATCH}`,
				});
				const invalidatedId = "4b730016";
				const disputed: FileEntry[] = [
					...body,
					conflict(fixture.left, SUMMARY_ID),
					note(invalidatedId, CONFLICT_RECORD_ID, "compaction_invalidated", { compactionIds: [SUMMARY_ID] }),
				];
				const before = await observation(disputed);

				const after = await observation([
					...disputed,
					note("4b730017", invalidatedId, "fork_conflict_resolved", {
						conflictId: CONFLICT_ID,
						entryId: HELD_ID,
						choice: "retire",
						fields: { type: "custom", customType: "retired_entry" },
					}),
				]);
				const rendered = JSON.stringify(after);
				expect(rendered).not.toContain(HELD_ID);
				expect(JSON.stringify(before)).not.toContain(SUMMARY_QUOTE);
				expectProjected(before);
				expect(rendered).toContain(PUBLIC_PATCH);
				expect(rendered).not.toContain(SUMMARY_QUOTE);
				expect(rendered).not.toContain(PATCH);
				expect(rendered).not.toContain(INLINE);
			});
		}, 60_000);

		it("renders the withheld placeholder in history:// without losing the child transcript", async () => {
			await useFixture(backend, async fixture => {
				const context = { storage: fixture.storage, seanceSourceArtifactsDir: path.dirname(fixture.file) };
				const router = InternalUrlRouter.instance();
				await fixture.put(fixture.file, transcript(fixture, false));
				const control = await router.resolve("history://WithheldSurfaceProbe", context);
				expect(control.sourcePath).toBe(fixture.file);
				expect(control.content).toContain(PATCH);
				await fixture.put(fixture.file, transcript(fixture, true));
				const withheld = await router.resolve("history://WithheldSurfaceProbe", context);
				expect(withheld.sourcePath).toBe(fixture.file);
				expectProjected(withheld.content);
			});
		}, 60_000);

		it("withholds the fallback assistant answer in agent:// progress", async () => {
			await useFixture(backend, async fixture => {
				const registry = AgentRegistry.global();
				const name = path.basename(fixture.dir.path()).replace(/[^A-Za-z0-9-]/g, "");
				const context = { storage: fixture.storage, sessionFile: fixture.parent };
				const ref = registry.register({
					id: name,
					displayName: name,
					kind: "sub",
					status: "parked",
					session: null,
					sessionFile: fixture.file,
					storage: fixture.storage,
				});
				try {
					const router = InternalUrlRouter.instance();
					await fixture.put(fixture.file, transcript(fixture, false));
					const control = await router.resolve(`agent://${name}`, context);
					expect(control.content).toContain(PATCH);
					await fixture.put(fixture.file, transcript(fixture, true));
					const withheld = await router.resolve(`agent://${name}`, context);
					expect(withheld.notes?.join(" ")).toContain("session file");
					expectProjected(withheld.content, name);
				} finally {
					registry.unregister(name, ref);
				}
			});
		}, 60_000);

		it("withholds the body and details of a persisted IRC card on replay", async () => {
			await useFixture(backend, async fixture => {
				const irc = (id: string, parentId: string, message: string): SessionEntry => ({
					type: "custom_message",
					id,
					parentId,
					timestamp: TIMESTAMP,
					customType: "irc:incoming",
					content: message,
					details: { from: "Scout", message },
					display: true,
				});
				const records: FileEntry[] = [
					header(ID, fixture.dir.path()),
					user(PUBLIC_ID, null, PUBLIC),
					irc(HELD_ID, PUBLIC_ID, INLINE),
					irc("4b730011", HELD_ID, PUBLIC_PATCH),
				];
				const render = async () => {
					const manager = await openManager(fixture);
					const builder = new ChatTranscriptBuilder({
						ui: new TUI(new VirtualTerminal()),
						cwd: fixture.dir.path(),
						requestRender: () => {},
					});
					try {
						builder.container.setToolActivityVisible(true);
						builder.rebuild(
							manager.getBranch().filter(entry => entry.type === "message" || entry.type === "custom_message"),
						);
						return Bun.stripANSI(builder.container.render(180).join("\n"));
					} finally {
						builder.dispose();
						await manager.close();
					}
				};
				await initTheme();
				await fixture.put(fixture.file, records);
				const control = await render();
				expect(control).toContain(INLINE);
				expect(control).toContain(PUBLIC_PATCH);
				await fixture.put(fixture.file, [...records, conflict(fixture.left, "4b730011")]);
				expectProjected(await render());
			});
		}, 60_000);

		it("withholds the entry and its patch record in decoded HTML", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, true));
				const manager = await openManager(fixture);
				try {
					const file = await exportSessionToHtml(manager, undefined, {
						outputPath: fixture.dir.join("withheld.html"),
						includeSubSessions: false,
					});
					const data = await decodeHtml(file);
					expect(data.header?.id).toBe(ID);
					expectProjected(data);
					expectProjected(data.entries.find(entry => entry.id === PATCH_ID));
				} finally {
					await manager.close();
				}
			});
		}, 60_000);

		it("withholds the entry and its patch in the payload a share viewer opens", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, true));
				const manager = await openManager(fixture);
				let upload: ArrayBuffer | undefined;
				const server = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					async fetch(request) {
						if (request.method !== "POST" || request.headers.get("content-type") !== "application/octet-stream") {
							return new Response(null, { status: 405 });
						}
						upload = await request.arrayBuffer();
						return Response.json({ id: "fork4b-surface-share" });
					},
				});
				try {
					const result = await shareSession(manager, { serverUrl: server.url.href });
					if (!upload) throw new Error("UNKNOWN: the share server received no upload");
					const url = new URL(result.url);
					expect(url.pathname).toBe("/fork4b-surface-share");
					const key = await crypto.subtle.importKey(
						"raw",
						Buffer.from(url.hash.slice(1), "base64url"),
						"AES-GCM",
						false,
						["decrypt"],
					);
					const sealed = new Uint8Array(upload);
					const gzip = await crypto.subtle.decrypt(
						{ name: "AES-GCM", iv: sealed.subarray(0, 12) },
						key,
						sealed.subarray(12),
					);
					const data = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(gzip)))) as SessionData;
					expect(data.header?.id).toBe(ID);
					expectProjected(data);
					expectProjected(data.entries.find(entry => entry.id === PATCH_ID));
				} finally {
					server.stop(true);
					await manager.close();
				}
			});
		}, 60_000);

		for (const [reader, read] of Object.entries(directReaders)) {
			it(`withholds the stored assistant answer through ${reader}`, async () => {
				await useFixture(backend, async fixture => {
					await fixture.put(fixture.file, transcript(fixture, false));
					const control = JSON.stringify(await read(fixture));
					expect(control).toContain(PUBLIC_PATCH);
					expect(control).toContain(PATCH);
					await fixture.put(fixture.file, transcript(fixture, true));
					expectProjected(await read(fixture));
				});
			}, 60_000);
		}

		it("anonymizes the placeholder instead of leaking the unprojected answer's shape", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, false));
				const control = await readAnonymized(fixture, "visible.anonymized");
				const assistantMarkers = (entries: readonly FileEntry[]) =>
					JSON.stringify(
						entries.flatMap(entry =>
							entry.type === "message" && entry.message.role === "assistant" ? [entry.message.content] : [],
						),
					);
				const rawLength = `${PATCH.length} chars, 1 line`;
				expect(assistantMarkers(control)).toContain(rawLength);
				await fixture.put(fixture.file, transcript(fixture, true));
				const withheld = await readAnonymized(fixture, "withheld.anonymized");
				expect(
					JSON.stringify(withheld.filter(entry => entry.type === "message" && entry.message.role === "user")),
				).toContain(`${PUBLIC_PATCH.length} chars, 1 line`);
				const marker = withheld.find(
					entry => entry.type === "custom_message" && entry.customType === "withheld_entry",
				);
				expect(marker?.type === "custom_message" && marker.content).toMatch(/\[redacted #\d+: \d+ chars, 1 line\]/);
				expect(JSON.stringify(withheld)).not.toContain(rawLength);
			});
		}, 60_000);

		it("classifies runtime journal and raw patch callers and rejects an exposed raw patch record", async () => {
			await useFixture(backend, async fixture => {
				await fixture.put(fixture.file, transcript(fixture, true));
				const storageReads = new Set<string>();
				const rawCalls = new Set<string>();
				const archiveReads = new Set<string>();
				const caller = new AsyncLocalStorage<string>();
				const storage = watchStorageReads(fixture, storageReads, caller);
				const observed = { ...fixture, storage };
				const archive = path.join(path.dirname(fixture.file), "Archive.jsonl.gz");
				const archiveBody = jsonl(transcript(fixture, true));
				if (backend.adapter === "file") {
					await Bun.write(archive, Bun.gzipSync(archiveBody));
					expect(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(archive).bytes()))).toBe(archiveBody);
				}

				// A read started outside a classified production consumer must not register as an empty, passing census.
				const classificationControl = await sessionLoader.loadSessionFile(fixture.file, storage);
				expect(JSON.stringify(classificationControl.entries)).toContain(PATCH);
				expect(unclassified(storageReads, readerModules)).toContain("UNKNOWN");
				storageReads.clear();

				const applySessionPatches = sessionPatches.applyEntryPatches;
				const applyEntryPatches = entryPatches.applyEntryPatches;
				const through = ["entry-patches.ts", "session/entry-patches.ts"];
				const sessionSpy = spyOn(sessionPatches, "applyEntryPatches").mockImplementation((...args) => {
					rawCalls.add(callingModule(new Error().stack, through));
					return applySessionPatches(...args);
				});
				const patchSpy = spyOn(entryPatches, "applyEntryPatches").mockImplementation((...args) => {
					rawCalls.add(callingModule(new Error().stack, through));
					return applyEntryPatches(...args);
				});
				const fullRead = sessionLoader.loadSessionFile;
				const loadSpy = spyOn(sessionLoader, "loadSessionFile").mockImplementation((...args) => {
					if (args[0] !== fixture.file && args[0] !== fixture.parent) return fullRead(...args);
					const module = callingModule(new Error().stack, ["session/session-loader.ts"]);
					storageReads.add(module);
					return caller.run(module, () => fullRead(...args));
				});
				const displayRead = sessionLoader.loadSessionMessagesReadOnly;
				const displaySpy = spyOn(sessionLoader, "loadSessionMessagesReadOnly").mockImplementation((...args) => {
					if (args[0] !== fixture.file) return displayRead(...args);
					return caller.run("session/session-loader.ts", () => displayRead(...args));
				});
				const streamRead = sessionLoader.loadEntriesFromFileStream;
				const streamSpy = spyOn(sessionLoader, "loadEntriesFromFileStream").mockImplementation((...args) => {
					if (args[0] === archive)
						archiveReads.add(callingModule(new Error().stack, ["session/session-loader.ts"]));
					return streamRead(...args);
				});
				const publicReads: unknown[] = [];
				try {
					for (const read of Object.values(directReaders)) publicReads.push(await read(observed));
					await readAnonymized(observed, "census.anonymized");
					const history = await InternalUrlRouter.instance().resolve("history://WithheldSurfaceProbe", {
						storage,
						seanceSourceArtifactsDir: path.dirname(fixture.file),
					});
					publicReads.push(history.content);
					const child = await openManager(observed);
					try {
						publicReads.push(child.getEntries().find(entry => entry.id === PATCH_ID));
					} finally {
						await child.close();
					}
					const manager = await openManager(observed, fixture.parent);
					try {
						const html = await exportSessionToHtml(manager, undefined, {
							outputPath: fixture.dir.join("census.html"),
							includeSubSessions: true,
						});
						const data = await decodeHtml(html);
						publicReads.push(data);
						if (backend.adapter === "file") {
							if (!data.subSessions?.Archive || archiveReads.size === 0) {
								throw new Error("UNKNOWN: the archived child was not read through the gzip replay route");
							}
							expect(unclassified(archiveReads, readerModules)).toEqual([]);
							publicReads.push(data.subSessions.Archive.entries);
						}
					} finally {
						await manager.close();
					}
				} finally {
					streamSpy.mockRestore();
					displaySpy.mockRestore();
					loadSpy.mockRestore();
					patchSpy.mockRestore();
					sessionSpy.mockRestore();
				}

				const raw = await fixture.raw(fixture.file);
				const originalPatch = sessionLoader
					.parseSessionEntries(raw)
					.find(entry => entry.type !== "session" && entry.id === PATCH_ID);
				if (!originalPatch) throw new Error("UNKNOWN: the raw journal has no disputed patch record");
				expect(JSON.stringify(originalPatch)).toContain(PATCH);
				expect(JSON.stringify(originalPatch)).toContain(PUBLIC_PATCH);
				if (storageReads.size === 0 || rawCalls.size === 0) {
					throw new Error(
						`UNKNOWN: no ${storageReads.size === 0 ? "journal reads" : "raw patch calls"} were observed`,
					);
				}
				expect(unclassified(storageReads, readerModules)).toEqual([]);
				expect(unclassified(rawCalls, rawPatchModules)).toEqual([]);
				for (const output of publicReads) expectProjected(output);
			});
		}, 60_000);
	});
}
