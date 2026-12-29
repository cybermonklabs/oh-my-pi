/**
 * A Mnemopi recall builds its query from the conversation (a prompt's latest turns, the turn a run starts on, the
 * messages a compaction summarizes), and the query's embedding goes to Mnemopi's own endpoint, so it carries
 * conversation text. The recall takes the session's `mnemopi-recall` ticket before it reads the conversation, and the
 * memory's dispatch hold checks it as the last step before the embedding leaves. When the branch moves after the query
 * was built, the embedding is refused with nothing sent, the results are dropped, and the query is built again once
 * from the committed branch; a second stale refusal drops the recall. A compaction's recall, whose messages are fixed,
 * is dropped at the first. A recall whose banks live on another thread checks the ticket before its query crosses.
 *
 * The session's request builder here issues real tickets from a `SessionSender` whose check refuses a ticket built
 * before the branch selection moved, as `AgentSession`'s check does.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	type MnemopiSessionStateApi,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import * as providerSend from "@oh-my-pi/pi-coding-agent/session/provider-send";
import type { SessionSend } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { type SessionRequestPath, StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const model = getBundledModel("anthropic", "claude-sonnet-4-6")!;

/** The host of Mnemopi's own embedding endpoint. */
const MEMORY_HOST = "memory.test";

/** Text that only the branch the session leaves holds. */
const ABANDONED = "Violet Junction";

const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const state of states.splice(0)) await state.dispose({ consolidate: false });
	for (const dir of dirs.splice(0)) await dir.remove();
});

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function reply(text: string): AssistantMessage {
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

/** Two turns on `manager`: `first` and its reply, then `second` and its reply; the first turn's entries. */
function twoTurns(manager: SessionManager, first: string, second: string): { firstUser: string; firstReply: string } {
	const firstUser = manager.appendMessage(user(first));
	const firstReply = manager.appendMessage(reply("Ready."));
	manager.appendMessage(user(second));
	manager.appendMessage(reply("Understood."));
	return { firstUser, firstReply };
}

/** A session's request builder, and how many ticket checks its sender ran. */
interface RequestBuilder {
	build(path: SessionRequestPath): SessionSend;
	checks(): number;
}

/**
 * The session's request builder over `manager`: each request gets a ticket bound to the branch selection it was
 * built on, and the sender's check, which runs at each send, refuses it as stale once the selection moved.
 */
function requestBuilder(manager: SessionManager): RequestBuilder {
	let checks = 0;
	const sender = new providerSend.SessionSender(ticket => {
		checks++;
		if (ticket.branchVersion !== manager.getBranchSelectionVersion()) {
			throw new StaleRequestError(
				`A "${ticket.path}" request was refused: the session moved to another branch after it was built`,
				ticket.path,
			);
		}
	});
	return {
		build: path => {
			const ticket = sender.issue(path, {
				staleMarks: 0,
				generation: 0,
				leafId: manager.getLeafId(),
				branchVersion: manager.getBranchSelectionVersion(),
			});
			return {
				path,
				messages: [],
				ticket,
				streamFn: (streamModel, context, options) => providerSend.sendStream(streamModel, context, options, ticket),
				completeImpl: async (streamModel, context, options) =>
					providerSend.sendStream(streamModel, context, options, ticket).result(),
				hold: (signal, next) => providerSend.sendHold(ticket, signal, next),
				refusal: () => providerSend.refusalOf(ticket),
			};
		},
		checks: () => checks,
	};
}

/** A Mnemopi state over `manager` that recalls with a remote embedding model on {@link MEMORY_HOST}. */
function startState(manager: SessionManager, aliasOf?: MnemopiSessionStateApi) {
	const dir = TempDir.createSync("@mnemopi-recall-ticket-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": false,
		"mnemopi.embeddingModel": "openai/text-embedding-3-small",
		"mnemopi.embeddingApiUrl": `http://${MEMORY_HOST}/v1`,
		"mnemopi.embeddingApiKey": "fake",
		"mnemopi.llmMode": "none",
		"mnemopi.proactiveLinking": false,
		"mnemopi.autoRetain": false,
		"mnemopi.autoRecall": true,
	});
	const builder = requestBuilder(manager);
	const session = {
		sessionId: manager.getSessionId(),
		settings,
		sessionManager: manager,
		requestSend: vi.fn((path: SessionRequestPath) => builder.build(path)),
	};
	const config = loadMnemopiConfig(settings, dir.path());
	const state = new MnemopiSessionState({ sessionId: session.sessionId, config, session: session as never, aliasOf });
	// An alias of a parent on another thread holds no banks to close.
	if (!aliasOf) states.push(state);
	return { state, requestSend: session.requestSend, checks: () => builder.checks() };
}

