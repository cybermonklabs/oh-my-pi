/**
 * Each provider request a session sends outside its main loop and side stream that carries the conversation takes
 * what it sends from the session's request builder and shows the builder's ticket to the census where it goes on the
 * wire: the prompt-cache warmer's replays, the advisors' reviews, the auto-prewalk classifier, the title-drift
 * judgment, a title of the conversation, and a compaction's own requests (remote, provider-native).
 *
 * A committed `/tree` whose context install fails leaves the live history behind the journal (the stale mark): the
 * live history still holds A's later turn, the journal's branch only its root turn. Each row drives its path after
 * such a move and after one that installs (the control), on a real session with the provider transport each path
 * uses. A path that runs only after the turn's own rebuild (advisor, prewalk classifier, title drift) gets the mark
 * before the prompt: that is the latest point it can observe and still send, since only a settled `await` lies
 * between the prompt's builder call and the classifier's, and a mark during the run makes every source refuse at
 * the turn's end. Such a row shows the path took a ticket of its own path and sent the journal's branch. The census
 * module is imported where a row needs it, so a build without it fails each row alone.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
// The SDK first, as the session runtime loads it.
import "@oh-my-pi/pi-coding-agent/sdk";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CacheWarmer, type CacheWarmStream } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SessionRequestCensus,
	SessionRequestPath,
	SessionRequestTicket,
} from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { atTheWire } from "../helpers/send-ticket";
import { streamedAnswer } from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { A_LATER, A_ROOT, A_WHOLE, C_TEXT, marksIn, outcomeOf } from "../helpers/transition-journals";

/** What each user turn of the journals says after its mark: a task a title or a judgment can name. */
const TASK = "fix the parser recovery bug in the tokenizer";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

