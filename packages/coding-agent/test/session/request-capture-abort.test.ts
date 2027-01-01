import { expect, test, vi } from "bun:test";
import type { ProviderRequestCapture } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	pendingRequestCaptures,
	ProviderRequestCaptureTurn,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
					let switchEnded = false;
					const switching = session
						.switchSession(targetPath, { onCwdChange: async () => action === "committed switch" })
						.finally(() => {
							switchEnded = true;
						});
					// The switch stops the run first, and that waits for the reply the capture holds back.
					await Bun.sleep(50);
					expect(switchEnded).toBe(false);
					release.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
					const switched = await switching;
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
				const journal = async (file: string) =>
					Bun.JSONL.parse(await Bun.file(file).text()) as {
						id?: string;
						parentId?: string | null;
						message?: { role: string; content: unknown[]; requestCapture?: unknown; toolCallId?: string };
					}[];
				if (action === "committed switch") {
					// The reply stays in the session it answered; the session the switch opened gets none of it.
					const opened = await journal(manager.getSessionFile()!);
					expect(opened.filter(entry => entry.message?.role === "assistant")).toEqual([]);
				}
				const entries = await journal(original);
				const assistants = entries.filter(entry => entry.message?.role === "assistant");
				if (
					action === "branch replacement" ||
					action === "select descendant" ||
					action === "activate replacement append"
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
					expect(
						assistants.filter(entry =>
							entry.message!.content.some(
								block =>
									typeof block === "object" && block !== null && "type" in block && block.type === "toolCall",
							),
						),
					).toHaveLength(1);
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

test.each([
	"interrupt after the last reply",
	"interrupt while the next request streams",
	"committed switch",
	"branch replacement",
] as const)("run output that ended while an earlier capture settled shares the reply's fate (%s)", async action => {
	const dir = TempDir.createSync("@capture-later-");
	const authStorage = createInMemoryAuthStorage();
	const twoTools = action !== "interrupt after the last reply";
	const releaseLast = Promise.withResolvers<void>();
	const gateway = mockGatewayFetch(turn => {
		if (turn === 1) return toolCallAnswer(1, "read", { path: dir.join("note.txt") });
		if (turn === 2) return twoTools ? toolCallAnswer(2, "read", { path: dir.join("note.txt") }) : answer(2);
		return heldOpen(answer(turn), releaseLast.promise);
	});
	const settling = Promise.withResolvers<void>();
	const release = Promise.withResolvers<ProviderRequestCapture>();
	const laterEnded = Promise.withResolvers<void>();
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
			toolNames: ["read"],
			settings: Settings.isolated({ "providers.cacheWarming": "off" }),
		});
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			class HeldCapture extends ProviderRequestCaptureTurn {
				override finish(): Promise<ProviderRequestCapture> {
					settling.resolve();
					return release.promise;
				}
			}
			let replies = 0;
			let results = 0;
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type !== "message_end") return;
				if (event.message.role === "assistant") {
					if (++replies === 1) pendingRequestCaptures.set(event.message, new HeldCapture(manager, ""));
					else if (!twoTools) laterEnded.resolve();
				}
				if (event.message.role === "toolResult" && ++results === 2) laterEnded.resolve();
			});
			try {
				const reply = session.prompt("Read the note, then answer.");
				await settling.promise;
				// The loop went on while the first reply's capture held the journal.
				await laterEnded.promise;
				if (action === "committed switch") {
					await Bun.write(dir.join("other", "seed.txt"), "fixture");
					const target = SessionManager.create(dir.join("other"), dir.join("other", "sessions"));
					await target.ensureOnDisk();
					const targetPath = target.getSessionFile()!;
					await target.close();
					const switching = session.switchSession(targetPath, { onCwdChange: async () => true });
					release.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
					expect(await switching).toBe(true);
					releaseLast.resolve();
					await reply;
					expect(manager.getSessionFile()).toBe(targetPath);
					const opened = Bun.JSONL.parse(await Bun.file(targetPath).text()) as { message?: { role: string } }[];
					expect(opened.filter(entry => entry.message?.role === "assistant")).toEqual([]);
				} else {
					const abort = session.abort();
					if (action === "branch replacement") manager.resetLeaf();
					release.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
					await Promise.all([reply, abort]);
				}
				await manager.flush();
				const entries = Bun.JSONL.parse(await Bun.file(original).text()) as {
					id?: string;
					parentId?: string | null;
					message?: { role: string; content: unknown[]; toolCallId?: string; stopReason?: string };
				}[];
				const run = entries.filter(
					entry =>
						entry.message &&
						entry.message.role !== "user" &&
						!(entry.message.role === "assistant" && entry.message.stopReason === "aborted"),
				);
				if (action === "branch replacement") {
					expect(run).toEqual([]);
					return;
				}
				expect(run.map(entry => entry.message!.role)).toEqual(
					twoTools
						? ["assistant", "toolResult", "assistant", "toolResult"]
						: ["assistant", "toolResult", "assistant"],
				);
				for (let index = 1; index < run.length; index++) expect(run[index]!.parentId).toBe(run[index - 1]!.id);
				expect(run[1]!.message!.toolCallId).toBe("toolu_1");
				if (twoTools) expect(run[3]!.message!.toolCallId).toBe("toolu_2");
				else expect(run[2]!.message!.content).toContainEqual({ type: "text", text: "seen 2" });
			} finally {
				releaseLast.resolve();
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
