/**
 * Mnemopi's fact extraction over a turn's retained transcript carries conversation text, so it sends with the session's
 * `mnemopi-extract` ticket, taken when the turn end requests the retention. A stale refusal builds it again from the
 * turn's entries still on the committed branch and sends it once more; with none left, or after a second refusal, it is
 * dropped. An extraction of a retained transcript without a ticket is refused, never sent without one. Every other
 * Mnemopi request (consolidation) carries no conversation text and sends with the `mnemopi-consolidation` ticket.
 *
 * The extraction goes through the session's side stream (`SessionSend.streamFn`), and a consolidation through the same
 * side stream with its no-conversation ticket (`AgentSession.noConversationStreamFn`), so each passes the gates every
 * side request passes (route cooldown, `/pause`, in-flight cap, cost gate) before the send point checks its ticket; the
 * completion over that stream re-samples a thinking-loop stall as `completeSimple` does (`completeOverStream`). With
 * `llmMode: remote` Mnemopi sends the extraction itself, and a remote embedding of the turn's text too: the memory's
 * dispatch hold checks the turn's ticket at each of those sends.
 *
 * The retention runs Mnemopi's real store, so the ticket reaches the backend's completion through the store's
 * background extraction task (`scheduleFactExtraction`), as it does in a session.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockContent, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryCompletion } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore, MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import * as providerSend from "@oh-my-pi/pi-coding-agent/session/provider-send";
import type { SessionSend } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { type SessionRequestTicket, StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import memoryExtractionPrompt from "../src/prompts/system/memory-extraction-system.md" with { type: "text" };

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const model = getBundledModel("anthropic", "claude-sonnet-4-6")!;
const registry = {
	getApiKey: async () => "test-key",
	resolver: () => async () => "test-key",
} as unknown as ModelRegistry;

/** The extraction input of a retained turn whose only user message is `text`, as Mnemopi's extractor reads it. */
const userTurn = (text: string) => `[role: user]\n${text}\n[user:end]`;

const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	clearCustomApis();
	for (const state of states.splice(0)) await state.dispose({ consolidate: false });
	for (const dir of dirs.splice(0)) await dir.remove();
});

