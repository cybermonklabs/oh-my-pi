import { expect, setSystemTime, test, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ProviderRequestCapture } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	pendingRequestCaptures,
	ProviderRequestCaptureTurn,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FullReadStorage, FIXED_NOW, assistant } from "./resume-tail-fixture";
import { type } from "@oh-my-pi/omptype";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	heldOpen,
	mockGatewayFetch,
	toolCallAnswer,
} from "../helpers/anthropic-gateway";

function twoToolReply(): Response {
	const first = toolCallAnswer(1, "fixture_read", {});
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const second = [
				{
					type: "content_block_start",
					index: 1,
					content_block: { type: "tool_use", id: "toolu_second", name: "fixture_read", input: {} },
				},
				{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
				{ type: "content_block_stop", index: 1 },
			]
				.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
				.join("");
			const body = await first.text();
			controller.enqueue(
				new TextEncoder().encode(body.replace("event: message_delta", `${second}event: message_delta`)),
			);
			controller.close();
		},
	});
	return new Response(stream, { headers: first.headers });
}

test.each([
	"ordinary interrupt",
	"branch replacement",
	"select descendant",
	"activate replacement append",
	"tool finished before interrupt",
	"vetoed switch",
	"vetoed switch with disconnected result",
	"branch changes between disconnected results",
	"committed switch",
] as const)("settling capture keeps the reply tied to its original branch (%s)", async action => {
	const dir = TempDir.createSync("@capture-abort-");
	const authStorage = createInMemoryAuthStorage();
	const twoResults = action === "branch changes between disconnected results";
	const disconnectedResult = twoResults || action === "vetoed switch with disconnected result";
	const switching = disconnectedResult || action === "vetoed switch" || action === "committed switch";
	const withTool = action === "tool finished before interrupt" || switching;
	const releaseContinuation = Promise.withResolvers<void>();
	const gateway = mockGatewayFetch(turn => {
		if (withTool && turn === 1) {
			if (twoResults) return twoToolReply();
			return disconnectedResult
				? toolCallAnswer(1, "fixture_read", {})
				: toolCallAnswer(1, "read", { path: dir.join("note.txt") });
		}
		return switching ? heldOpen(answer(turn), releaseContinuation.promise) : answer(turn);
	});
	const toolResult = Promise.withResolvers<void>();
	const readStarted = Promise.withResolvers<void>();
	const finishRead = Promise.withResolvers<void>();
	const settling = Promise.withResolvers<void>();
	const release = Promise.withResolvers<ProviderRequestCapture>();
	try {
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("note.txt"), "result preserved");
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.getAll().find(candidate => candidate.id === "claude-opus-5-5")!;
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			authStorage,
			modelRegistry,
			model,
			sessionManager: manager,
			toolNames: withTool ? ["read"] : [],
			...(disconnectedResult
				? {
						toolNames: ["fixture_read"],
						customTools: [
							{
								name: "fixture_read",
								label: "Fixture read",
								description: "Return a synthetic result after the caller disconnects.",
								parameters: type({}),
								loadMode: "essential" as const,
								async execute() {
									readStarted.resolve();
									await finishRead.promise;
									return {
										content: [{ type: "text" as const, text: "fixture result after disconnect" }],
										details: {},
									};
								},
							},
						],
					}
				: {}),
			settings: Settings.isolated({ "providers.cacheWarming": "off" }),
		});
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			let targetPath: string | undefined;
			if (switching) {
				const otherCwd = dir.join("other");
				await Bun.write(dir.join("other", "seed.txt"), "fixture");
				const target = SessionManager.create(otherCwd, dir.join("other", "sessions"));
				await target.ensureOnDisk();
				targetPath = target.getSessionFile()!;
				await target.close();
			}
			if (disconnectedResult) {
				const abort = session.agent.abort.bind(session.agent);
				vi.spyOn(session.agent, "abort").mockImplementation(reason => {
					finishRead.resolve();
					void toolResult.promise.then(() => abort(reason));
				});
			}
			class HeldCapture extends ProviderRequestCaptureTurn {
				override finish(): Promise<ProviderRequestCapture> {
					settling.resolve();
					return release.promise;
				}
			}
			let foundReply = false;
			let completedTools = 0;
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type !== "message_end") return;
				if (event.message.role === "assistant" && !foundReply) {
					foundReply = true;
					pendingRequestCaptures.set(event.message, new HeldCapture(manager, ""));
				}
				if (event.message.role === "toolResult" && ++completedTools === (twoResults ? 2 : 1)) toolResult.resolve();
			});
			try {
				const reply = session.prompt("Reply once.");
				await settling.promise;
				if (disconnectedResult) await readStarted.promise;
				else if (withTool) await toolResult.promise;
				if (twoResults) {
					manager.onEntryAppended = entry => {
						if (entry.type === "message" && entry.message.role === "toolResult") manager.resetLeaf();
					};
				}
				if (targetPath) {
					const switched = await session.switchSession(targetPath, {
						onCwdChange: async () => {
							release.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
							await setImmediate();
							return action === "committed switch";
						},
					});
					releaseContinuation.resolve();
					expect(switched).toBe(action === "committed switch");
					expect(manager.getSessionFile()).toBe(switched ? targetPath : original);
					await reply;
				} else {
					const abort = session.abort();
					if (action === "branch replacement") manager.resetLeaf();
					if (action === "select descendant") {
						const parent = manager.getLeafId()!;
						const other = manager.appendCustomEntry("fixture", {});
						manager.branch(parent);
						manager.branch(other);
					}
					if (action === "activate replacement append") {
						const chosen = manager.appendMessageToBranch(
							{ role: "user", content: "replacement branch", timestamp: 1 },
							null,
							{ preserveActiveLeaf: false },
						);
						manager.branch(chosen);
					}
					release.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
					await Promise.all([reply, abort]);
				}
				await manager.flush();
				expect(gateway.requests.length).toBeGreaterThanOrEqual(1);
				const raw = await Bun.file(manager.getSessionFile()!).text();
				const entries = Bun.JSONL.parse(raw) as {
					id?: string;
					parentId?: string | null;
					message?: { role: string; content: unknown[]; requestCapture?: unknown; toolCallId?: string };
				}[];
				const assistants = entries.filter(entry => entry.message?.role === "assistant");
				if (
					action === "branch replacement" ||
					action === "select descendant" ||
					action === "activate replacement append" ||
					action === "committed switch"
				) {
					expect(assistants).toEqual([]);
					return;
				}
				if (withTool) {
					const call = assistants.find(entry =>
						entry.message!.content.some(
							block =>
								typeof block === "object" && block !== null && "type" in block && block.type === "toolCall",
						),
					);
					expect(call).toBeDefined();
					const results = entries.filter(entry => entry.message?.role === "toolResult");
					expect(results.map(entry => [entry.parentId, entry.message?.toolCallId])).toEqual([
						[call!.id, "toolu_1"],
					]);
				} else {
					expect(assistants).toHaveLength(1);
					expect(assistants[0]!.message!.content).toContainEqual({ type: "text", text: "seen 1" });
				}
				expect(assistants[0]!.message!.requestCapture).toEqual({
					status: "UNCAPTURED",
					reason: "fixture capture ended",
				});
			} finally {
				releaseContinuation.resolve();
				finishRead.resolve();
				release.resolve({ status: "UNCAPTURED", reason: "fixture closed" });
				unsubscribe();
			}
		} finally {
			await session.dispose();
		}
	} finally {
		gateway.restore();
		await authStorage.close();
		await dir.remove();
	}
});