/** One embedding request Mnemopi put on its endpoint. */
interface EmbeddingRequest {
	readonly body: string;
	/** How many ticket checks the sender had run when the request went out. */
	readonly checksBefore: number;
}

/** Records every embedding request to {@link MEMORY_HOST}, and answers it as the endpoint does. */
function recordEmbeddings(checks: () => number = () => 0): EmbeddingRequest[] {
	const sent: EmbeddingRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.host !== MEMORY_HOST || !url.pathname.endsWith("/embeddings")) return new Response(null, { status: 404 });
		const body = init?.body ? String(init.body) : "";
		sent.push({ body, checksBefore: checks() });
		const { input: texts } = JSON.parse(body) as { input: string[] };
		return Response.json({ data: texts.map(() => ({ embedding: [1, 2, 3] })) });
	}) as typeof fetch);
	return sent;
}

/** Runs `move` as each recall of `state` starts on its query (built by then), then the recall; the queries. */
function moveAtRecall(state: MnemopiSessionState, move: (call: number) => void): string[] {
	const queries: string[] = [];
	const collect = state.collectScopedRecallResults.bind(state);
	vi.spyOn(state, "collectScopedRecallResults").mockImplementation((query, signal) => {
		queries.push(query);
		move(queries.length);
		return collect(query, signal);
	});
	return queries;
}

/** The embedding requests of `sent` whose body carries `text`. */
function carrying(sent: readonly EmbeddingRequest[], text: string): EmbeddingRequest[] {
	return sent.filter(request => request.body.includes(text));
}

// The query embedding cache is process-wide: every row recalls over text of its own.
describe("a Mnemopi prompt recall's query embedding", () => {
	it("is sent once with the conversation's text when the branch does not move (control)", async () => {
		const manager = SessionManager.inMemory();
		twoTurns(manager, "Start the amber release checklist.", `${ABANDONED} is the old amber location.`);
		const { state } = startState(manager);
		const sent = recordEmbeddings();
		const latest = "Review the amber release checklist before publishing";

		await state.beforeAgentStartPrompt(latest, undefined, block => block);

		const queries = carrying(sent, latest);
		expect({ queries: queries.length, abandoned: carrying(queries, ABANDONED).length }).toEqual({
			queries: 1,
			abandoned: 1,
		});
	});

	it("takes one mnemopi-recall ticket, which the memory's hold checks before the embedding leaves", async () => {
		const manager = SessionManager.inMemory();
		twoTurns(manager, "Start the beige release checklist.", `${ABANDONED} is the old beige location.`);
		const { state, requestSend, checks } = startState(manager);
		const sent = recordEmbeddings(checks);
		const latest = "Review the beige release checklist before publishing";

		await state.beforeAgentStartPrompt(latest, undefined, block => block);

		expect({
			builds: requestSend.mock.calls,
			checkedBeforeSend: carrying(sent, latest).map(query => query.checksBefore > 0),
		}).toEqual({ builds: [["mnemopi-recall"]], checkedBeforeSend: [true] });
	});

	it("after a branch move, sends nothing from the abandoned branch and sends the rebuilt query once", async () => {
		const manager = SessionManager.inMemory();
		const { firstReply } = twoTurns(
			manager,
			"Start the coral release checklist.",
			`${ABANDONED} is the old coral location.`,
		);
		const { state, requestSend } = startState(manager);
		const sent = recordEmbeddings();
		const built = moveAtRecall(state, call => {
			if (call === 1) manager.branch(firstReply);
		});
		const latest = "Review the coral release checklist before publishing";

		await state.beforeAgentStartPrompt(latest, undefined, block => block);

		const queries = carrying(sent, latest);
		expect({
			prepared: built.map(query => query.includes(ABANDONED)),
			builds: requestSend.mock.calls,
			queries: queries.length,
			abandoned: carrying(queries, ABANDONED).length,
			rebuiltFromBranch: queries.map(query => query.body.includes("Start the coral release checklist.")),
		}).toEqual({
			prepared: [true, false],
			builds: [["mnemopi-recall"], ["mnemopi-recall"]],
			queries: 1,
			abandoned: 0,
			rebuiltFromBranch: [true],
		});
	});

	// The memory matches the abandoned branch's query. With no move it is injected (control); after a second stale
	// refusal nothing is injected, nothing is sent, and the drop is logged.
	it.each([
		{ name: "no move (control): the memory is injected", moves: false },
		{ name: "a move at each build: the recall is dropped", moves: true },
	])("injects nothing drawn from the abandoned branch: $name", async ({ moves }) => {
		const manager = SessionManager.inMemory();
		const tag = moves ? "dusk" : "dawn";
		const { firstUser, firstReply } = twoTurns(
			manager,
			`Start the ${tag} release checklist.`,
			`${ABANDONED} is the old ${tag} location.`,
		);
		const { state, requestSend } = startState(manager);
		const sent = recordEmbeddings();
		state.rememberScoped(`${ABANDONED} ${tag} archive keys are in the blue drawer.`, {
			source: "test",
			scope: "bank",
			extract: false,
		});
		moveAtRecall(state, call => {
			if (moves) manager.branch(call === 1 ? firstReply : firstUser);
		});
		const warn = vi.spyOn(logger, "warn");
		const latest = `Review the ${tag} release checklist before publishing`;

		const preparation = await state.beforeAgentStartPrompt(latest, undefined, block => block);

		if (!moves) {
			expect(preparation?.context).toContain("blue drawer");
			return;
		}
		expect({
			context: preparation?.context,
			builds: requestSend.mock.calls.length,
			queries: carrying(sent, latest).length,
		}).toEqual({ context: undefined, builds: 2, queries: 0 });
		expect(warn).toHaveBeenCalledWith("Mnemopi: dropped a recall after a second stale refusal", {
			operation: "prompt recall",
			cause: expect.stringContaining("moved to another branch"),
		});
	});
});