function reply(text = "The user works at Globex"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 8,
			output: 4,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function stale(): StaleRequestError {
	return new StaleRequestError(
		'A "mnemopi-extract" request was refused: a transition committed after it was built',
		"mnemopi-extract",
	);
}

/**
 * A session request whose side stream (`streamFn`) answers with `answer`: a retained turn's extraction goes through the
 * session's side stream, past the gates every side request passes. A stale refusal it throws is its `refusal()`, as the
 * sender records it.
 */
function fakeSend(answer: () => Promise<AssistantMessage>): { send: SessionSend; contexts: Context[] } {
	const contexts: Context[] = [];
	let refused: StaleRequestError | undefined;
	const send = {
		path: "mnemopi-extract",
		messages: [],
		ticket: { path: "mnemopi-extract" },
		streamFn: async (_model: Model, context: Context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			try {
				stream.end(await answer());
			} catch (error) {
				if (error instanceof StaleRequestError) refused = error;
				stream.fail(error);
			}
			return stream;
		},
		refusal: () => refused,
	} as unknown as SessionSend;
	return { send, contexts };
}

/**
 * The send point's own completion, which a retained turn's extraction must not call: it passes none of the side
 * stream's gates. A call fails the send.
 */
function sendPointCompletion() {
	return vi.spyOn(providerSend, "sendComplete").mockImplementation(async (_model, _context, _options, ticket) => {
		throw new Error(`a send skipped the session's side stream with ticket ${JSON.stringify(ticket)}`);
	});
}

/**
 * The `mnemopi-extract` requests of a session's request builder whose conversation moves only when `check` says so:
 * the sender calls it with the ticket at each send, and a refusal it throws refuses the send. A request's side stream is
 * the send point's stream at its core, which does not re-sample.
 */
function requestBuilder(
	check: (ticket: SessionRequestTicket) => void = () => {},
	gates?: providerSend.SendGates,
): () => SessionSend {
	const sender = new providerSend.SessionSender(check, gates);
	return () => {
		const ticket = sender.issue("mnemopi-extract", { staleMarks: 0, generation: 0, leafId: null, branchVersion: 0 });
		return {
			path: "mnemopi-extract",
			messages: [],
			ticket,
			streamFn: (streamModel, context, options) => providerSend.sendStream(streamModel, context, options, ticket),
			completeImpl: async (streamModel, context, options) =>
				providerSend.sendStream(streamModel, context, options, ticket).result(),
			hold: (signal, next) => providerSend.sendHold(ticket, signal, next),
			refusal: () => providerSend.refusalOf(ticket),
		};
	};
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/** How a test session's Mnemopi reaches a model: the backend's completion over `model`, or Mnemopi's own endpoint. */
type MemoryLlm = { readonly model: Model } | { readonly remote: true };

/** The host of Mnemopi's own completion and embedding endpoints in `llmMode: remote`. */
const MEMORY_HOST = "memory.test";

/** A session over `manager` with Mnemopi retaining every turn; its `requestSend` hands out `sends` in order. */
function startSession(
	manager: SessionManager,
	sends: SessionSend[],
	requestSend: (path: string) => SessionSend = path => {
		const next = sends.shift();
		if (!next) throw new Error(`no request left for ${path}`);
		return next;
	},
	llm: MemoryLlm = { model },
) {
	const dir = TempDir.createSync("@mnemopi-extract-ticket-");
	dirs.push(dir);
	const remote = "remote" in llm;
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": !remote,
		...(remote
			? {
					"mnemopi.embeddingModel": "openai/text-embedding-3-small",
					"mnemopi.embeddingApiUrl": `http://${MEMORY_HOST}/v1`,
					"mnemopi.embeddingApiKey": "fake",
				}
			: {}),
		"mnemopi.llmMode": "none",
		"mnemopi.proactiveLinking": false,
		"mnemopi.autoRetain": true,
		"mnemopi.retainEveryNTurns": 1,
	});
	const session = {
		sessionId: manager.getSessionId(),
		settings,
		sessionManager: manager,
		requestSend: vi.fn(requestSend),
	};
	const loaded = loadMnemopiConfig(settings, dir.path());
	// The memory store reads its completion from the config when the state opens it: the backend's completion, or
	// Mnemopi's own endpoint, as `llmMode: remote` resolves it (`resolveMnemopiProviderOptions`).
	const memoryLlm =
		"model" in llm
			? createMemoryCompletion([{ model: llm.model, explicit: true }], registry, session.sessionId, {}, atSendPoint)
			: { baseUrl: `http://${MEMORY_HOST}/v1`, apiKey: "fake", model: "review-model" };
	const config = { ...loaded, providerOptions: { ...loaded.providerOptions, llm: memoryLlm } };
	const state = new MnemopiSessionState({ sessionId: session.sessionId, config, session: session as never });
	states.push(state);
	return { state, requestSend: session.requestSend };
}

/** What the session does at a turn end, and the extraction it starts, run to the end. */
async function endTurn(state: MnemopiSessionState): Promise<void> {
	await state.maybeRetainOnAgentEnd([]);
	await state.memory.flushExtractions();
}

