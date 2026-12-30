/**
 * Contract: a model that answers a compaction with nothing takes nothing from the conversation. The compaction asks
 * again, on the next model too, and when no answer has text it fails and leaves the session as it was.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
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
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "spelling.autocomplete": "off", ...options.settingsOverrides }),
		modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { cacheDbPath: ":memory:" }),
		sideStreamFn: backend.stream,
	});
	// Must subscribe to enable session persistence
	session.subscribe(() => {});
	return {
		session,
		sessionManager,
		backend,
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

/** The rejection text, failing when the operation unexpectedly resolves. */
async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
	const error = await rejectionOf(promise);
	return error instanceof Error ? error.message : String(error);
}

const EMPTY: MockResponse = { content: ["  \n"] };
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
async function converse(...summaries: MockResponse[]) {
	let asked = 0;
	const created = await createTestSession({
		settingsOverrides: {
			"compaction.keepRecentTokens": 200,
			"compaction.methodOrder": ["soft"],
			"compaction.idleMethodOrder": ["soft"],
			"compaction.autoContinue": false,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 1,
		},
		reply: context => {
			if (isSummaryRequest(context)) return summaries[Math.min(++asked, summaries.length) - 1];
			const topic = requestTexts(context).at(-1)?.split(" ", 1)[0];
			return { content: [`${topic} answer`], usage: { input: 100, output: 10 } };
		},
	});
	ctx = created;
	const { session, sessionManager, backend } = created;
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
		summaryRequests: () => backend.calls.filter(call => isSummaryRequest(call.context)).length,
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

describe("a compaction the model answers with nothing", () => {
	it("fails /compact and keeps the conversation", async () => {
		const { session, summaryRequests, expectUntouched } = await converse(EMPTY);
		// Three tries with the default policy cost two real backoff waits.
		expect(await rejectionMessage(session.compact())).toContain("the model answered without text");
		// The history and the start of the last turn are summarized at once; the first to fail three times ends both.
		expect(summaryRequests()).toBeGreaterThanOrEqual(3);
		await expectUntouched();
	});

	it("fails an automatic compaction after asking the next model too, and keeps the conversation", async () => {
		const { session, summaryRequests, expectUntouched } = await converse(EMPTY);
		const reported: (string | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") reported.push(event.errorMessage);
		});
		await session.runIdleCompaction();
		expect(reported).toEqual([expect.stringContaining("the model answered without text")]);
		expect(summaryRequests()).toBeGreaterThan(MOST_ASKED_OF_ONE_MODEL);
		await expectUntouched();
	});

	it("stores the summary of the next model in an automatic compaction", async () => {
		const empty = Array<MockResponse>(MOST_ASKED_OF_ONE_MODEL).fill(EMPTY);
		const { session, sessionManager } = await converse(...empty, { content: ["the next model's summary"] });
		await session.runIdleCompaction();
		const compaction = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(compaction).toMatchObject({ summary: expect.stringContaining("the next model's summary") });
	});

	it("moves nowhere when a branch summary gets no text", async () => {
		const { session, sessionManager, summaryRequests, expectUntouched } = await converse(EMPTY);
		const target = sessionManager.getBranch().find(entry => entry.type === "message");
		if (!target) throw new Error("Expected a message");
		const failure = await rejectionMessage(session.navigateTree(target.id, { summarize: true }));
		expect(failure).toContain("the model answered without text");
		expect(summaryRequests()).toBe(3);
		await expectUntouched();
	});
});
