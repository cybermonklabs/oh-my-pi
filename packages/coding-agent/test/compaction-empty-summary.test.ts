/**
 * Contract: a model that answers a compaction with nothing takes nothing from the conversation. The compaction asks
 * again, on the next model too, and when no answer has text it fails and leaves the session as it was. A branch
 * summary asks its model again and then fails the same way; it asks no next model.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockHandler, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const CREDENTIAL = "scripted-test-key";

interface ScriptedSession {
	session: AgentSession;
	sessionManager: SessionManager;
	backend: MockModel;
	modelRegistry: ModelRegistry;
	/** The model of the side request (a summary) sent last, as `provider/id`. */
	sideModel: () => string | undefined;
	cleanup: () => Promise<void>;
}

/** A stored session whose turns and side requests (summaries) all go to pi-ai's mock provider: no key, no network. */
async function createTestSession(options: {
	settingsOverrides: Record<string, unknown>;
	reply: MockHandler;
}): Promise<ScriptedSession> {
	const tempDir = path.join(os.tmpdir(), `omp-test-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("The bundled catalog has no anthropic/claude-sonnet-4-5");
	const backend = createMockModel({ handler: options.reply });
	const agent = new Agent({
		getApiKey: () => CREDENTIAL,
		streamFn: backend.stream,
		initialState: { model, systemPrompt: ["You are a helpful assistant. Be extremely concise."], tools: [] },
	});
	const sessionManager = SessionManager.create(
		tempDir,
		SessionManager.getDefaultSessionDir(tempDir, path.join(tempDir, "agent")),
	);
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", CREDENTIAL);
	let sideModel: string | undefined;
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { cacheDbPath: ":memory:" });
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "spelling.autocomplete": "off", ...options.settingsOverrides }),
		modelRegistry,
		sideStreamFn: (requestModel, context, streamOptions) => {
			sideModel = `${requestModel.provider}/${requestModel.id}`;
			return backend.stream(requestModel, context, streamOptions);
		},
	});
	// Must subscribe to enable session persistence
	session.subscribe(() => {});
	return {
		session,
		sessionManager,
		backend,
		modelRegistry,
		sideModel: () => sideModel,
		cleanup: async () => {
			await session.dispose();
			authStorage.close();
			fs.rmSync(tempDir, { recursive: true, force: true });
		},
	};
}

/** Every text a request's messages carry, oldest first, one string per message. */
function requestTexts(context: Context): string[] {
	return context.messages.map(message =>
		typeof message.content === "string"
			? message.content
			: message.content.map(block => ("text" in block ? block.text : "")).join(""),
	);
}

const EMPTY: MockResponse = { content: ["  \n"] };
const SESSION_MODEL = "anthropic/claude-sonnet-4-5";
/** Nothing from the session's model, a summary from any other. */
const NEXT_MODEL_ONLY = (model: string | undefined): MockResponse =>
	model === SESSION_MODEL ? EMPTY : { content: ["the next model's summary"] };
/** A manual compaction and a branch summary wait between their tries, on each model they ask. */
const WALK_TIMEOUT_MS = 30_000;
/** Two summaries (the history, the start of the last turn), each tried three times (`retry.maxRetries` is 2). */
const MOST_ASKED_OF_ONE_MODEL = 6;
const TOPICS = ["first", "second", "third"];
/** Long enough that a summary saves context, and that the last turn is kept whole. */
const ask = (topic: string) => `${topic} question ${"filler ".repeat(400)}`;

let ctx: ScriptedSession | undefined;

afterEach(async () => {
	await ctx?.cleanup();
	ctx = undefined;
});

const isSummaryRequest = (context: Context) => requestTexts(context).at(-1)?.includes("<conversation>") === true;

/** A stored session with three answered prompts, whose nth summary request gets the nth of `summaries`, later ones the last. */
function converse(...summaries: MockResponse[]) {
	let asked = 0;
	return converseWith(() => summaries[Math.min(++asked, summaries.length) - 1]);
}

/**
 * A stored session with three answered prompts, whose summary requests `summary` answers, given the model asked.
 * `settings` adds to the test's settings.
 */
async function converseWith(
	summary: (model: string | undefined) => MockResponse,
	settings: Record<string, unknown> = {},
) {
	let sideModel: () => string | undefined = () => undefined;
	/** The model of each summary request, in order. */
	const asked: (string | undefined)[] = [];
	const created = await createTestSession({
		settingsOverrides: {
			"compaction.keepRecentTokens": 200,
			"compaction.methodOrder": ["soft"],
			"compaction.idleMethodOrder": ["soft"],
			"compaction.autoContinue": false,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 1,
			...settings,
		},
		reply: context => {
			if (isSummaryRequest(context)) {
				const model = sideModel();
				asked.push(model);
				return summary(model);
			}
			const topic = requestTexts(context).at(-1)?.split(" ", 1)[0];
			return { content: [`${topic} answer`], usage: { input: 100, output: 10 } };
		},
	});
	ctx = created;
	sideModel = created.sideModel;
	const { session, sessionManager, backend, modelRegistry } = created;
	for (const topic of TOPICS) await session.prompt(ask(topic));
	await session.waitForIdle();
	const file = session.sessionFile;
	if (!file) throw new Error("Expected a stored session");
	const stored = async () => {
		await sessionManager.flush();
		return Bun.file(file).text();
	};
	const before = { file: await stored(), messages: JSON.stringify(session.agent.state.messages) };
	return {
		session,
		sessionManager,
		modelRegistry,
		summaryRequests: () => backend.calls.filter(call => isSummaryRequest(call.context)).length,
		summaryModels: () => [...asked],
		/** The stored and the live conversation are what they were, and the next prompt still sends all of it. */
		async expectUntouched() {
			expect(JSON.stringify(session.agent.state.messages)).toBe(before.messages);
			const after = await stored();
			expect(after.startsWith(before.file)).toBe(true);
			// Each try is billed, so its spend is the only thing the session gained.
			const added = after.slice(before.file.length).split("\n").filter(Boolean);
			expect(new Set(added.map(line => JSON.parse(line).type))).toEqual(new Set(["model_usage"]));
			await session.prompt(ask("next"));
			const sent = requestTexts(backend.calls.at(-1)!.context).join("\n");
			const history = TOPICS.flatMap(topic => [ask(topic), `${topic} answer`]);
			for (const text of [...history, ask("next")]) expect(sent).toContain(text);
		},
	};
}

/**
 * Stands in for the key lookups of `model`, by default of the first model other than the session's that is looked up,
 * once the session's model was asked for a summary: the lookups of the next model a walk tries. With
 * `beforeAnySummary`, it stands in from the first lookup on. Every other lookup is the registry's own. Returns the
 * model whose lookups it replaced.
 */
function onNextModelKey(
	conversation: { modelRegistry: ModelRegistry; summaryModels: () => (string | undefined)[] },
	lookup: (options?: { signal?: AbortSignal }) => Promise<string | undefined>,
	{ model, beforeAnySummary = false }: { model?: string; beforeAnySummary?: boolean } = {},
): () => string | undefined {
	const { modelRegistry, summaryModels } = conversation;
	const own = modelRegistry.getApiKey.bind(modelRegistry);
	let replaced: string | undefined;
	vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (candidate, sessionId, options) => {
		const id = `${candidate.provider}/${candidate.id}`;
		const asked = beforeAnySummary || summaryModels().includes(SESSION_MODEL);
		if (id !== (model ?? replaced ?? id) || id === SESSION_MODEL || !asked) {
			return own(candidate, sessionId, options);
		}
		replaced = id;
		return lookup(options);
	});
	return () => replaced;
}

/** A key command that does not stop for a cancel: it cancels `session`'s compaction, and the lookup never ends. */
const cancelledLookup = (session: AgentSession) => () => {
	session.abortCompaction();
	return new Promise<string | undefined>(() => {});
};

/** A lookup for a session whose OAuth accounts cannot serve the provider. */
const restrictedKey = async (): Promise<string | undefined> => {
	throw new AIError.MissingApiKeyError("anthropic");
};
/**
 * A model role puts this model right after the session's in a compaction's list, before the largest-window model. The
 * commit role is one no compaction or branch summary asks for otherwise.
 */
const ROLE_MODEL = "anthropic/claude-haiku-4-5";
const WITH_ROLE_MODEL = { modelRoles: { commit: ROLE_MODEL } };

describe("a compaction the model answers with nothing", () => {
	it(
		"fails /compact after asking the next model too, and keeps the conversation",
		async () => {
			const { session, summaryRequests, summaryModels, expectUntouched } = await converse(EMPTY);
			// Three tries with the default policy cost two real backoff waits on each model.
			const error = await rejectionOf(session.compact());
			expect(error).toMatchObject({ message: expect.stringContaining("the model answered without text") });
			expect(AIError.is(AIError.classify(error), AIError.Flag.EmptyResponse)).toBe(true);
			// The history and the start of the last turn are summarized at once; the first to fail three times ends
			// both, and the next model is asked.
			expect(summaryRequests()).toBeGreaterThanOrEqual(6);
			expect(new Set(summaryModels()).size).toBeGreaterThan(1);
			await expectUntouched();
		},
		WALK_TIMEOUT_MS,
	);

	it(
		"stores the summary of the next model in /compact",
		async () => {
			const { session, sessionManager } = await converseWith(NEXT_MODEL_ONLY);
			await session.compact();
			const compaction = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			expect(compaction).toMatchObject({ summary: expect.stringContaining("the next model's summary") });
		},
		WALK_TIMEOUT_MS,
	);

	it(
		"passes over a next model the session's accounts cannot serve in /compact",
		async () => {
			const conversation = await converseWith(NEXT_MODEL_ONLY, WITH_ROLE_MODEL);
			const restricted = onNextModelKey(conversation, restrictedKey, { model: ROLE_MODEL });
			await conversation.session.compact();
			const compaction = conversation.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			expect(compaction).toMatchObject({ summary: expect.stringContaining("the next model's summary") });
			// The session's model answered without text, the restricted model was looked up and never asked, and the
			// model after it answered.
			expect(restricted()).toBe(ROLE_MODEL);
			expect(conversation.summaryModels()).toContain(SESSION_MODEL);
			expect(conversation.summaryModels()).not.toContain(ROLE_MODEL);
		},
		WALK_TIMEOUT_MS,
	);

	it("fails an automatic compaction after asking the next model too, and keeps the conversation", async () => {
		const { session, summaryRequests, summaryModels, expectUntouched } = await converse(EMPTY);
		const reported: (string | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") reported.push(event.errorMessage);
		});
		await session.runIdleCompaction();
		expect(reported).toEqual([expect.stringContaining("the model answered without text")]);
		expect(summaryRequests()).toBeGreaterThan(MOST_ASKED_OF_ONE_MODEL);
		expect(new Set(summaryModels()).size).toBeGreaterThan(1);
		await expectUntouched();
	});

	it("stores the summary of the next model in an automatic compaction", async () => {
		const empty = Array<MockResponse>(MOST_ASKED_OF_ONE_MODEL).fill(EMPTY);
		const { session, sessionManager } = await converse(...empty, { content: ["the next model's summary"] });
		await session.runIdleCompaction();
		const compaction = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(compaction).toMatchObject({ summary: expect.stringContaining("the next model's summary") });
	});

	it("passes over a next model the session's accounts cannot serve in an automatic compaction", async () => {
		const conversation = await converseWith(NEXT_MODEL_ONLY, WITH_ROLE_MODEL);
		const restricted = onNextModelKey(conversation, restrictedKey, { model: ROLE_MODEL });
		await conversation.session.runIdleCompaction();
		const compaction = conversation.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(compaction).toMatchObject({ summary: expect.stringContaining("the next model's summary") });
		expect(restricted()).toBe(ROLE_MODEL);
		expect(conversation.summaryModels()).toContain(SESSION_MODEL);
		expect(conversation.summaryModels()).not.toContain(ROLE_MODEL);
	});

	it(
		"ends a /compact cancelled while the next model's key is looked up",
		async () => {
			const conversation = await converseWith(NEXT_MODEL_ONLY);
			const { session, sessionManager, summaryModels } = conversation;
			const held = onNextModelKey(conversation, cancelledLookup(session));
			const error = await rejectionOf(session.compact());
			expect(AIError.is(AIError.classify(error), AIError.Flag.EmptyResponse)).toBe(false);
			expect(held()).toBeDefined();
			expect(summaryModels()).not.toContain(held());
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		},
		WALK_TIMEOUT_MS,
	);

	it("ends an automatic compaction cancelled while the next model's key is looked up", async () => {
		const conversation = await converseWith(NEXT_MODEL_ONLY);
		const { session, sessionManager, summaryModels } = conversation;
		const held = onNextModelKey(conversation, cancelledLookup(session));
		await session.runIdleCompaction();
		expect(held()).toBeDefined();
		expect(summaryModels()).not.toContain(held());
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	it("ends an automatic compaction cancelled while a later model's key is looked up before the first summary", async () => {
		const conversation = await converseWith(NEXT_MODEL_ONLY);
		const { session, sessionManager, summaryModels } = conversation;
		// Before it asks the session's model, the walk looks up whether a later model has a key.
		const held = onNextModelKey(conversation, cancelledLookup(session), { beforeAnySummary: true });
		await session.runIdleCompaction();
		expect(held()).toBeDefined();
		expect(summaryModels()).toEqual([]);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	it(
		"fails a branch summary its model answers with nothing, asks no next model, and moves nowhere",
		async () => {
			const { session, sessionManager, summaryRequests, summaryModels, expectUntouched } =
				await converseWith(NEXT_MODEL_ONLY);
			const target = sessionManager.getBranch().find(entry => entry.type === "message");
			if (!target) throw new Error("Expected a message");
			const failure = await rejectionOf(session.navigateTree(target.id, { summarize: true }));
			expect(failure).toMatchObject({ message: expect.stringContaining("the model answered without text") });
			// The failure keeps the flags of the answer: a transient failure, an empty response.
			expect(AIError.is(AIError.classify(failure), AIError.Flag.Transient)).toBe(true);
			expect(AIError.is(AIError.classify(failure), AIError.Flag.EmptyResponse)).toBe(true);
			// Three tries on the session's model, and none on a model that would have answered.
			expect(summaryRequests()).toBe(3);
			expect(new Set(summaryModels())).toEqual(new Set([SESSION_MODEL]));
			await expectUntouched();
		},
		WALK_TIMEOUT_MS,
	);

	it("leaves the session idle after a branch summary fails before its request", async () => {
		const { session, sessionManager, modelRegistry } = await converseWith(NEXT_MODEL_ONLY);
		// The session's model has no key now.
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue(undefined);
		const target = sessionManager.getBranch().find(entry => entry.type === "message");
		if (!target) throw new Error("Expected a message");
		const failure = await rejectionOf(session.navigateTree(target.id, { summarize: true }));
		expect(failure).toMatchObject({ message: "No API key for anthropic" });
		// Nothing of the summary is left running, so a project move can freeze the session.
		session.holdProjectMoveInput();
		try {
			await session.awaitProjectMoveSafePoint(AbortSignal.timeout(10_000));
		} finally {
			session.releaseProjectMoveInput();
		}
	});
});