describe("a retained turn's Mnemopi fact extraction", () => {
	it("sends with the mnemopi-extract ticket the session gave at the turn end", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const first = fakeSend(async () => reply());
		const { state, requestSend } = startSession(manager, [first.send]);
		const sends = sendPointCompletion();

		await endTurn(state);

		expect(requestSend.mock.calls).toEqual([["mnemopi-extract"]]);
		expect(sends).not.toHaveBeenCalled();
		expect(first.contexts).toHaveLength(1);
		expect(first.contexts[0]!.systemPrompt).toEqual([memoryExtractionPrompt]);
		expect(first.contexts[0]!.messages).toMatchObject([{ role: "user", content: userTurn("Sam works at Globex.") }]);
	});

	it("after a stale refusal, sends the turn's entries still on the committed branch once under a new ticket", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		const firstReply = manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		manager.appendMessage(user("Ada lives in Paris."));
		manager.appendMessage({ ...reply("Noted too."), timestamp: Date.now() });
		const first = fakeSend(async () => {
			// A transition commits before the send (the leaf moves back to the first turn), and the ticket is refused.
			manager.branch(firstReply);
			throw stale();
		});
		const second = fakeSend(async () => reply());
		const { state, requestSend } = startSession(manager, [first.send, second.send]);
		const sends = sendPointCompletion();

		await endTurn(state);

		expect(requestSend.mock.calls).toEqual([["mnemopi-extract"], ["mnemopi-extract"]]);
		expect(sends).not.toHaveBeenCalled();
		expect(first.contexts.map(context => context.messages[0]?.content)).toEqual([
			`${userTurn("Sam works at Globex.")}\n\n${userTurn("Ada lives in Paris.")}`,
		]);
		expect(second.contexts).toHaveLength(1);
		expect(second.contexts[0]!.systemPrompt).toEqual([memoryExtractionPrompt]);
		expect(second.contexts[0]!.messages).toMatchObject([{ role: "user", content: userTurn("Sam works at Globex.") }]);
	});

	it("is dropped with no second request when none of the turn's entries is left on the committed branch", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const first = fakeSend(async () => {
			// The committed branch moves off every entry of the turn.
			manager.resetLeaf();
			throw stale();
		});
		const { state, requestSend } = startSession(manager, [first.send]);
		const sends = sendPointCompletion();
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(sends).not.toHaveBeenCalled();
		expect(first.contexts).toHaveLength(1);
		expect(warn).toHaveBeenCalledWith("Mnemopi: dropped a retained turn's fact extraction after a stale refusal", {
			cause: "none of the turn's user messages is on the committed branch",
		});
	});

	it("is dropped after a second stale refusal, with no third request", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		const firstReply = manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		manager.appendMessage(user("Ada lives in Paris."));
		const first = fakeSend(async () => {
			manager.branch(firstReply);
			throw stale();
		});
		const second = fakeSend(async () => {
			throw stale();
		});
		const { state, requestSend } = startSession(manager, [first.send, second.send]);
		const sends = sendPointCompletion();
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(2);
		expect(sends).not.toHaveBeenCalled();
		expect([first.contexts.length, second.contexts.length]).toEqual([1, 1]);
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: dropped a retained turn's fact extraction after a second stale refusal",
			expect.objectContaining({ cause: expect.stringContaining("refused") }),
		);
	});

	it("is refused, not sent without a ticket, when the session gave none at the turn end", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const { state, requestSend } = startSession(manager, [], () => {
			throw stale();
		});
		const sends = sendPointCompletion();
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(sends).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: refused a retained turn's fact extraction: it carries no session ticket",
			expect.objectContaining({ cause: expect.stringContaining("the session refused the request") }),
		);
	});

	it("keeps completeSimple's thinking-loop re-sampling under the turn's ticket", async () => {
		registerMockApi();
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const loop = { content: [{ type: "thinking", thinking: nearDuplicateLoop(12) }] satisfies MockContent[] };
		// Three stalls in a row: the completion over the side stream re-samples each completion up to three guarded
		// attempts, as `completeSimple` does, and the backend's own retry of a failed completion comes on top. The side
		// stream itself re-samples nothing, so a completion that only drained it would end the extraction at the third.
		const mock = createMockModel({
			provider: "openrouter",
			id: "google/gemini-3.5-flash",
			responses: [loop, loop, loop, { content: ["The user works at Globex"] }],
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const checked: SessionRequestTicket[] = [];
		const request = requestBuilder(ticket => checked.push(ticket))();
		const { state } = startSession(manager, [request], undefined, { model: mock });

		await endTurn(state);

		expect(mock.calls).toHaveLength(4);
		expect(mock.calls.map(call => call.context.messages[0]?.content)).toEqual(
			Array(4).fill(userTurn("Sam works at Globex.")),
		);
		expect(checked.length).toBeGreaterThanOrEqual(4);
		expect(new Set(checked)).toEqual(new Set([request.ticket]));
		expect(request.refusal()).toBeUndefined();
	});

	// The extraction passes the gates every side request passes: here the session tree's cost gate, wrapped around the
	// request's side stream as the SDK wraps it. At the cap nothing reaches the model; under it (the control), the
	// extraction is sent.
	it.each([
		{ name: "at the cost cap, nothing is sent", spent: 2, sent: 0 },
		{ name: "under the cost cap (control), it is sent", spent: 0, sent: 1 },
	])("passes the session side stream's cost gate: $name", async ({ spent, sent }) => {
		registerMockApi();
		const mock = createMockModel({
			provider: "openrouter",
			id: "google/gemini-3.5-flash",
			responses: [{ content: ["The user works at Globex"] }],
		});
		const gate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), spent, () => {});
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		// The session's sender puts its tickets' sends under the session's gates.
		const built = requestBuilder(undefined, { costGate: () => gate, settings: () => undefined })();
		const gated: Context[] = [];
		const request: SessionSend = {
			...built,
			streamFn: (streamModel, context, options) => {
				gated.push(context);
				return built.streamFn(streamModel, context, options);
			},
		};
		const sends = sendPointCompletion();
		const { state } = startSession(manager, [request], undefined, { model: mock });

		await endTurn(state);

		expect({ gated: gated.length > 0, sent: mock.calls.length, skipped: sends.mock.calls.length }).toEqual({
			gated: true,
			sent,
			skipped: 0,
		});
	});
});