test("a queued capture's disconnected result reads a matching pre-cut assistant once, as a full open does", async () => {
	using dir = TempDir.createSync("@capture-partial-tail-");
	const authStorage = createInMemoryAuthStorage();
	setSystemTime(new Date(FIXED_NOW));
	const results: {
		messages: unknown[];
		branch: { type: string; parent: number }[];
		loads: number;
		fallbacks: Record<string, number>;
		notices: string[];
	}[] = [];
	try {
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.getAll().find(candidate => candidate.id === "claude-opus-5-5")!;
		const seed = SessionManager.create(dir.path(), dir.join("sessions"));
		seed.appendModelChange(`${model.provider}/${model.id}`);
		seed.appendMessage({ role: "user", content: "An earlier tool request", timestamp: FIXED_NOW });
		seed.appendMessage({
			...assistant("", model.provider, model.id),
			content: [{ type: "toolCall", id: "toolu_2", name: "fixture_read", arguments: {} }],
			responseId: "msg_2",
			stopReason: "toolUse",
		});
		seed.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_2",
			toolName: "fixture_read",
			content: [{ type: "text", text: "Earlier tool result" }],
			isError: false,
			timestamp: FIXED_NOW,
		});
		for (let n = 0; n < 180; n++) {
			seed.appendMessage({
				role: "user",
				content: `padding ${n} `.repeat(850),
				timestamp: FIXED_NOW,
			});
		}
		seed.appendCompaction("Kept conversation", undefined, seed.getLoadedBranch().at(-12)!.id, 1000);
		await seed.close();
		const file = seed.getSessionFile()!;
		const bytes = await Bun.file(file).bytes();

		for (const full of [false, true]) {
			await Bun.write(file, bytes);
			const manager = await SessionManager.open(
				file,
				dir.join("sessions"),
				full ? new FullReadStorage() : new FileSessionStorage(),
				{ suppressBreadcrumb: true },
			);
			expect(manager.isHistoryLoaded()).toBe(full);
			const gateway = mockGatewayFetch(turn =>
				toolCallAnswer(turn, turn === 1 ? "fixture_first" : "fixture_read", {}),
			);
			const firstSettling = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<ProviderRequestCapture>();
			const readStarted = Promise.withResolvers<void>();
			const finishRead = Promise.withResolvers<void>();
			const resultEnded = Promise.withResolvers<void>();
			const compactStarted = Promise.withResolvers<void>();
			const finishCompact = Promise.withResolvers<compactionModule.CompactionResult>();
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
				compactStarted.resolve();
				return finishCompact.promise;
			});
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				authStorage,
				modelRegistry,
				model,
				sessionManager: manager,
				settings: Settings.isolated({
					"providers.cacheWarming": "off",
					"compaction.enabled": false,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"retry.enabled": false,
				}),
				toolNames: ["fixture_first", "fixture_read"],
				customTools: ["fixture_first", "fixture_read"].map(name => ({
					name,
					label: name,
					description: "Read a fixture without changing its data.",
					parameters: type({}),
					loadMode: "essential" as const,
					async execute() {
						if (name === "fixture_read") {
							readStarted.resolve();
							await finishRead.promise;
						}
						return { content: [{ type: "text" as const, text: `${name} completed` }], details: {} };
					},
				})),
			});
			class HeldCapture extends ProviderRequestCaptureTurn {
				override finish(): Promise<ProviderRequestCapture> {
					firstSettling.resolve();
					return releaseFirst.promise;
				}
			}
			let replies = 0;
			let queued: AssistantMessage | undefined;
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.level === "error") notices.push(event.message);
			});
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type !== "message_end") return;
				if (event.message.role === "assistant") {
					if (++replies === 1) pendingRequestCaptures.set(event.message, new HeldCapture(manager, ""));
					else {
						queued = event.message;
						pendingRequestCaptures.set(event.message, new ProviderRequestCaptureTurn(manager, ""));
					}
				} else if (event.message.role === "toolResult" && event.message.toolName === "fixture_read") {
					resultEnded.resolve();
				}
			});
			const abort = session.agent.abort.bind(session.agent);
			const abortSpy = vi.spyOn(session.agent, "abort").mockImplementation(reason => {
				finishRead.resolve();
				void resultEnded.promise.then(() => abort(reason));
			});
			let prompting: Promise<unknown> | undefined;
			let compacting: Promise<unknown> | undefined;
			try {
				prompting = session.prompt("Read both fixture records.");
				await firstSettling.promise;
				await readStarted.promise;
				expect(queued).toBeDefined();
				expect(pendingRequestCaptures.has(queued!)).toBe(true);
				expect(manager.isHistoryLoaded()).toBe(full);
				const beforeLoads = SessionManager.transcriptLoads.history;
				const beforeFallbacks = { ...SessionManager.historyFallbacks };
				compacting = session.compact();
				const compactOutcome = compacting.catch(error => error);
				await compactStarted.promise;
				expect(pendingRequestCaptures.has(queued!)).toBe(true);
				finishCompact.reject(new compactionModule.CompactionCancelledError());
				await compactOutcome;
				releaseFirst.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
				const marker = { role: "user" as const, content: "tail settled", timestamp: FIXED_NOW };
				session.agent.appendMessage(marker);
				session.agent.emitExternalEvent({ type: "message_end", message: marker });
				await session.settleInFlightMessagePersistence();
				await manager.flush();
				const fallbacks: Record<string, number> = {};
				for (const [reason, count] of Object.entries(SessionManager.historyFallbacks)) {
					const delta = count - (beforeFallbacks[reason] ?? 0);
					if (delta) fallbacks[reason] = delta;
				}
				const stored = Bun.JSONL.parse(await Bun.file(file).text()) as SessionEntry[];
				const branch = manager.getLoadedBranch();
				const positions = new Map(branch.map((entry, index) => [entry.id, index]));
				results.push({
					messages: JSON.parse(
						JSON.stringify(
							stored.filter(entry => entry.type === "message").map(entry => entry.message),
							(key, value) => (key === "duration" || key === "ttft" ? undefined : value),
						),
					),
					branch: branch.map(entry => ({
						type: entry.type,
						parent: entry.parentId ? positions.get(entry.parentId)! : -1,
					})),
					loads: SessionManager.transcriptLoads.history - beforeLoads,
					fallbacks,
					notices,
				});
				await prompting;
			} finally {
				finishRead.resolve();
				releaseFirst.resolve({ status: "UNCAPTURED", reason: "fixture closed" });
				finishCompact.reject(new compactionModule.CompactionCancelledError());
				await prompting?.catch(() => {});
				await compacting?.catch(() => {});
				unsubscribe();
				abortSpy.mockRestore();
				compactSpy.mockRestore();
				gateway.restore();
				await session.dispose();
			}
		}
		const [partial, full] = results;
		expect(full?.notices).toEqual([]);
		expect(
			full?.messages.filter(
				message =>
					typeof message === "object" && message !== null && "role" in message && message.role === "toolResult",
			),
		).toHaveLength(3);
		expect(partial).toEqual({
			...full,
			loads: 1,
			fallbacks: {
				"Cannot read core.turn-persistence (an older message may match this persistence query): the stored state or loaded entries do not retain the required history. Read the complete session history and retry.": 1,
			},
		});
	} finally {
		setSystemTime();
		vi.restoreAllMocks();
		await authStorage.close();
	}
});
