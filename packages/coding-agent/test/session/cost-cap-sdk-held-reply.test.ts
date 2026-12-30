/**
 * The SDK's stream function reads the session's cost cap once more as it dispatches a main-loop request, after the
 * loop's own gates and after `assertDispatchModel`: spend from another request can cross the cap in between. A
 * refusal there is the run's refusal: the session reports it once (one cost-cap notice, `costCapRefusal`), nothing is
 * sent, and the reply is held (`heldByModelCallGuard`), as a reply a model-call guard held is, so turn recovery
 * neither retries the request nor falls back to another model.
 *
 * Each row runs a real session (`createAgentSession`) on an OpenAI-compatible model served by a local Bun server, with
 * `session.maxCost` 1, and crosses the cap from `assertDispatchModel`, the dispatch check's own callback:
 * - at the run's first dispatch, with retries off, and with retries and a fallback chain on;
 * - at the second dispatch, which turn recovery makes after the first request failed with a retryable 503.
 * Each crossing has a control that crosses nothing and reaches the server.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const PROVIDER = "sdk-cap-loopback";
const PRIMARY = "sdk-cap-primary";
const FALLBACK = "sdk-cap-fallback";
const ANSWER = "answer from the loopback model";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One Chat Completions answer that streams {@link ANSWER} and stops. */
function completionAnswer(model: string): Response {
	const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: Record<string, number>) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-sdk-cap",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta, finish_reason: finish }],
			...(usage ? { usage } : {}),
		})}\n\n`;
	const body = [
		chunk({ role: "assistant", content: ANSWER }, null),
		chunk({}, "stop", { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }),
		"data: [DONE]\n\n",
	].join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** A 503 the provider and turn recovery both retry, at once. */
function unavailable(): Response {
	return new Response(JSON.stringify({ error: { message: "upstream unavailable", type: "server_error" } }), {
		status: 503,
		headers: { "content-type": "application/json", "retry-after-ms": "1", "retry-after": "0" },
	});
}

interface Run {
	/** Turn recovery on: retries, and a fallback chain from the primary model to another on the same server. */
	recovery: boolean;
	/** The dispatch (1-based, counted by `assertDispatchModel`) whose callback records $2 of spend; none crosses. */
	crossAt?: number;
	/** The server answers every request of the first dispatch with a retryable 503. */
	failFirstDispatch?: boolean;
}

/**
 * Runs one prompt of a capped session as `run` says. Answers the model POSTs on the wire by the dispatch they belong
 * to, the dispatch callbacks, the session's cost-cap notices and reported refusal, and the replies.
 */
async function runPrompt(run: Run) {
	const dir = TempDir.createSync("@pi-cost-cap-sdk-held-reply-");
	cleanups.push(() => dir.removeSync());
	let dispatches = 0;
	const posts: Array<{ dispatch: number; model: string }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response("not a model request", { status: 404 });
			const body = (await request.json()) as { model?: string };
			posts.push({ dispatch: dispatches, model: String(body.model) });
			if (run.failFirstDispatch && dispatches === 1) return unavailable();
			return completionAnswer(String(body.model));
		},
	});
	cleanups.push(() => server.stop(true));
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(PROVIDER, "loopback-only");
	const settings = Settings.isolated({
		"session.maxCost": 1,
		"compaction.enabled": false,
		"providers.cacheWarming": "off",
		"retry.enabled": run.recovery,
		...(run.recovery
			? {
					"retry.maxRetries": 2,
					"retry.baseDelayMs": 1,
					"retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] },
				}
			: {}),
	});
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"), { settings });
	const modelConfig = (id: string) => ({
		id,
		name: id,
		api: "openai-completions" as const,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 128,
	});
	modelRegistry.registerProvider(PROVIDER, {
		api: "openai-completions",
		apiKey: "loopback-only",
		baseUrl: new URL("/v1", server.url).href,
		models: [modelConfig(PRIMARY), modelConfig(FALLBACK)],
	});
	const model = modelRegistry.find(PROVIDER, PRIMARY) as Model | undefined;
	if (!model) throw new Error(`Expected ${PROVIDER}/${PRIMARY} to register`);
	// The dispatch check runs only after the session exists: `createAgentSession` sends nothing.
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		model,
		authStorage,
		settings,
		modelRegistry,
		sessionManager: SessionManager.inMemory(dir.path()),
		assertDispatchModel() {
			dispatches++;
			if (dispatches === run.crossAt) session.costGate.record(2);
		},
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		cacheWarming: false,
		toolNames: [],
	});
	const live = session;
	cleanups.push(async () => {
		await live.dispose();
		authStorage.close();
	});
	let capNotices = 0;
	live.subscribe(event => {
		if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") capNotices++;
	});
	await live.prompt("SDK admission row").catch(() => {});
	await live.waitForIdle();
	const replies = live.messages.filter(message => message.role === "assistant") as AssistantMessage[];
	const last = replies.at(-1);
	return {
		dispatches,
		posts,
		capNotices,
		spent: live.costCapRefusal?.spent,
		stop: last?.stopReason,
		held: last?.heldByModelCallGuard === true,
		answered: (last?.content ?? []).some(block => block.type === "text" && block.text === ANSWER),
		model: live.model?.id,
	};
}

describe("the SDK's dispatch check refuses a main-loop request the cap closed on after admission", () => {
	it("control: below the cap, the run's dispatch reaches the loopback server and the answer arrives", async () => {
		const run = await runPrompt({ recovery: false });
		expect(run).toEqual({
			dispatches: 1,
			posts: [{ dispatch: 1, model: PRIMARY }],
			capNotices: 0,
			spent: undefined,
			stop: "stop",
			held: false,
			answered: true,
			model: PRIMARY,
		});
	});

	it("the cap crossed at the run's dispatch: nothing is sent, one cost-cap notice, and the reply is held", async () => {
		const run = await runPrompt({ recovery: false, crossAt: 1 });
		expect(run).toEqual({
			dispatches: 1,
			posts: [],
			capNotices: 1,
			spent: 2,
			stop: "error",
			held: true,
			answered: false,
			model: PRIMARY,
		});
	});

	it("the cap crossed at the run's dispatch, with retries and a fallback chain: held, so turn recovery neither retries nor falls back", async () => {
		const run = await runPrompt({ recovery: true, crossAt: 1 });
		expect(run).toEqual({
			dispatches: 1,
			posts: [],
			capNotices: 1,
			spent: 2,
			stop: "error",
			held: true,
			answered: false,
			model: PRIMARY,
		});
	});
});

describe("the SDK's dispatch check at the dispatch turn recovery makes after a retryable failure", () => {
	it("control: below the cap, the second dispatch reaches the loopback server and the answer arrives", async () => {
		const run = await runPrompt({ recovery: true, failFirstDispatch: true });
		expect({
			dispatches: run.dispatches,
			firstDispatchSent: run.posts.some(post => post.dispatch === 1),
			secondDispatchPosts: run.posts.filter(post => post.dispatch === 2).length,
			laterPosts: run.posts.filter(post => post.dispatch > 2).length,
			capNotices: run.capNotices,
			spent: run.spent,
			stop: run.stop,
			held: run.held,
			answered: run.answered,
		}).toEqual({
			dispatches: 2,
			firstDispatchSent: true,
			secondDispatchPosts: 1,
			laterPosts: 0,
			capNotices: 0,
			spent: undefined,
			stop: "stop",
			held: false,
			answered: true,
		});
	});

	it("the cap crossed at the second dispatch: nothing more is sent, one cost-cap notice, the reply is held, and no third dispatch follows", async () => {
		const run = await runPrompt({ recovery: true, failFirstDispatch: true, crossAt: 2 });
		expect({
			dispatches: run.dispatches,
			firstDispatchSent: run.posts.some(post => post.dispatch === 1),
			laterPosts: run.posts.filter(post => post.dispatch > 1).length,
			capNotices: run.capNotices,
			spent: run.spent,
			stop: run.stop,
			held: run.held,
			answered: run.answered,
		}).toEqual({
			dispatches: 2,
			firstDispatchSent: true,
			laterPosts: 0,
			capNotices: 1,
			spent: 2,
			stop: "error",
			held: true,
			answered: false,
		});
	});
});