/** One request Mnemopi put on its own endpoint, and whether it carried the retained turn's text. */
interface MemoryRequest {
	readonly path: string;
	readonly carriesTurn: boolean;
	/** How many times the sender had checked the turn's ticket when the request went out. */
	readonly checksBefore: number;
	/** The request's body. */
	readonly body: string;
}

/**
 * Records every request to Mnemopi's endpoint, and answers it as the endpoint does; a chat completion with
 * `chatStatus` when it is not 200.
 */
function recordMemoryRequests(turnText: string, checks: () => number, chatStatus = 200): MemoryRequest[] {
	const sent: MemoryRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.host !== MEMORY_HOST) return new Response(null, { status: 404 });
		const body = init?.body ? String(init.body) : "";
		sent.push({ path: url.pathname, carriesTurn: body.includes(turnText), checksBefore: checks(), body });
		if (url.pathname.endsWith("/embeddings")) {
			const { input: texts } = JSON.parse(body) as { input: string[] };
			return Response.json({ data: texts.map(() => ({ embedding: [1, 2, 3] })) });
		}
		if (chatStatus !== 200) return Response.json({ error: { message: "bad request" } }, { status: chatStatus });
		return Response.json({ choices: [{ message: { content: '{"facts": ["Sam works at Globex"]}' } }] });
	}) as typeof fetch);
	return sent;
}

/**
 * A turn of two user messages whose `mnemopi-extract` requests come from one request builder: the check of each ticket
 * in `staleTickets` refuses it as stale, and the first such refusal moves the committed branch back to the first
 * message's turn (a `/tree`), so a rebuild finds only "Sam works at Globex." on it.
 */
function twoTurnRetention(staleTickets: (built: number) => boolean) {
	const manager = SessionManager.inMemory();
	manager.appendMessage(user("Sam works at Globex."));
	const firstReply = manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
	manager.appendMessage(user("Ada lives in Paris."));
	manager.appendMessage({ ...reply("Noted too."), timestamp: Date.now() });
	const refusing = new Set<object>();
	let moved = false;
	const build = requestBuilder(ticket => {
		if (!refusing.has(ticket)) return;
		if (!moved) {
			moved = true;
			manager.branch(firstReply);
		}
		throw stale();
	});
	const requests = [build(), build()];
	requests.forEach((request, index) => {
		if (staleTickets(index + 1)) refusing.add(request.ticket);
	});
	return { manager, requests };
}

/** The chat completions in `sent` that carry `text`. */
function chatsWith(sent: MemoryRequest[], text: string): MemoryRequest[] {
	return sent.filter(entry => entry.path.endsWith("/chat/completions") && entry.body.includes(text));
}