function reply(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** The entry of the user turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected an entry holding ${text}`);
	return entry.id;
}

/**
 * The path of every ticket a provider call of any session showed the census from now on, in order. With `plant`,
 * the builder hands that path a ticket the census never issued: a path that built its own request. Empty when the
 * build has no census (the row then fails on what it reads of it).
 */
async function watchCensus(plant?: SessionRequestPath): Promise<string[]> {
	const admitted: string[] = [];
	// Not a static import: on a build without the census (the red run) each row must fail on its own reads.
	const census = await import("@oh-my-pi/pi-coding-agent/session/session-request-census").catch(() => undefined);
	if (!census) return admitted;
	const prototype = census.SessionRequestCensus.prototype;
	const admit = prototype.admit;
	spyOn(prototype, "admit").mockImplementation(function (this: SessionRequestCensus, ticket: unknown, call: string) {
		const shown = admit.call(this, ticket, call);
		admitted.push(shown.path);
		return shown;
	});
	if (plant) {
		const issue = prototype.issue;
		spyOn(prototype, "issue").mockImplementation(function (
			this: SessionRequestCensus,
			requestPath: SessionRequestPath,
			binding: Parameters<SessionRequestCensus["issue"]>[1],
		): SessionRequestTicket {
			return requestPath === plant
				? Object.freeze({ path: requestPath, ...binding })
				: issue.call(this, requestPath, binding);
		});
	}
	return admitted;
}

/** One request a provider received: where, the judgment's questions, the marks it carried, and the census's last ticket. */
interface Sent {
	url: string;
	questions: string[];
	marks: string[];
	admitted: string | undefined;
}

const captured = () =>
	new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});

/** A System One route answer the auto-prewalk classifier accepts: stay on the direct route. */
const DIRECT = {
	type: "choice",
	choice: "direct",
	probabilities: { prewalk: 0.05, primary: 0.1, direct: 0.85 },
	confidence: 0.85,
};

/**
 * Stub `fetch` as the Anthropic Messages API (answered by `anthropic`, else refused with `captured`) and the System
 * One judge (a route question answered {@link DIRECT}, any other refused), recording each request.
 */
function stubProviders(admitted: string[], anthropic?: (request: number) => Response): Sent[] {
	const sent: Sent[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			const text = requestBodyText(init) ?? "";
			let questions: string[] = [];
			try {
				const body = JSON.parse(text) as { questions?: Record<string, unknown> };
				questions = Object.keys(body.questions ?? {});
			} catch {}
			sent.push({ url, questions, marks: marksIn(text), admitted: admitted.at(-1) });
			if (url.endsWith("/v1/systemone")) {
				return questions.includes("route")
					? Response.json({
							model: "jev",
							answers: { route: DIRECT },
							usage: { input_tokens: 8, output_tokens: 2 },
						})
					: new Response("bad request", { status: 400 });
			}
			if (url.startsWith("https://api.anthropic.com/v1/messages")) {
				return anthropic?.(sent.filter(request => request.url === url).length) ?? captured();
			}
			throw new Error(`unexpected request: ${url}`);
		}),
	);
	return sent;
}

/** A warm replay's answer: it read the whole prefix from the cache. */
function cacheHit(model: Model): CacheWarmStream {
	const message: AssistantMessage = {
		...reply(model, ""),
		content: [],
		usage: {
			input: 1,
			output: 0,
			cacheRead: 100_000,
			cacheWrite: 0,
			totalTokens: 100_001,
			cost: { input: 0, output: 0, cacheRead: 0.03, cacheWrite: 0, total: 0.03 },
		},
	};
	return {
		async *[Symbol.asyncIterator]() {
			yield { type: "done" as const, reason: "stop" as const, message };
		},
		result: () => Promise.resolve(message),
	};
}

/** Wait, in real time, until `done` holds, at most `ms`. */
async function until(done: () => boolean, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done() && Date.now() < deadline) await Bun.sleep(20);
}

describe("the session's requests outside its main loop and side stream show the request builder's ticket", () => {
	const openSessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;

	beforeEach(() => {
		// A provider proxy moves first-party Anthropic requests onto `globalThis.fetch`, where the stub answers them.
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		__resetProxyCache();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
		else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
		__resetProxyCache();
	});

	/**
	 * A real session on a journal with one user turn per mark of `marks`, each answered, its agent holding the
	 * journal's context; the main loop answers from a mock model. Only Anthropic and TypeSafe credentials exist.
	 */
	async function openSession(
		tempDir: TempDir,
		marks: readonly string[],
		options: {
			model?: Model;
			settings?: Record<string, unknown>;
			roles?: Record<string, string>;
			config?: Partial<ConstructorParameters<typeof AgentSession>[0]>;
		} = {},
	) {
		const model = options.model ?? bundled("anthropic", "claude-sonnet-4-5");
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		authStorage.keys.setRuntime("typesafe", "ts-key");
		const source = authStorage.keys.source.bind(authStorage.keys);
		vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
			provider === "anthropic" || provider === "typesafe" ? source(provider, sourceOptions) : undefined,
		);
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		for (const mark of marks) {
			manager.appendMessage({ role: "user", content: `${mark} ${TASK}`, timestamp: Date.now() });
			manager.appendMessage(reply(model, `I looked at ${mark} and the tokenizer state.`));
		}
		await manager.flush();
		const settings = Settings.isolated({ "retry.enabled": false, "todo.enabled": false, ...options.settings });
		for (const [role, selector] of Object.entries(options.roles ?? {})) settings.setModelRole(role, selector);
		const main = createMockModel({ handler: { content: ["done"] } });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "sk-ant-test",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: main.stream,
			}),
			sessionManager: manager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			...options.config,
		});
		openSessions.push(session);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return { session, manager, model };
	}

	/**
	 * `/tree` back to A's root turn: A's later turn goes back to the editor. With `fault`, both context installs fail
	 * after the move committed: the live history keeps the later turn, and the session is marked stale.
	 */
	async function moveToRootBranch(session: AgentSession, fault: boolean): Promise<void> {
		const install = fault
			? spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
					throw new Error("cannot install the landed branch");
				})
			: undefined;
		const result = await session.navigateTree(entryOf(session, A_LATER));
		install?.mockRestore();
		expect(result.cancelled).toBeFalse();
		expect(session.contextMatchesJournal).toBe(!fault);
		expect(marksIn(session.messages).includes(A_LATER)).toBe(fault);
		expect(marksIn(session.sessionManager.buildSessionContext().messages)).not.toContain(A_LATER);
	}

	it.each([
		{ name: "with no transition, replays the armed request (control)", stale: false },
		{ name: "after a committed /tree whose install failed, replays nothing and stops", stale: true },
	])("cache-warm: the warmer $name", async ({ stale }) => {
		using tempDir = TempDir.createSync("@omp-census-side-cache-");
		const admitted = await watchCensus();
		// A 12 s lifetime: the first refresh is due 2 s after the arm.
		const model = { ...bundled("anthropic", "claude-sonnet-4-5"), promptCache: { short: 12 } } as Model;
		const replays: Array<{ marks: string[]; admitted: string | undefined }> = [];
		const warmer = new CacheWarmer({
			getMode: () => "idle",
			getPromptTokens: () => 100_000,
			stream: (_model, context) => {
				replays.push({ marks: marksIn(context.messages), admitted: admitted.at(-1) });
				return cacheHit(model);
			},
		});
		try {
			const { session } = await openSession(tempDir, A_WHOLE, {
				model,
				settings: { "compaction.enabled": false },
				config: { cacheWarmer: warmer },
			});
			// Arm on the main loop's latest request, as the SDK does after each one.
			session.startCacheWarming(
				model,
				{ messages: convertToLlm([...session.messages]) },
				{ cacheRetention: "short" },
			);
			if (stale) await moveToRootBranch(session, true);
			// Real time: the transition runs real journal I/O, which fake timers would stall. The refresh is due at 2 s.
			await until(() => replays.length > 0, 3_000);

			if (stale) {
				expect(replays).toEqual([]);
				expect(warmer.status).toMatchObject({ state: "inactive", reason: "conversation context changed" });
			} else {
				expect(replays.length).toBeGreaterThan(0);
				expect(replays[0]).toEqual({ marks: [A_ROOT, A_LATER], admitted: "cache-warm" });
			}
		} finally {
			warmer.cancel();
		}
	});

	it.each([false, true])(
		"advisor: after a committed /tree (install fault: %p) and the next prompt, the review shows an advisor ticket and sends the journal's branch",
		async fault => {
			using tempDir = TempDir.createSync("@omp-census-side-advisor-");
			const admitted = await watchCensus();
			const reviews: Array<{ marks: string[]; admitted: string | undefined }> = [];
			// The advisor's provider sits under the session's send point, where a transport does: it records a review
			// when the request goes out, after the send point checked its ticket.
			const advisor = createMockModel({
				handler: context => {
					reviews.push({ marks: marksIn(context.messages), admitted: admitted.at(-1) });
					return { content: [], stopReason: "stop" };
				},
			});
			spyOn(ai, "streamSimple").mockImplementation(atTheWire(advisor));
			const { session } = await openSession(tempDir, A_WHOLE, {
				settings: { "compaction.enabled": false, "advisor.enabled": true, "advisor.syncBacklog": "1" },
				roles: { advisor: "anthropic/claude-sonnet-4-5" },
				config: { advisorTools: [] },
			});
			await moveToRootBranch(session, fault);

			await session.prompt(`${C_TEXT} review the parser fix`);
			expect(await session.waitForAdvisorCatchup(5_000)).toBeTrue();

			expect(reviews.length).toBeGreaterThan(0);
			expect(reviews[0]!.admitted).toBe("advisor");
			expect(reviews[0]!.marks).toContain(C_TEXT);
			expect(reviews[0]!.marks).not.toContain(A_LATER);
		},
	);

	it.each([false, true])(
		"prewalk-classifier: after a committed /tree (install fault: %p), the next prompt's judgment shows its ticket and sends the journal's branch",
		async fault => {
			using tempDir = TempDir.createSync("@omp-census-side-prewalk-");
			const admitted = await watchCensus();
			const sent = stubProviders(admitted);
			const { session } = await openSession(tempDir, A_WHOLE, {
				settings: { "compaction.enabled": false, "prewalk.enabled": false, "prewalk.auto": "suggest" },
				roles: { judge: "typesafe/jev-1.14.0", smol: "anthropic/claude-sonnet-4-6:low" },
			});
			await moveToRootBranch(session, fault);

			await session.prompt(`${C_TEXT} trace the sync engine, then fix the stale cursor (fault ${fault})`);

			const routes = sent.filter(request => request.questions.includes("route"));
			expect(routes).toHaveLength(1);
			expect(routes[0]).toMatchObject({ marks: [A_ROOT, C_TEXT], admitted: "prewalk-classifier" });
		},
	);

	it.each([false, true])(
		"title-drift: after a committed /tree (install fault: %p), the judgment after the next prompt shows its ticket and sends the journal's branch",
		async fault => {
			using tempDir = TempDir.createSync("@omp-census-side-drift-");
			const admitted = await watchCensus();
			const sent = stubProviders(admitted);
			const { session } = await openSession(tempDir, A_WHOLE, {
				settings: { "compaction.enabled": false, "title.refreshAfterPrompts": 1, "title.icons": "boring" },
				roles: { judge: "typesafe/jev-1.14.0" },
				config: { autoTitle: true },
			});
			await session.sessionManager.setSessionName("Fix parser recovery", "auto");
			await moveToRootBranch(session, fault);

			await session.prompt(`${C_TEXT} now draft the release notes for the parser (fault ${fault})`);
			await until(() => sent.some(request => request.questions.includes("fits")));

			const judged = sent.filter(request => request.questions.includes("fits"));
			expect(judged.length).toBeGreaterThan(0);
			expect(judged[0]).toMatchObject({ marks: [A_ROOT, C_TEXT], admitted: "title-drift" });
		},
	);

	it.each([false, true])(
		"replan-title: /rename after a committed /tree (install fault: %p) sends a title request of the journal's branch with its ticket",
		async fault => {
			using tempDir = TempDir.createSync("@omp-census-side-title-");
			const admitted = await watchCensus();
			const sent = stubProviders(admitted, turn =>
				streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: "<title>Parser recovery</title>" }],
					"end_turn",
				),
			);
			const { session } = await openSession(tempDir, A_WHOLE, {
				settings: { "compaction.enabled": false, "title.icons": "boring" },
				roles: { tiny: "anthropic/claude-sonnet-4-5" },
			});
			await moveToRootBranch(session, fault);

			const outcome = await outcomeOf(session.renameTitle());

			const titled = sent.filter(request => request.url.startsWith("https://api.anthropic.com/v1/messages"));
			expect({ outcome: outcome.startsWith("ran:"), titled }).toMatchObject({
				outcome: true,
				titled: [{ marks: [A_ROOT], admitted: "replan-title" }],
			});
		},
	);

	it.each([
		{ variant: "after a committed /tree that installed (control)", fault: false, plant: false },
		{ variant: "after a committed /tree whose install failed", fault: true, plant: false },
		{ variant: "with a ticket the census never issued", fault: true, plant: true },
	])("remote-compaction: a provider-native compaction $variant", async ({ fault, plant }) => {
		using tempDir = TempDir.createSync("@omp-census-side-compaction-");
		const admitted = await watchCensus(plant ? "remote-compaction" : undefined);
		const sent = stubProviders(admitted);
		const { session } = await openSession(tempDir, [A_ROOT, C_TEXT, A_LATER], {
			model: bundled("anthropic", "claude-opus-5-5"),
			settings: { "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 },
		});
		await moveToRootBranch(session, fault);

		const outcome = await outcomeOf(session.compact());

		if (plant) {
			expect({ outcome, sent }).toMatchObject({
				outcome: expect.stringContaining("without a ticket from the session's request builder"),
				sent: [],
			});
		} else {
			// The provider-native request goes out through the summary's `completeImpl`: the send point checks the
			// compaction's own `remote-compaction` hold first, then the request's `compaction-summary` ticket.
			expect({ outcome, sent }).toMatchObject({
				outcome: expect.stringContaining("captured"),
				sent: [{ marks: [A_ROOT, C_TEXT], admitted: "compaction-summary" }],
			});
		}
	});
});