describe("a Mnemopi agent-start recall's query embedding", () => {
	it.each([
		{ name: "no move (control): sent once with the conversation's text", moved: false },
		{ name: "after a branch move: nothing from the abandoned branch, the rebuilt query once", moved: true },
	])("$name", async ({ moved }) => {
		const manager = SessionManager.inMemory();
		const tag = moved ? "fern" : "gold";
		const { firstReply } = twoTurns(
			manager,
			`Start the ${tag} release checklist.`,
			`${ABANDONED} is the old ${tag} location.`,
		);
		const { state } = startState(manager);
		const sent = recordEmbeddings();
		moveAtRecall(state, call => {
			if (moved && call === 1) manager.branch(firstReply);
		});

		await state.maybeRecallOnAgentStart();

		const queries = carrying(sent, tag);
		expect({ queries: queries.length, abandoned: carrying(queries, ABANDONED).length }).toEqual({
			queries: 1,
			abandoned: moved ? 0 : 1,
		});
	});
});

describe("a Mnemopi compaction recall's query embedding", () => {
	it.each([
		{ name: "no move (control): sent once with the compaction's text", moved: false },
		{ name: "after a branch move: nothing sent, the recall dropped", moved: true },
	])("$name", async ({ moved }) => {
		const manager = SessionManager.inMemory();
		const tag = moved ? "harbor" : "island";
		const { firstReply } = twoTurns(
			manager,
			`Start the ${tag} release checklist.`,
			`${ABANDONED} is the old ${tag} location.`,
		);
		const { state, requestSend } = startState(manager);
		const sent = recordEmbeddings();
		moveAtRecall(state, call => {
			if (moved && call === 1) manager.branch(firstReply);
		});
		const warn = vi.spyOn(logger, "warn");
		const summarized = [
			user(`Start the ${tag} release checklist.`),
			user(`${ABANDONED} is the old ${tag} location.`),
		];

		const recalled = await state.recallForCompaction(summarized);

		expect({ recalled, builds: requestSend.mock.calls.length, queries: carrying(sent, tag).length }).toEqual({
			recalled: undefined,
			builds: 1,
			queries: moved ? 0 : 1,
		});
		if (moved) {
			expect(warn).toHaveBeenCalledWith("Mnemopi: dropped a recall after a stale refusal", {
				operation: "compaction recall",
				cause: expect.stringContaining("moved to another branch"),
			});
		}
	});
});

describe("a Mnemopi recall of an alias whose parent's banks live on another thread", () => {
	it.each([
		{ name: "no move (control): the parent gets the query once", moved: false },
		{ name: "after a branch move: the abandoned query never crosses, the rebuilt one does once", moved: true },
	])("$name", async ({ moved }) => {
		const manager = SessionManager.inMemory();
		const { firstReply } = twoTurns(
			manager,
			"Start the jade release checklist.",
			`${ABANDONED} is the old jade location.`,
		);
		const crossed: string[] = [];
		const parent = {
			collectScopedRecallResults: async (query: string) => {
				crossed.push(query);
				return [];
			},
		} as unknown as MnemopiSessionStateApi;
		const { state } = startState(manager, parent);
		moveAtRecall(state, call => {
			if (moved && call === 1) manager.branch(firstReply);
		});
		const latest = "Review the jade release checklist before publishing";

		await state.beforeAgentStartPrompt(latest, undefined, block => block);

		expect({
			crossed: crossed.length,
			abandoned: crossed.filter(query => query.includes(ABANDONED)).length,
		}).toEqual({ crossed: 1, abandoned: moved ? 0 : 1 });
	});
});
