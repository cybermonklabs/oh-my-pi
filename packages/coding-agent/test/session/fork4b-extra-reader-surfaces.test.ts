import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSessionEntry, parseAllSessionEntries, parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { buildSessionTrace, getTraceEntry } from "@oh-my-pi/omp-stats/trace";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { generateRoomKey, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { COLLAB_PROTO, type CollabFrame, formatCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { startMemoryStartupTask } from "@oh-my-pi/pi-coding-agent/memories";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	CURRENT_SESSION_VERSION,
	type CompactionEntry,
	type CustomEntry,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { listSessions, sessionDisplayName } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { readRestoreTranscripts } from "@oh-my-pi/pi-coding-agent/task/restore-transcripts";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, until } from "./sql-session-lease-fixture";

const AT = Date.parse("2026-01-02T00:00:00.000Z");
const STAMP = new Date(AT).toISOString();
const SESSION_ID = "01a1f900-0000-7000-8000-0000000000c1";
const LEFT_ID = "01a1f900-0000-7000-8000-0000000000c2";
const TARGET = "disputed-entry";
const CONTROL = "ordinary-entry";
const INLINE = "The disputed inline phrase is cedar.";
const PATCHED = "The disputed patch phrase is birch.";
const VISIBLE = "The ordinary prompt is maple.";
const UPDATED = "The ordinary edited prompt is elm.";
const SUMMARY = "The disputed fallback title is ash.";
const PATCH_ID = "mixed-entry-patch";

function header(cwd: string): SessionHeader {
	return { type: "session", version: CURRENT_SESSION_VERSION, id: SESSION_ID, timestamp: STAMP, cwd };
}

function user(id: string, parentId: string | null, content: string, timestamp = AT): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp: STAMP, message: { role: "user", content, timestamp } };
}

function assistant(
	id: string,
	parentId: string,
	content: string,
	overrides: Partial<AssistantMessage> = {},
): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: STAMP,
		message: { ...createAssistantMessage(content), timestamp: AT + 2, ...overrides },
	};
}

function record(id: string, parentId: string | null, customType: string, data: unknown): CustomEntry {
	return { type: "custom", id, parentId, timestamp: STAMP, customType, data };
}

function conflict(file: string, parentId: string, entryId = TARGET): CustomEntry {
	const conflictId = `conflict-${entryId}`;
	return record(conflictId, parentId, "fork_conflict", {
		conflictId,
		entryId,
		journal: { path: path.join(path.dirname(file), "left.jsonl"), sessionId: LEFT_ID },
		linePosition: 1,
	});
}

function mixedPatch(parentId: string, content: string | AssistantMessage["content"] = PATCHED): CustomEntry {
	return record(PATCH_ID, parentId, "entry_patch", {
		patches: [
			{ entryId: TARGET, message: { content } },
			{ entryId: CONTROL, message: { content: UPDATED } },
		],
	});
}