describe("a retained turn's requests Mnemopi sends itself (llmMode: remote)", () => {
	it("send over the turn's text only after the memory's hold checked the turn's ticket", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const checked: SessionRequestTicket[] = [];
		const request = requestBuilder(ticket => checked.push(ticket))();
		const sent = recordMemoryRequests("Sam works at Globex.", () => checked.length);
		const { state, requestSend } = startSession(manager, [request], undefined, { remote: true });

		await endTurn(state);

		expect(requestSend.mock.calls).toEqual([["mnemopi-extract"]]);
		const turnRequests = sent.filter(entry => entry.carriesTurn);
		expect(new Set(turnRequests.map(entry => entry.path))).toEqual(
			new Set(["/v1/chat/completions", "/v1/embeddings"]),
		);
		expect(turnRequests.every(entry => entry.checksBefore > 0)).toBe(true);
		expect(new Set(checked)).toEqual(new Set([request.ticket]));
	});

	it("send nothing over the turn's text once a transition made the turn's ticket stale", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		let checks = 0;
		const request = requestBuilder(() => {
			checks++;
			throw stale();
		})();
		const sent = recordMemoryRequests("Sam works at Globex.", () => checks);
		const { state } = startSession(manager, [request], undefined, { remote: true });
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(checks).toBeGreaterThan(0);
		expect(sent.filter(entry => entry.carriesTurn)).toEqual([]);
		expect(request.refusal()).toBeInstanceOf(StaleRequestError);
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: refused a retained turn's request on Mnemopi's own transport; nothing was sent",
			expect.objectContaining({ cause: expect.stringContaining("refused") }),
		);
	});

	it("send nothing over the turn's text when the session gave the turn no ticket", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const sent = recordMemoryRequests("Sam works at Globex.", () => 0);
		const { state, requestSend } = startSession(
			manager,
			[],
			() => {
				throw stale();
			},
			{ remote: true },
		);
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(sent.filter(entry => entry.carriesTurn)).toEqual([]);
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: refused a retained turn's request on Mnemopi's own transport; nothing was sent",
			expect.objectContaining({ cause: expect.stringContaining("without a session ticket") }),
		);
	});

	it("after a stale refusal, sends the turn's entries still on the committed branch once more under a new ticket", async () => {
		const { manager, requests } = twoTurnRetention(built => built === 1);
		const sent = recordMemoryRequests("Sam works at Globex.", () => 0);
		const { state, requestSend } = startSession(manager, [...requests], undefined, { remote: true });
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect({
			builds: requestSend.mock.calls,
			rebuilt: chatsWith(sent, "Sam works at Globex.").length,
			staleText: chatsWith(sent, "Ada lives in Paris.").length,
			refusals: requests.map(request => request.refusal() instanceof StaleRequestError),
		}).toEqual({
			builds: [["mnemopi-extract"], ["mnemopi-extract"]],
			rebuilt: 1,
			staleText: 0,
			refusals: [true, false],
		});
		expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("extracting it locally"), expect.anything());
	});

	it("falls back to the local extraction, logged with the reason, when the rebuilt request fails otherwise", async () => {
		const { manager, requests } = twoTurnRetention(built => built === 1);
		const sent = recordMemoryRequests("Sam works at Globex.", () => 0, 400);
		const { state, requestSend } = startSession(manager, [...requests], undefined, { remote: true });
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(2);
		expect(chatsWith(sent, "Sam works at Globex.")).toHaveLength(1);
		expect(chatsWith(sent, "Ada lives in Paris.")).toEqual([]);
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: a retained turn's rebuilt remote fact extraction failed; extracting it locally",
			{ cause: expect.stringContaining("bad request") },
		);
	});

	it("is dropped after a second stale refusal, with no third request and no local fallback", async () => {
		const { manager, requests } = twoTurnRetention(() => true);
		const sent = recordMemoryRequests("Sam works at Globex.", () => 0);
		const { state, requestSend } = startSession(manager, [...requests], undefined, { remote: true });
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(2);
		expect(chatsWith(sent, "Sam works at Globex.")).toEqual([]);
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: dropped a retained turn's remote fact extraction after a second stale refusal",
			{ cause: expect.stringContaining("refused") },
		);
		expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("extracting it locally"), expect.anything());
	});
});

/** A session side stream whose core is the send point's stream with `ticket`, as the session's ends in it. */
function atSendPoint(ticket: providerSend.NoConversationTicket): StreamFn {
	return (streamModel, context, options) => providerSend.sendStream(streamModel, context, options, ticket);
}

