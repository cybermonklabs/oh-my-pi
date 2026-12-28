/**
 * Mnemopi's fact extraction over a turn's retained transcript carries conversation text, so it sends with the session's
 * `mnemopi-extract` ticket, taken when the turn end requests the retention. A stale refusal builds it again from the
 * turn's entries still on the committed branch and sends it once more; with none left, or after a second refusal, it is
 * dropped. An extraction of a retained transcript without a ticket is refused, never sent without one. Every other
 * Mnemopi request (consolidation) carries no conversation text and sends with the `mnemopi-consolidation` ticket.
 *
 * The retention runs Mnemopi's real store, so the ticket reaches the backend's completion through the store's
 * background extraction task (`scheduleFactExtraction`), as it does in a session.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryCompletion } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore, MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import * as providerSend from "@oh-my-pi/pi-coding-agent/session/provider-send";
import type { SessionSend } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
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

/** A session request whose sends answer with `answer`; a stale refusal it throws is its `refusal()`, as the sender records it. */
function fakeSend(answer: () => Promise<AssistantMessage>): { send: SessionSend; contexts: Context[] } {
	const contexts: Context[] = [];
	let refused: StaleRequestError | undefined;
	const send = {
		path: "mnemopi-extract",
		messages: [],
		ticket: { path: "mnemopi-extract" },
		completeImpl: async (_model: unknown, context: Context) => {
			contexts.push(context);
			try {
				return await answer();
			} catch (error) {
				if (error instanceof StaleRequestError) refused = error;
				throw error;
			}
		},
		refusal: () => refused,
	} as unknown as SessionSend;
	return { send, contexts };
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/** A session over `manager` with Mnemopi retaining every turn; its `requestSend` hands out `sends` in order. */
function startSession(
	manager: SessionManager,
	sends: SessionSend[],
	requestSend: (path: string) => SessionSend = path => {
		const next = sends.shift();
		if (!next) throw new Error(`no request left for ${path}`);
		return next;
	},
) {
	const dir = TempDir.createSync("@mnemopi-extract-ticket-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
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
	// The memory store reads its completion from the config when the state opens it.
	const config = {
		...loaded,
		providerOptions: {
			...loaded.providerOptions,
			llm: createMemoryCompletion([{ model, explicit: true }], registry, session.sessionId, {}),
		},
	};
	const state = new MnemopiSessionState({ sessionId: session.sessionId, config, session: session as never });
	states.push(state);
	return { state, requestSend: session.requestSend };
}

/** What the session does at a turn end, and the extraction it starts, run to the end. */
async function endTurn(state: MnemopiSessionState): Promise<void> {
	await state.maybeRetainOnAgentEnd([]);
	await state.memory.flushExtractions();
}

/** The no-conversation send point, which a retained turn's extraction must never reach. */
function watchNoConversationSends() {
	return vi.spyOn(providerSend, "sendComplete").mockImplementation(async () => {
		throw new Error("a retained turn's extraction reached the no-conversation send");
	});
}

describe("a retained turn's Mnemopi fact extraction", () => {
	it("sends with the mnemopi-extract ticket the session gave at the turn end", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("Sam works at Globex."));
		manager.appendMessage({ ...reply("Noted."), timestamp: Date.now() });
		const first = fakeSend(async () => reply());
		const { state, requestSend } = startSession(manager, [first.send]);
		const noConversation = watchNoConversationSends();

		await endTurn(state);

		expect(requestSend.mock.calls).toEqual([["mnemopi-extract"]]);
		expect(first.contexts).toHaveLength(1);
		expect(first.contexts[0]!.systemPrompt).toEqual([memoryExtractionPrompt]);
		expect(first.contexts[0]!.messages).toMatchObject([{ role: "user", content: userTurn("Sam works at Globex.") }]);
		expect(noConversation).not.toHaveBeenCalled();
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
		const noConversation = watchNoConversationSends();

		await endTurn(state);

		expect(requestSend.mock.calls).toEqual([["mnemopi-extract"], ["mnemopi-extract"]]);
		expect(first.contexts.map(context => context.messages[0]?.content)).toEqual([
			`${userTurn("Sam works at Globex.")}\n\n${userTurn("Ada lives in Paris.")}`,
		]);
		expect(second.contexts).toHaveLength(1);
		expect(second.contexts[0]!.systemPrompt).toEqual([memoryExtractionPrompt]);
		expect(second.contexts[0]!.messages).toMatchObject([{ role: "user", content: userTurn("Sam works at Globex.") }]);
		expect(noConversation).not.toHaveBeenCalled();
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
		const noConversation = watchNoConversationSends();
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(first.contexts).toHaveLength(1);
		expect(noConversation).not.toHaveBeenCalled();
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
		const noConversation = watchNoConversationSends();
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(2);
		expect([first.contexts.length, second.contexts.length]).toEqual([1, 1]);
		expect(noConversation).not.toHaveBeenCalled();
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
		const noConversation = watchNoConversationSends();
		const warn = vi.spyOn(logger, "warn");

		await endTurn(state);

		expect(requestSend).toHaveBeenCalledTimes(1);
		expect(noConversation).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			"Mnemopi: refused a retained turn's fact extraction: it carries no session ticket",
			expect.objectContaining({ cause: expect.stringContaining("the session refused the request") }),
		);
	});
});

describe("a Mnemopi request that is not a retained turn's extraction", () => {
	it("sends a consolidation with the mnemopi-consolidation no-conversation ticket", async () => {
		const sendComplete = vi.spyOn(providerSend, "sendComplete").mockImplementation(async () => reply("A summary."));
		const complete = createMemoryCompletion([{ model, explicit: true }], registry, "consolidation-session", {});

		expect(await complete("Summarize these memories:\n- Sam works at Globex.", { maxTokens: 64 })).toBe("A summary.");

		expect(sendComplete).toHaveBeenCalledTimes(1);
		expect(sendComplete.mock.calls[0]![3]).toBe(providerSend.noConversation("mnemopi-consolidation"));
		const context = sendComplete.mock.calls[0]![1];
		expect(context.systemPrompt).toBeUndefined();
		expect(context.messages).toMatchObject([
			{ role: "user", content: "Summarize these memories:\n- Sam works at Globex." },
		]);
	});
});