function jsonl(entries: readonly FileEntry[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

async function writeJournal(storage: SessionStorage, file: string, cwd: string, entries: readonly SessionEntry[]) {
	await storage.writeText(file, jsonl([header(cwd), ...entries]));
	await storage.drain?.();
}

async function expectRawJournal(storage: SessionStorage, file: string, ...literals: string[]) {
	const raw = await storage.readText(file);
	for (const literal of literals) expect(raw).toContain(literal);
}

function expectWithheld(text: string) {
	expect(text).not.toContain(INLINE);
	expect(text).not.toContain(PATCHED);
	expect(text).toContain(`Entry ${TARGET} withheld`);
}

interface MemoryRequest {
	model: string;
	messages: Array<{ role: string; content: unknown }>;
	stream?: boolean;
}

function startMemoryModel() {
	const modelId = "memory-projection-probe";
	const requests: MemoryRequest[] = [];
	const response = JSON.stringify({ rollout_summary: "", rollout_slug: null, raw_memory: "" });
	const base = { id: "chatcmpl-memory-projection", created: 0, model: modelId };
	const usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
				return new Response(null, { status: 404 });
			}
			const body = (await request.json()) as MemoryRequest;
			requests.push(body);
			if (!body.stream) {
				return Response.json({
					...base,
					object: "chat.completion",
					choices: [{ index: 0, message: { role: "assistant", content: response }, finish_reason: "stop" }],
					usage,
				});
			}
			const chunk = { ...base, object: "chat.completion.chunk" };
			const events = [
				{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: response }, finish_reason: null }] },
				{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				{ ...chunk, choices: [], usage },
			].map(event => `data: ${JSON.stringify(event)}\n\n`);
			return new Response(`${events.join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const model = buildModel({
		id: modelId,
		name: "Memory projection probe",
		api: "openai-completions",
		provider: "openai",
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		reasoning: false,
		input: ["text"],
		contextWindow: 32_000,
		maxTokens: 4_096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	return { model, requests, [Symbol.dispose]: () => server.stop(true) };
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`extra journal readers on ${adapter}`, () => {
		async function withStore(run: (dir: TempDir, storage: SessionStorage) => Promise<void>) {
			if (adapter === "file") {
				using dir = TempDir.createSync("@omp-extra-reader-");
				await run(dir, new FileSessionStorage());
				return;
			}
			await using db = await openLeaseDb(adapter, url!);
			await run(db.dir, await db.open({ claims: false }));
		}

		it("dispatches the stage-one memory prompt with the usable turn and a withheld placeholder", async () => {
			await withStore(async (dir, storage) => {
				using endpoint = startMemoryModel();
				const agentDir = dir.join("agent");
				const sessionDir = dir.join("sessions");
				const file = path.join(sessionDir, "rollout.jsonl");
				await fs.mkdir(agentDir, { recursive: true });
				const decision = conflict(file, CONTROL);
				await writeJournal(storage, file, dir.path(), [
					user(TARGET, null, INLINE),
					user(CONTROL, TARGET, VISIBLE, AT + 1),
					decision,
					mixedPatch(decision.id),
				]);
				await expectRawJournal(storage, file, INLINE, PATCHED);

				const settings = Settings.isolated({
					"memory.backend": "local",
					"memories.minRolloutIdleHours": 0,
					"memories.maxRolloutsPerStartup": 1,
				});
				const controller = new AbortController();
				let finished = false;
				const current = {
					sessionId: LEFT_ID,
					sessionManager: {
						getSessionFile: () => path.join(sessionDir, "current.jsonl"),
						getSessionDir: () => sessionDir,
						getSessionId: () => LEFT_ID,
						getCwd: () => dir.path(),
						getStorage: () => storage,
					},
					model: endpoint.model,
					settings,
					isDisposed: false,
					beginLocalMemoryStartup: () => controller.signal,
					endLocalMemoryStartup: () => {
						finished = true;
					},
				};
				const registry = {
					getAll: () => [endpoint.model],
					getApiKey: async () => "test-api-key",
					resolver: () => async () => "test-api-key",
				};
				try {
					startMemoryStartupTask({
						session: current as unknown as AgentSession,
						settings,
						modelRegistry: registry as unknown as ModelRegistry,
						agentDir,
						taskDepth: 0,
					});
					await until(() => finished, 15_000, { what: "stage-one memory startup to finish" });
					expect(endpoint.requests).toHaveLength(1);
					const request = endpoint.requests[0]!;
					expect(request.model).toBe(endpoint.model.id);
					const prompt = JSON.stringify(request.messages.filter(message => message.role === "user"));
					expect(prompt).toContain(SESSION_ID);
					expect(prompt).toContain(UPDATED);
					expectWithheld(prompt);
					expectWithheld(JSON.stringify(request));
				} finally {
					controller.abort();
				}
			});
		}, 60_000);

		it("projects the first picker prompt recovered by the line scan", async () => {
			await withStore(async (dir, storage) => {
				const file = dir.join("picker-prompt.jsonl");
				const lead = record("leading-padding", null, "fixture_padding", "x".repeat(5_000));
				const patch = mixedPatch(CONTROL);
				const entries = [lead, user(TARGET, lead.id, INLINE), user(CONTROL, TARGET, VISIBLE), patch];
				await writeJournal(storage, file, dir.path(), entries);
				expect((await listSessions(dir.path(), storage))[0]).toMatchObject({ path: file, firstMessage: PATCHED });

				await writeJournal(storage, file, dir.path(), [...entries, conflict(file, patch.id)]);
				await expectRawJournal(storage, file, INLINE, PATCHED, VISIBLE);
				const rows = await listSessions(dir.path(), storage);
				expect(rows.map(row => row.path)).toEqual([file]);
				expectWithheld(rows[0]!.firstMessage);
			});
		}, 60_000);

		it("keeps the searchable control while projecting a reply decided between the picker windows", async () => {
			await withStore(async (dir, storage) => {
				const file = dir.join("picker-search.jsonl");
				const decision = conflict(file, "before-decision");
				await writeJournal(storage, file, dir.path(), [
					user(CONTROL, null, VISIBLE),
					assistant(TARGET, CONTROL, INLINE),
					record("before-decision", TARGET, "fixture_padding", "x".repeat(5_000)),
					decision,
					record("after-decision", decision.id, "fixture_padding", "x".repeat(40_000)),
					mixedPatch("after-decision", [{ type: "text", text: PATCHED }]),
				]);
				await expectRawJournal(storage, file, INLINE, PATCHED);
				const rows = await listSessions(dir.path(), storage);
				expect(rows.map(row => row.path)).toEqual([file]);
				expect(rows[0]!.firstMessage).toBe(UPDATED);
				expect(rows[0]!.allMessagesText).toContain(UPDATED);
				expectWithheld(rows[0]!.allMessagesText);
			});
		}, 60_000);

		it("drops the fallback compaction title after a later conflict covers its input", async () => {
			await withStore(async (dir, storage) => {
				const file = dir.join("picker-title.jsonl");
				const compaction: CompactionEntry = {
					type: "compaction",
					id: "quoted-input",
					parentId: CONTROL,
					timestamp: STAMP,
					firstKeptEntryId: CONTROL,
					summary: INLINE,
					shortSummary: SUMMARY,
					tokensBefore: 120,
				};
				const entries = [user(TARGET, null, INLINE), user(CONTROL, TARGET, VISIBLE), compaction];
				await writeJournal(storage, file, dir.path(), entries);
				expect((await listSessions(dir.path(), storage))[0]).toMatchObject({ path: file, title: SUMMARY });

				await writeJournal(storage, file, dir.path(), [...entries, conflict(file, compaction.id)]);
				await expectRawJournal(storage, file, SUMMARY, INLINE, VISIBLE);
				const rows = await listSessions(dir.path(), storage);
				expect(rows.map(row => row.path)).toEqual([file]);
				expect(rows[0]!.title).toBeUndefined();
				expect(rows[0]!.allMessagesText).toContain(VISIBLE);
				const label = sessionDisplayName(rows[0]!);
				expect(label).toContain(TARGET);
				expect(label).not.toContain(SUMMARY);
			});
		}, 60_000);

		it("projects the restored worker branch and narrows the mixed record returned to its consumer", async () => {
			await withStore(async (dir, storage) => {
				const parent = dir.join("parent.jsonl");
				const worker = dir.join("parent", "Worker.jsonl");
				const decision = conflict(worker, CONTROL);
				await writeJournal(storage, worker, dir.path(), [
					user(TARGET, null, INLINE),
					user(CONTROL, TARGET, VISIBLE, AT + 1),
					decision,
					mixedPatch(decision.id),
				]);
				await expectRawJournal(storage, worker, INLINE, PATCHED);
				const restored = await readRestoreTranscripts(parent, storage, (sub, branch, restorable) => ({
					entries: sub.entries,
					branch,
					restorable,
				}));
				const result = restored.subSessions.Worker;
				expect(result?.restorable).toBe(true);
				expect(JSON.stringify(result?.branch.find(entry => entry.id === CONTROL))).toContain(UPDATED);
				expectWithheld(JSON.stringify(result?.branch.find(entry => entry.id === TARGET)));
				const patch = JSON.stringify(result?.entries.find(entry => entry.id === PATCH_ID));
				expect(patch).toContain(UPDATED);
				expectWithheld(patch);
			});
		}, 60_000);

		it("restores an earlier credential-blocked worker turn after withholding the terminal reply", async () => {
			await withStore(async (dir, storage) => {
				const parent = dir.join("parent.jsonl");
				const worker = dir.join("parent", "Worker.jsonl");
				const eligible = assistant("no-credential", CONTROL, "", {
					content: [],
					stopReason: "error",
					credentialUnavailable: true,
				});
				const decision = conflict(worker, TARGET);
				const patch = mixedPatch(decision.id, [{ type: "text", text: PATCHED }]);
				await writeJournal(storage, worker, dir.path(), [
					user(CONTROL, null, VISIBLE),
					eligible,
					assistant(TARGET, eligible.id, INLINE),
					decision,
					patch,
					record("normal-exit", patch.id, "session_exit", {
						kind: "normal",
						reason: "dispose",
						recordedAt: STAMP,
					}),
				]);
				await expectRawJournal(storage, worker, INLINE, PATCHED);
				const restored = await readRestoreTranscripts(parent, storage, (_sub, branch, restorable) => ({
					branch,
					restorable,
				}));
				const result = restored.subSessions.Worker;
				expect(result?.restorable).toBe(true);
				expect(result?.branch).toContainEqual(expect.objectContaining({ id: eligible.id }));
				expect(JSON.stringify(result?.branch)).toContain(UPDATED);
				expectWithheld(JSON.stringify(result?.branch));
			});
		}, 60_000);

		it("projects stats transcript entries and their records from the stored journal bytes", async () => {
			await withStore(async (dir, storage) => {
				const file = dir.join("stats-parser.jsonl");
				await writeJournal(storage, file, dir.path(), statsEntries(file));
				const raw = await storage.readText(file);
				expect(raw).toContain(INLINE);
				expect(raw).toContain(PATCHED);
				const entries = parseAllSessionEntries(Buffer.from(raw));
				expect(entries.find(entry => "id" in entry && entry.id === CONTROL)).toMatchObject({
					message: { content: UPDATED },
				});
				expectWithheld(JSON.stringify(entries));
				expect(entries.find(entry => "id" in entry && entry.id === PATCH_ID)).toBeUndefined();
			});
		}, 60_000);

		if (adapter !== "file") {
			it("rejects a collab guest join before activating a disk replica under SQL storage", async () => {
				await withStore(async (_dir, storage) => {
					const original = defaultSessionStorage();
					setDefaultSessionStorage(storage);
					try {
						const ctx = createInteractiveModeContext();
						const guest = new CollabGuestLink(ctx);
						const link = formatCollabLink("ws://localhost:8788", "sql-replica-probe", generateRoomKey());
						await expect(guest.join(link)).rejects.toThrow(/\/join is unavailable with session\.storage: sql/);
						expect(ctx.collabGuest).toBeUndefined();
					} finally {
						setDefaultSessionStorage(original);
					}
				});
			}, 60_000);
		}
	});
}

function statsEntries(file: string): SessionEntry[] {
	const decision = conflict(file, CONTROL);
	return [user(TARGET, null, INLINE), user(CONTROL, TARGET, VISIBLE, AT + 1), decision, mixedPatch(decision.id)];
}

describe("file-backed stats readers", () => {
	it("projects the stats parser's on-disk single-entry lookup", async () => {
		using dir = TempDir.createSync("@omp-extra-reader-stats-");
		const storage = new FileSessionStorage();
		const file = dir.join("parser.jsonl");
		await writeJournal(storage, file, dir.path(), statsEntries(file));
		await expectRawJournal(storage, file, INLINE, PATCHED);
		const singleControl = await getSessionEntry(file, CONTROL);
		expect(singleControl).toMatchObject({ id: CONTROL, message: { content: UPDATED } });
		expectWithheld(JSON.stringify(await getSessionEntry(file, TARGET)));
	});

	it("projects the live stats trace labels and the entry drawer payload", async () => {
		using dir = TempDir.createSync("@omp-extra-reader-trace-");
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, dir.join("agent"));
		const file = path.join(getSessionsDir(), "project", "trace.jsonl");
		const storage = new FileSessionStorage();
		await writeJournal(storage, file, dir.path(), statsEntries(file));
		await expectRawJournal(storage, file, INLINE, PATCHED);
		const trace = await buildSessionTrace(file);
		const turns = trace.tracks.find(track => track.id === "main")?.spans.filter(span => span.kind === "turn");
		expect(turns).toContainEqual(expect.objectContaining({ entryId: CONTROL, label: UPDATED }));
		expectWithheld(JSON.stringify(trace));
		expect(await getTraceEntry(file, CONTROL)).toMatchObject({ id: CONTROL, message: { content: UPDATED } });
		expectWithheld(JSON.stringify(await getTraceEntry(file, TARGET)));
		expect(await getTraceEntry(file, PATCH_ID)).toBeNull();
	});

	it("replays stats ingestion to remove previously visible user prose and request errors", async () => {
		using dir = TempDir.createSync("@omp-extra-reader-ingestion-");
		const storage = new FileSessionStorage();
		const file = dir.join("ingestion.jsonl");
		const error = "The disputed request error is willow.";
		const reply = assistant("disputed-error", CONTROL, INLINE, { stopReason: "error", errorMessage: error });
		const patch = mixedPatch(reply.id);
		await writeJournal(storage, file, dir.path(), [
			user(TARGET, null, INLINE),
			user(CONTROL, TARGET, VISIBLE, AT + 1),
			reply,
			patch,
		]);
		const before = await parseSessionFile(file);
		expect(before.userStats.map(row => [row.entryId, row.prose])).toEqual([
			[TARGET, PATCHED],
			[CONTROL, UPDATED],
		]);
		expect(before.stats.find(row => row.entryId === reply.id)?.errorMessage).toContain(error);
		expect(before.parserState?.offset).toBe(before.newOffset);

		const userDecision = conflict(file, patch.id);
		await fs.appendFile(file, jsonl([userDecision, conflict(file, userDecision.id, reply.id)]));
		await expectRawJournal(storage, file, INLINE, PATCHED, error);
		const resumed = await parseSessionFile(file, before.newOffset, before.parserState);
		const full = await parseSessionFile(file);
		expect(resumed.reset).toBe(true);
		for (const results of [resumed, full]) {
			expect(results.userStats.map(row => [row.entryId, row.prose])).toEqual([[CONTROL, UPDATED]]);
			expect(results.stats.find(row => row.entryId === reply.id)?.errorMessage ?? null).toBeNull();
			expect(JSON.stringify(results)).not.toContain(error);
			expect(JSON.stringify(results)).not.toContain(PATCHED);
		}
	});
});

it("keeps the collab guest context projected while applying the unrelated item of a live mixed patch", async () => {
	using dir = TempDir.createSync("@omp-extra-reader-guest-");
	await using cleanup = new AsyncDisposableStack();
	const configRoot = process.env.OMP_CONFIG_ROOT;
	const agentDir = dir.join("agent");
	restoreEnvValue("OMP_CONFIG_ROOT", dir.join("config"));
	useAgentDir(cleanup, agentDir);
	cleanup.defer(() => restoreEnvValue("OMP_CONFIG_ROOT", configRoot));
	const original = defaultSessionStorage();
	const storage = new FileSessionStorage();
	setDefaultSessionStorage(storage);
	cleanup.defer(() => setDefaultSessionStorage(original));
	installInMemoryRelay();
	cleanup.defer(uninstallInMemoryRelay);

	const settings = Settings.isolated({ "memory.backend": "off", "secrets.maskSessionStore": false });
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
	const localFile = manager.getSessionFile()!;
	manager.appendMessage({ role: "user", content: "Guest local history.", timestamp: AT });
	await manager.flush();
	const auth = createInMemoryAuthStorage();
	cleanup.defer(() => auth.close());
	const modelRegistry = new ModelRegistry(auth);
	const agent = new Agent({ initialState: { systemPrompt: ["Collab guest"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
	cleanup.defer(() => session.dispose());
	const barrier = "live patch reached the guest";
	let frameApplied = false;
	const ctx: InteractiveModeContext = createInteractiveModeContext({
		settings,
		sessionManager: manager,
		session,
		setCollabGuest: collabGuest => {
			Object.assign(ctx, { collabGuest });
		},
		statusLine: { setCollabStatus: () => {} },
		eventController: { takeDisplaceableComponents: () => [], resetTranscriptAnchors: () => {} },
		resetObserverRegistry: () => {},
		syncRunningSubagentBadge: () => {},
		handleResumeSession: async file => {
			await session.switchSession(file, { keepModel: true });
		},
		showError: message => {
			if (message.includes(barrier)) frameApplied = true;
		},
	});
	const guest = new CollabGuestLink(ctx);
	const relay = "ws://localhost:8788";
	const roomId = "withheld-replica";
	const roomKey = generateRoomKey();
	const socket = new CollabSocket({ wsUrl: `${relay}/r/${roomId}`, role: "host", key: await importRoomKey(roomKey) });
	cleanup.defer(() => socket.close());
	cleanup.defer(() => guest.leave("extra reader fixture cleanup"));
	const opened = Promise.withResolvers<void>();
	socket.onOpen = () => opened.resolve();
	const decision = conflict(dir.join("host.jsonl"), CONTROL);
	const entries = [user(TARGET, null, INLINE), user(CONTROL, TARGET, VISIBLE, AT + 1), decision];
	socket.onFrame = (frame, peer) => {
		if (frame.t !== "hello") return;
		const state: Extract<CollabFrame, { t: "welcome" }>["state"] = {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "Projection probe",
			cwd: dir.path(),
			participants: [{ name: "Host", role: "host" }],
		};
		socket.send(
			{
				t: "welcome",
				proto: COLLAB_PROTO,
				header: header(dir.path()),
				state,
				agents: [],
				entryCount: entries.length,
			},
			peer,
		);
		socket.send({ t: "snapshot-chunk", entries, final: true }, peer);
	};
	socket.connect();
	await opened.promise;
	await guest.join(formatCollabLink(relay, roomId, roomKey));
	const replica = manager.getSessionFile()!;
	expect(replica).not.toBe(localFile);
	expect(JSON.stringify(session.messages)).toContain(VISIBLE);
	await expectRawJournal(storage, replica, INLINE, "fork_conflict");

	socket.send({ t: "entry", entry: mixedPatch(decision.id) });
	socket.send({ t: "error", message: barrier });
	await until(() => frameApplied, 10_000, { what: "collab frame barrier after the mixed patch" });
	await manager.flush();
	await expectRawJournal(storage, replica, INLINE, PATCHED);
	const display = JSON.stringify(session.messages);
	expect(display).toContain(UPDATED);
	expect(display).not.toContain(VISIBLE);
	expectWithheld(display);
	const publicPatch = JSON.stringify(manager.getEntry(PATCH_ID));
	expect(publicPatch).toContain(UPDATED);
	expectWithheld(publicPatch);
}, 60_000);