describe("a Mnemopi request that is not a retained turn's extraction", () => {
	it("sends a consolidation on the session's side stream with the mnemopi-consolidation no-conversation ticket", async () => {
		const sends = sendPointCompletion();
		const contexts: Context[] = [];
		const tickets: providerSend.NoConversationTicket[] = [];
		const sideStream = (ticket: providerSend.NoConversationTicket): StreamFn => {
			tickets.push(ticket);
			return (_model, context) => {
				contexts.push(context);
				const stream = new AssistantMessageEventStream();
				stream.end(reply("A summary."));
				return stream;
			};
		};
		const complete = createMemoryCompletion(
			[{ model, explicit: true }],
			registry,
			"consolidation-session",
			{},
			sideStream,
		);

		expect(await complete("Summarize these memories:\n- Sam works at Globex.", { maxTokens: 64 })).toBe("A summary.");

		expect(sends).not.toHaveBeenCalled();
		expect(tickets).toEqual([providerSend.noConversation("mnemopi-consolidation")]);
		expect(tickets[0]).toBe(providerSend.noConversation("mnemopi-consolidation"));
		expect(contexts).toHaveLength(1);
		expect(contexts[0]!.systemPrompt).toBeUndefined();
		expect(contexts[0]!.messages).toMatchObject([
			{ role: "user", content: "Summarize these memories:\n- Sam works at Globex." },
		]);
	});

	// A consolidation passes the gates every side request passes: here the session tree's cost gate, wrapped around the
	// session's side stream as the SDK wraps it. At the cap nothing reaches the model; under it (the control), the
	// consolidation is sent.
	it.each([
		{ name: "at the cost cap, nothing is sent", spent: 2, sent: 0, text: null },
		{ name: "under the cost cap (control), it is sent", spent: 0, sent: 1, text: "A summary." },
	])("passes the session side stream's cost gate: $name", async ({ spent, sent, text }) => {
		registerMockApi();
		const mock = createMockModel({
			provider: "openrouter",
			id: "google/gemini-3.5-flash",
			responses: [{ content: ["A summary."] }],
		});
		const gate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), spent, () => {});
		const tickets = new Set<providerSend.NoConversationTicket>();
		const sends = sendPointCompletion();
		const sideStream = (ticket: providerSend.NoConversationTicket) => {
			tickets.add(ticket);
			const send = atSendPoint(ticket);
			// The session's side stream runs its sends under the session's gates.
			return ((streamModel, context, options) =>
				providerSend.withSendGates({ costGate: () => gate, settings: () => undefined }, () =>
					send(streamModel, context, options),
				)) satisfies StreamFn;
		};
		const complete = createMemoryCompletion(
			[{ model: mock, explicit: true }],
			registry,
			"consolidation-session",
			{},
			sideStream,
		);

		const result = await complete("Summarize these memories:\n- Sam works at Globex.", { maxTokens: 64 });

		expect({ result, sent: mock.calls.length, skipped: sends.mock.calls.length, tickets: [...tickets] }).toEqual({
			result: text,
			sent,
			skipped: 0,
			tickets: [providerSend.noConversation("mnemopi-consolidation")],
		});
	});
});

/**
 * A degenerate near-duplicate reasoning loop: the same paragraph intent with cosmetic wording drift, blank-line
 * separated (the gemini-3.5-flash shape the loop guard stops; `packages/ai/test/thinking-loop.test.ts`).
 */
function nearDuplicateLoop(paragraphs: number): string {
	const variants = [
		"I am now verifying the test module to guarantee there are no compile errors and the code is completely safe.",
		"I am now verifying the test module once more to ensure there are no compile errors and the code stays completely safe.",
		"I am now re-verifying the test module to confirm there are no compile errors and the code remains completely safe.",
	];
	const out: string[] = [];
	for (let i = 0; i < paragraphs; i++) {
		out.push(`**Confirming Safety ${i}**\n\n${variants[i % variants.length]}`);
	}
	return out.join("\n\n\n");
}

// The managed (`llmMode: smol`) extraction's local fallback after a stale refusal. With no transition it reads the turn
// (control). After a move it reads only the rebuilt input; after a drop (no entry left, or a second stale refusal) it
// stores nothing.
describe("facts after managed extraction refuses a stale ticket", () => {
	it.each(["no transition", "all removed", "second stale", "rebuilt no output"] as const)(
		"uses only the committed branch: %s",
		async mode => {
			const manager = SessionManager.inMemory();
			manager.appendMessage(user("I work at Bronze Atelier."));
			const root = manager.appendMessage({ ...reply("Understood."), timestamp: Date.now() });
			manager.appendMessage(user("I live in Violet Junction."));
			manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
			const first = fakeSend(async () => {
				if (mode === "no transition") return reply("");
				if (mode === "all removed") manager.resetLeaf();
				else manager.branch(root);
				throw stale();
			});
			const second = fakeSend(async () => {
				if (mode === "second stale") throw stale();
				return reply("");
			});
			const { state, requestSend } = startSession(manager, [first.send, second.send]);
			await endTurn(state);
			const facts = state.memory.db
				.query<{ value: string }, []>(
					"SELECT value FROM memoria_facts WHERE value LIKE '%Violet Junction%' OR value LIKE '%Bronze Atelier%' ORDER BY value",
				)
				.all()
				.map(row => row.value);
			expect(requestSend).toHaveBeenCalledTimes(mode === "no transition" || mode === "all removed" ? 1 : 2);
			expect(facts).toEqual(
				mode === "no transition"
					? ["The user lives in Violet Junction", "The user works at Bronze Atelier"]
					: mode === "rebuilt no output"
						? ["The user works at Bronze Atelier"]
						: [],
			);
		},
	);
});
