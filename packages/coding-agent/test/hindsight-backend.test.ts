/**
 * Backend behavioural contract tests, driven through a fake session whose
 * `subscribe` we dispatch manually; HindsightApi is spied on its prototype.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	hindsightBackend,
	rebindMemoryBackendForCwd,
	reloadMentalModelsForSession,
} from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi, type RecallResponse } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { hindsightRecallScope } from "@oh-my-pi/pi-coding-agent/hindsight/bank";
import { type HindsightScoping, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import {
	cfgHindsightApiUrl,
	cfgHindsightBankId,
	cfgHindsightBankIdPrefix,
	cfgHindsightBankMission,
	cfgHindsightRecallBudget,
	cfgHindsightRetainMission,
	cfgHindsightScoping,
} from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import {
	renderMemoryInstructions,
	viewMemoryInstructions,
} from "@oh-my-pi/pi-coding-agent/memory-backend/instructions";
import { findDeliveredRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { HindsightRetainQueue, type HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession, AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
	textOf,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";
import { keyedApiUrl } from "./helpers/keyed-api-url";
import { memoryBlock, namedBuiltinTools } from "./helpers/prompt-tool-names";

interface FakeSessionDeps {
	sessionId: string;
	cwd?: string;
	entries?: Array<{ role: "user" | "assistant"; text: string }>;
	settings?: Settings;
}
interface HasState {
	getHindsightSessionState(): HindsightSessionState | undefined;
}

// Primary states resolve their retain outbox under the agent dir.
let agentDir: TempDir;
let originalAgentDir: string;
beforeEach(() => {
	originalAgentDir = getAgentDir();
	agentDir = TempDir.createSync("hindsight-backend-");
	setAgentDir(agentDir.path());
	resetSettingsForTest();
	vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
});
afterEach(async () => {
	setSystemTime();
	vi.restoreAllMocks();
	setAgentDir(originalAgentDir);
	await agentDir.remove();
});

const hsSettings = (overrides: Record<string, unknown> = {}) =>
	Settings.isolated({ "memory.backend": "hindsight", "hindsight.apiUrl": "http://localhost:8888", ...overrides });

function makeFakeSession(deps: FakeSessionDeps) {
	const listeners = new Set<AgentSessionEventListener>();
	const entries = deps.entries ?? [];
	let hindsightState: HindsightSessionState | undefined;
	const getEntries = () =>
		entries.map((e, i) => ({
			id: `e${i}`,
			parentId: i === 0 ? null : `e${i - 1}`,
			timestamp: new Date(0).toISOString(),
			type: "message" as const,
			message:
				e.role === "user"
					? { role: "user" as const, content: e.text, timestamp: 0 }
					: {
							role: "assistant" as const,
							content: [{ type: "text" as const, text: e.text }],
							model: "x",
							provider: "x",
							api: "x",
							stopReason: "end_turn" as const,
							timestamp: 0,
						},
		}));
	return {
		sessionId: deps.sessionId,
		memoryEnabled: true,
		settings: deps.settings ?? Settings.isolated(),
		sessionManager: {
			getEntries,
			getEntriesView: getEntries,
			getBranch: getEntries,
			getBranchView: getEntries,
			appendCustomEntry: () => "",
			getCwd: () => deps.cwd ?? "/tmp",
			getSessionFile: () => null,
			getSessionId: () => deps.sessionId,
		},
		subscribe(listener: AgentSessionEventListener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
<<<<<<< HEAD
		proposeHeadRefresh: vi.fn().mockResolvedValue(undefined),
		forceHeadFold: vi.fn().mockResolvedValue(undefined),
||||||| 571236a1085b
		refreshBaseSystemPrompt: vi.fn().mockResolvedValue(undefined),
=======
		refreshBaseSystemPrompt: vi.fn().mockResolvedValue(undefined),
		withdrawMemoryRecall: vi.fn().mockResolvedValue(undefined),
>>>>>>> 0937feb22ad2
		emitNotice: () => {},
		settleMemoryBackend: async () => {},
		getHindsightSessionState: () => hindsightState,
		setHindsightSessionState(state: HindsightSessionState | undefined) {
			const previous = hindsightState;
			hindsightState = state;
			return previous;
		},
		emit(event: Parameters<AgentSessionEventListener>[0]) {
			// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
			for (const l of [...listeners]) l(event);
		},
		listenerCount: () => listeners.size,
		// The backend binds its client's `/pause` holds to the session's disposal.
		isDisposed: false,
		addDisposer: () => {},
	};
}

/** Starts the backend for a fresh fake session; `taskDepth > 0` aliases `parent`. */
async function startSession(settings: Settings, deps: Omit<FakeSessionDeps, "settings">, parent?: HasState) {
	// Keep `deps` live: tests mutate `cwd` to simulate a move.
	const session = makeFakeSession(Object.assign(deps, { settings }));
	await hindsightBackend.start({
		session: session as never,
		settings,
		modelRegistry: {} as never,
		agentDir: "/tmp",
		taskDepth: parent ? 1 : 0,
		parentHindsightSessionState: parent?.getHindsightSessionState(),
	});
	return session;
}

const state = (session: HasState) => session.getHindsightSessionState()!;
const userMessages = (content: string): AgentMessage[] => [{ role: "user", content, timestamp: 0 } as never];
const stubRecall = (...texts: string[]) =>
	vi
		.spyOn(HindsightApi.prototype, "recall")
		.mockResolvedValue({ results: texts.map((text, i) => ({ id: String(i), text })) } as never);
const stubRetainBatch = () => vi.spyOn(HindsightApi.prototype, "retainBatch").mockResolvedValue({} as never);

async function retainAndFlush(session: HasState, content: string): Promise<void> {
	await state(session).enqueueRetain(`call-${content}`, [{ content }]);
	await state(session).flushRetainQueue();
}

const applyBankId = (session: HasState, settings: Settings, bankId: string) => {
	cfgHindsightBankId.set(settings, bankId);
	return hindsightBackend.applySettings!(session as never, ["hindsight.bankId"]);
};

describe("hindsightBackend.start", () => {
	it("does nothing without apiUrl, or for a subagent with no primary state", async () => {
		const noUrl = await startSession(hsSettings({ "hindsight.apiUrl": "" }), { sessionId: "s1" });
		expect(noUrl.getHindsightSessionState()).toBeUndefined();

		const orphan = makeFakeSession({ sessionId: "orphan-sub" });
		await hindsightBackend.start({
			session: orphan as never,
			settings: hsSettings(),
			modelRegistry: {} as never,
			agentDir: "/tmp",
			taskDepth: 1,
		});
		expect(orphan.getHindsightSessionState()).toBeUndefined();
	});

	it("retains every Nth user turn on agent_end and skips intermediate turns", async () => {
		const retainSpy = vi.spyOn(HindsightApi.prototype, "retain").mockResolvedValue({} as never);
		const entries: NonNullable<FakeSessionDeps["entries"]> = [];
		const session = await startSession(hsSettings({ "hindsight.retainEveryNTurns": 2 }), {
			sessionId: "s3",
			entries,
		});

		for (const [turn, calls] of [
			["first", 0],
			["second", 1],
		] as const) {
			entries.push({ role: "user", text: `${turn} user message that is long enough` });
			entries.push({ role: "assistant", text: `${turn} assistant reply that is long enough` });
			session.emit({ type: "agent_end", messages: [] });
			await Bun.sleep(0);
			expect(retainSpy).toHaveBeenCalledTimes(calls);
		}
		expect(retainSpy.mock.calls[0]?.[2]?.timestamp).toBeInstanceOf(Date);
	});

	it("aliases parent state on subagent runs, whose mental-model reloads no-op", async () => {
		vi.spyOn(HindsightApi.prototype, "listMentalModels").mockResolvedValue({ items: [] } as never);
		const settings = hsSettings({ "hindsight.mentalModelsEnabled": true });
		const parent = await startSession(settings, { sessionId: "parent" });
		const sub = await startSession(settings, { sessionId: "sub" }, parent);
		const parentState = state(parent);
		const subState = state(sub);

		expect(subState.aliasOf).toBe(parentState);
		expect(subState.bankId).toBe(parentState.bankId);
		expect(subState.client).toBe(parentState.client);
		expect(subState.banksSet).toBe(parentState.banksSet);
		// The parent owns auto-recall/auto-retain: no event subscription, first-turn recall suppressed.
		expect(subState.unsubscribe).toBeUndefined();
		expect(subState.hasRecalledForFirstTurn).toBe(true);
		expect(await reloadMentalModelsForSession(sub as never)).toBe(false);
	});
});

describe("hindsightBackend.preCompactionContext", () => {
	it("returns undefined when no apiUrl is configured", async () => {
		const settings = hsSettings({ "hindsight.apiUrl": "" });
		expect(await hindsightBackend.preCompactionContext?.(userMessages("hi"), settings)).toBeUndefined();
	});

	it.each([
		{ results: ["remembered fact"], expected: "remembered fact" },
		{ results: [], expected: undefined },
	])("wraps recall results $results in a <memories> block", async ({ results, expected }) => {
		const settings = hsSettings();
		const session = await startSession(settings, { sessionId: "s5" });
		stubRecall(...results);

		const ctx = await hindsightBackend.preCompactionContext?.(
			userMessages("What did we decide?"),
			settings,
			session as never,
		);
		if (expected === undefined) expect(ctx).toBeUndefined();
		else expect(ctx).toMatch(new RegExp(`<memories>[\\s\\S]*${expected}`));
	});
});

describe("hindsightBackend first-turn injection", () => {
	it("returns a tagged block for the current first turn that marks recall only on commit", async () => {
		const session = await startSession(hsSettings(), {
			sessionId: "s8",
			entries: [{ role: "assistant", text: "previous assistant context" }],
		});
		stubRecall("Can prefers concise communication");

		const block = await hindsightBackend.beforeAgentStartPrompt?.(
			session as never,
			"What do I know about this user?",
		);
		expect(block?.context).toMatch(/<memories>[\s\S]*Can prefers concise communication/);
		expect(state(session).hasRecalledForFirstTurn).toBe(false);
		block?.commit();
		expect(state(session).hasRecalledForFirstTurn).toBe(true);
		expect(state(session).lastRecallSnippet).toBe(block?.context);
	});

	it("does not let agent_start preempt first-turn recall injection (#7568)", async () => {
		const session = await startSession(hsSettings(), {
			sessionId: "s-race",
			entries: [{ role: "user", text: "What is the canary phrase?" }],
		});
		stubRecall("The canary phrase is PURPLE-OTTER-9931.");

		session.emit({ type: "agent_start" });
		for (let i = 0; i < 50; i++) await Promise.resolve();
		expect(state(session).hasRecalledForFirstTurn).toBe(false);

		// beforeAgentStartPrompt is the sole, awaited injection path.
		const block = await hindsightBackend.beforeAgentStartPrompt?.(session as never, "What is the canary phrase?");
		expect(block?.context).toContain("PURPLE-OTTER-9931");
	});

	it("forwards the turn's abort signal to recall and unwinds when aborted (#12668)", async () => {
		const session = await startSession(hsSettings({ "hindsight.mentalModelsEnabled": false }), {
			sessionId: "s-abort",
		});
		// A recall that only settles when the forwarded signal aborts, like fetch.
		let received: AbortSignal | undefined;
		vi.spyOn(HindsightApi.prototype, "recall").mockImplementation(((
			_bankId: string,
			_query: string,
			options?: { signal?: AbortSignal },
		) => {
			received = options?.signal;
			const { promise, reject } = Promise.withResolvers<never>();
			options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
				once: true,
			});
			return promise;
		}) as never);

		const controller = new AbortController();
		const pending = hindsightBackend.beforeAgentStartPrompt?.(session as never, "anything?", controller.signal);
		await Promise.resolve();
		expect(received).toBe(controller.signal);

		controller.abort();
		expect(await pending).toBeUndefined();
		expect(state(session).hasRecalledForFirstTurn).toBe(false);
	});

	it("retries a failed recall on the next turn, adopting only the successful preparation", async () => {
		const session = await startSession(
			hsSettings({ "hindsight.mentalModelsEnabled": false, "hindsight.recallCooldownMs": 0 }),
			{ sessionId: "s-failed-recall" },
		);
		vi.spyOn(HindsightApi.prototype, "recall")
			.mockRejectedValueOnce(new Error("recall request timed out after 30s"))
			.mockResolvedValue({ results: [{ id: "0", text: "The deploy host is alpha-7." }] } as never);

		const first = await hindsightBackend.beforeAgentStartPrompt?.(session as never, "first prompt");
		expect(first?.context).toBeUndefined();
		expect(typeof first?.commit).toBe("function");
		expect(state(session).hasRecalledForFirstTurn).toBe(false);

		const second = await hindsightBackend.beforeAgentStartPrompt?.(session as never, "second prompt");
		expect(second?.context).toContain("alpha-7");
		expect(state(session).hasRecalledForFirstTurn).toBe(false);
		expect(first?.commit()).toBe(false);
		expect(state(session).hasRecalledForFirstTurn).toBe(false);
		expect(second?.commit()).toBe(true);
		expect(state(session).hasRecalledForFirstTurn).toBe(true);
		expect(await hindsightBackend.beforeAgentStartPrompt?.(session as never, "third prompt")).toBeUndefined();
	});

	it("adopts a successful empty recall once instead of treating it as a retryable failure", async () => {
		const session = await startSession(hsSettings({ "hindsight.mentalModelsEnabled": false }), {
			sessionId: "s-empty-recall",
		});
		const recall = stubRecall();
		const prepared = await hindsightBackend.beforeAgentStartPrompt?.(session as never, "first prompt");
		expect(prepared?.context).toBeUndefined();
		expect(prepared?.commit()).toBe(true);
		expect(state(session).hasRecalledForFirstTurn).toBe(true);
		expect(await hindsightBackend.beforeAgentStartPrompt?.(session as never, "second prompt")).toBeUndefined();
		expect(recall).toHaveBeenCalledTimes(1);
	});

	it("places the <mental_models> block above the <memories> recall block in developer instructions", async () => {
		const settings = hsSettings({ "hindsight.mentalModelsEnabled": true });
		const session = await startSession(settings, { sessionId: "s-order" });
		state(session).mentalModelsSnippet = "<mental_models>\n# User Preferences\nprefers tabs\n</mental_models>";
		state(session).lastRecallSnippet = "<memories>\nrecalled fact\n</memories>";

		// A prompt build renders them for the tools its request offers; the instructions name only those.
		const prompt = renderMemoryInstructions(
			await hindsightBackend.buildDeveloperInstructions("/tmp", "/tmp", settings, session as never),
			{ toolRefs: { recall: "recall", retain: "retain" } },
		);
		expect(prompt).toContain("Use `recall` proactively");
		expect(prompt).toContain("Use `retain` to record");
		// The static instructions mention the tags too; match the injected block opener (tag + newline).
		const mmIdx = prompt!.indexOf("<mental_models>\n");
		expect(mmIdx).toBeGreaterThanOrEqual(0);
		expect(mmIdx).toBeLessThan(prompt!.indexOf("<memories>\n"));
	});

	it("reloadMentalModelsForSession refreshes the cached snippet and base prompt", async () => {
		const listSpy = vi.spyOn(HindsightApi.prototype, "listMentalModels").mockResolvedValue({ items: [] } as never);
		const session = await startSession(hsSettings({ "hindsight.mentalModelsEnabled": true }), { sessionId: "s-ttl" });
		await state(session).mentalModelsLoadPromise;
		const st = state(session);
		expect(st.mentalModelsSnippet).toBeUndefined();
		const staleLoadedAt = st.mentalModelsLoadedAt! - 1000;
		st.mentalModelsLoadedAt = staleLoadedAt;
		const callsBefore = session.proposeHeadRefresh.mock.calls.length;

		listSpy.mockResolvedValue({
			items: [
				{ id: "user-preferences", bank_id: st.bankId, name: "User Preferences", content: "prefers concise prose" },
			],
		} as never);
		expect(await reloadMentalModelsForSession(session as never)).toBe(true);
		expect(st.mentalModelsSnippet).toMatch(/# User Preferences[\s\S]*prefers concise prose/);
		expect(st.mentalModelsLoadedAt).toBeGreaterThan(staleLoadedAt);
		expect(session.proposeHeadRefresh.mock.calls.length).toBeGreaterThan(callsBefore);
	});
});

describe("hindsightBackend.clear", () => {
	it("drops every registered session state without deleting server-side mental models", async () => {
		vi.spyOn(HindsightApi.prototype, "listMentalModels").mockResolvedValue({ items: [] } as never);
		const deleteSpy = vi.spyOn(HindsightApi.prototype, "deleteMentalModel").mockResolvedValue(true);
		const session = await startSession(hsSettings({ "hindsight.mentalModelsEnabled": true }), { sessionId: "s7" });
		expect(session.getHindsightSessionState()).toBeDefined();

		await hindsightBackend.clear("/tmp", "/tmp", session as never);
		expect(session.getHindsightSessionState()).toBeUndefined();
		expect(deleteSpy).not.toHaveBeenCalled();
	});
});

describe("hindsightBackend live bank routing (#1902)", () => {
	it.each([
		{
			name: "bankId changes",
			key: "hindsight.bankId",
			from: "omp",
			to: "Minigames",
			before: "omp",
			after: "Minigames",
		},
		{
			name: "scoping changes",
			key: "hindsight.scoping",
			from: "global",
			to: "per-project",
			before: "omp",
			after: "omp-proj",
		},
		{
			name: "bankId is rewritten unchanged",
			key: "hindsight.bankId",
			from: "omp",
			to: "omp",
			before: "omp",
			after: undefined,
		},
	] as const)(
		"rebuilds the primary state only when the routing really changes: $name",
		async ({ key, from, to, before, after }) => {
			const set = (value: string) =>
				key === "hindsight.bankId"
					? cfgHindsightBankId.set(settings, value)
					: cfgHindsightScoping.set(settings, value as HindsightScoping);
			// Seed via `set` (not `isolated` overrides): live config writes land in `#global`.
			const settings = hsSettings();
			cfgHindsightScoping.set(settings, "global");
			set(from);
			const session = await startSession(settings, { sessionId: "s-rebuild", cwd: "/work/proj" });
			const initial = state(session);
			expect(initial.bankId).toBe(before);
			expect(initial.retainTags).toBeUndefined();

			set(to);
			await hindsightBackend.applySettings!(session as never, [key]);

			if (after === undefined) {
				expect(state(session)).toBe(initial);
			} else {
				expect(state(session).bankId).toBe(after);
				expect(state(session)).not.toBe(initial);
			}
		},
	);

	// `fetch` reads the URL as a URL and the client drops trailing slashes, so a respelled server is the same one: a
	// rebuild would recall afresh and withdraw the recall the system prompt carries, rewriting the cached prompt.
	it("does not rebuild when hindsight.apiUrl is respelled for the same server", async () => {
		vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
		const settings = Settings.isolated({ "memory.backend": "hindsight" });
		cfgHindsightApiUrl.set(settings, "http://localhost:8888");
		const session = makeFakeSession({ sessionId: "s-respelled", settings });

		await hindsightBackend.start({
			session: session as never,
			settings,
			modelRegistry: {} as never,
			agentDir: "/tmp",
			taskDepth: 0,
		});

		const initial = session.getHindsightSessionState();
		cfgHindsightApiUrl.set(settings, "HTTP://LocalHost:8888/");
		await hindsightBackend.applySettings!(session as never, ["hindsight.apiUrl"]);

		expect(session.getHindsightSessionState()).toBe(initial);
		expect(session.withdrawMemoryRecall).not.toHaveBeenCalled();
	});

	// A key in `hindsight.apiUrl` (its userinfo or a query parameter) reaches the server with each request, so a
	// running session whose key changes installs a new client. A recorded recall names the server without the key
	// (`hindsightRecordedServer`), so its scope stays the same. The two server names differ in one call: these tests
	// fail if `hindsightServer` drops the key, or if the recorded scope keeps it.
	describe("with a key in hindsight.apiUrl", () => {
		/** A session started with a keyed `hindsight.apiUrl`, and the state it installed. */
		interface KeyedRun {
			settings: Settings;
			session: { getHindsightSessionState(): HindsightSessionState | undefined; withdrawMemoryRecall: unknown };
			initial: HindsightSessionState | undefined;
		}

		async function startWith(url: string): Promise<KeyedRun> {
			vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
			const settings = Settings.isolated({ "memory.backend": "hindsight" });
			cfgHindsightApiUrl.set(settings, url);
			const session = makeFakeSession({ sessionId: "s-url-key", settings });
			await hindsightBackend.start({
				session: session as never,
				settings,
				modelRegistry: {} as never,
				agentDir: "/tmp",
				taskDepth: 0,
			});
			const initial = session.getHindsightSessionState();
			expect(initial).toBeDefined();
			return { settings, session, initial };
		}

		async function moveTo(run: KeyedRun, url: string): Promise<HindsightSessionState | undefined> {
			cfgHindsightApiUrl.set(run.settings, url);
			await hindsightBackend.applySettings!(run.session as never, ["hindsight.apiUrl"]);
			return run.session.getHindsightSessionState();
		}

		it("installs a new client when only the query key changes", async () => {
			const run = await startWith(keyedApiUrl("hs-user", "hs-url-secret", "hs-query-secret"));
			const next = await moveTo(run, keyedApiUrl("hs-user", "hs-url-secret", "hs-query-other"));
			expect(next).toBeDefined();
			expect(next).not.toBe(run.initial);
		});

		it("installs a new client when only the userinfo password changes", async () => {
			const run = await startWith(keyedApiUrl("hs-user", "hs-url-secret", "hs-query-secret"));
			const next = await moveTo(run, keyedApiUrl("hs-user", "hs-url-other", "hs-query-secret"));
			expect(next).toBeDefined();
			expect(next).not.toBe(run.initial);
		});

		it("keeps the client when the URL is respelled with the same key", async () => {
			const original = keyedApiUrl("hs-user", "hs-url-secret", "hs-query-secret");
			const run = await startWith(original);
			// The same server and key, with the scheme and host in capitals and the default path dropped.
			const respelled = original.replace("http://", "HTTP://").replace("@localhost:8888/", "@LocalHost:8888");
			expect(respelled).not.toBe(original);
			expect(await moveTo(run, respelled)).toBe(run.initial);
			expect(run.session.withdrawMemoryRecall).not.toHaveBeenCalled();
		});

		it("records a recall scope that holds no key and is the same under another key", () => {
			const scope = { bankId: "omp", recallTags: undefined, recallTagsMatch: undefined };
			const configOf = (url: string) => {
				const settings = Settings.isolated({ "memory.backend": "hindsight" });
				cfgHindsightApiUrl.set(settings, url);
				return loadHindsightConfig(settings);
			};
			const first = hindsightRecallScope(
				configOf(keyedApiUrl("hs-user", "hs-url-secret", "hs-query-secret")),
				scope,
			);
			const second = hindsightRecallScope(configOf(keyedApiUrl("other", "other-secret", "other-key")), scope);
			const plain = hindsightRecallScope(configOf("http://localhost:8888"), scope);
			for (const secret of ["hs-user", "hs-url-secret", "hs-query-secret"]) expect(first).not.toContain(secret);
			expect(first).toBe(second);
			expect(first).toBe(plain);
			// Another server is another scope.
			expect(hindsightRecallScope(configOf("http://elsewhere:8888"), scope)).not.toBe(plain);
		});
	});

	it("applies a mid-session recall budget change to the next recall", async () => {
		const recallSpy = stubRecall();
		const settings = hsSettings({ "hindsight.mentalModelsEnabled": false });
		cfgHindsightRecallBudget.set(settings, "low");
		const session = await startSession(settings, { sessionId: "s-budget" });

		cfgHindsightRecallBudget.set(settings, "high");
		await hindsightBackend.applySettings!(session as never, ["hindsight.recallBudget"]);
		await state(session).recallForCompaction([{ role: "user", content: "deploy policy?" }]);

		expect(recallSpy).toHaveBeenCalledTimes(1);
		expect(recallSpy.mock.calls[0][2]).toMatchObject({ budget: "high" });
	});

	it.each([
		{
			scoping: "per-project",
			bankId: "Minigames",
			cwd: "/work/_NEW_XenGameKit",
			before: "Minigames-_new_xengamekit",
			after: "omp-_new_xengamekit",
		},
		{
			scoping: "global",
			bankId: "Minigames-_NEW_XenGameKit",
			cwd: "/tmp",
			before: "Minigames-_NEW_XenGameKit",
			after: "omp",
		},
	])(
		"routes future retains to the default bank when bankId is reset to blank ($scoping)",
		async ({ scoping, bankId, cwd, before, after }) => {
			const retainBatchSpy = stubRetainBatch();
			const settings = hsSettings();
			cfgHindsightScoping.set(settings, scoping);
			cfgHindsightBankId.set(settings, bankId);
			const session = await startSession(settings, { sessionId: "s-reset", cwd });
			const initial = state(session);
			expect(initial.bankId).toBe(before);

			// `settings.set(path, "")` is what the TUI does for an emptied text input.
			await applyBankId(session, settings, "");
			expect(state(session)).not.toBe(initial);
			expect(state(session).bankId).toBe(after);

			await retainAndFlush(session, "post-reset fact");
			expect(retainBatchSpy).toHaveBeenCalledTimes(1);
			expect(retainBatchSpy.mock.calls[0][0]).toBe(after);
		},
	);

	it("coalesces synchronous routing edits so rebuilt states do not leak agent listeners", async () => {
		const retainSpy = vi.spyOn(HindsightApi.prototype, "retain").mockResolvedValue({} as never);
		const settings = hsSettings({ "hindsight.retainEveryNTurns": 1 });
		cfgHindsightBankId.set(settings, "omp");
		cfgHindsightScoping.set(settings, "global");
		const session = await startSession(settings, {
			sessionId: "s-coalesce",
			cwd: "/work/proj",
			entries: [
				{ role: "user", text: "remember this routing coalesce fact" },
				{ role: "assistant", text: "acknowledged routing coalesce fact" },
			],
		});
		expect(session.listenerCount()).toBe(1);

		// Rebuild requests landing before the first async flush resumes collapse into one rebuild.
		cfgHindsightBankIdPrefix.set(settings, "live");
		const edits = [hindsightBackend.applySettings!(session as never, ["hindsight.bankIdPrefix"])];
		edits.push(applyBankId(session, settings, "Minigames"));
		cfgHindsightScoping.set(settings, "per-project");
		edits.push(hindsightBackend.applySettings!(session as never, ["hindsight.scoping"]));
		await Promise.all(edits);

		expect(state(session).bankId).toBe("live-Minigames-proj");
		expect(session.listenerCount()).toBe(1);

		session.emit({ type: "agent_end", messages: [] });
		await Bun.sleep(0);
		expect(retainSpy).toHaveBeenCalledTimes(1);
		expect(retainSpy.mock.calls[0][0]).toBe("live-Minigames-proj");
	});

	it("creates the bank before mental-model bootstrap even when bankMission is blank", async () => {
		const callOrder: string[] = [];
		for (const method of ["createBank", "listMentalModels", "createMentalModel"] as const) {
			vi.spyOn(HindsightApi.prototype, method).mockImplementation(async () => {
				callOrder.push(method);
				return (method === "listMentalModels" ? { items: [] } : {}) as never;
			});
		}
		const session = await startSession(
			hsSettings({
				"hindsight.mentalModelsEnabled": true,
				"hindsight.mentalModelAutoSeed": true,
				"hindsight.bankMission": "",
			}),
			{ sessionId: "s-bank-first" },
		);
		await state(session).mentalModelsLoadPromise;

		// Otherwise a mental-model POST lands against a never-created bank and FK-fails.
		expect(callOrder[0]).toBe("createBank");
	});
});

describe("hindsightBackend cwd rebind", () => {
	const hindsightRan = { memoryRan: true };

	it("routes the destination project's bank before the move completes", async () => {
		const retainBatchSpy = stubRetainBatch();
		const settings = hsSettings();
		cfgHindsightScoping.set(settings, "per-project");
		const deps = { sessionId: "s-cwd-move", cwd: "/work/source" };
		const session = await startSession(settings, deps);
		expect(state(session).bankId).toBe("omp-source");

		deps.cwd = "/work/destination";
		await rebindMemoryBackendForCwd(session as never, hindsightRan);
		// No extra yield after rebind: the next retain must already use the destination.
		expect(state(session).bankId).toBe("omp-destination");
		await retainAndFlush(session, "fact from the destination project");
		expect(retainBatchSpy.mock.calls.map(call => call[0])).toEqual(["omp-destination"]);
	});

	it.each([
		["hindsight.bankMission", cfgHindsightBankMission],
		["hindsight.retainMission", cfgHindsightRetainMission],
	] as const)("updates a confirmed bank when %s changes", async (_missionId, missionSetting) => {
		const createBank = vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
		stubRetainBatch();
		const session = await startSession(
			hsSettings({
				"hindsight.scoping": "global",
				"hindsight.bankMission": "original reflect mission",
				"hindsight.retainMission": "original retain mission",
				"hindsight.mentalModelsEnabled": false,
			}),
			{ sessionId: "mission-move", cwd: "/work/source" },
		);
		try {
			const bankId = state(session).bankId;
			await retainAndFlush(session, "source fact");
			expect(createBank).toHaveBeenCalledTimes(1);

			missionSetting.override(session.settings as Settings, "destination mission");
			await rebindMemoryBackendForCwd(session as never, hindsightRan);
			await retainAndFlush(session, "destination fact");

			expect(createBank).toHaveBeenCalledTimes(2);
			expect(createBank).toHaveBeenLastCalledWith(bankId, {
				reflectMission:
					missionSetting === cfgHindsightBankMission ? "destination mission" : "original reflect mission",
				retainMission:
					missionSetting === cfgHindsightRetainMission ? "destination mission" : "original retain mission",
			});
		} finally {
			session.getHindsightSessionState()?.dispose();
		}
	});

	/** Parks the first outgoing retain-queue flush until `gate` resolves; later flushes pass through. */
	function parkFirstFlush(failure?: Error) {
		const parked = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let flushes = 0;
		vi.spyOn(HindsightRetainQueue.prototype, "flush").mockImplementation(async () => {
			if (++flushes > 1) return;
			parked.resolve();
			await gate.promise;
			if (failure) throw failure;
		});
		return { parked: parked.promise, release: gate.resolve };
	}

	it("honors a rebuild requested while the previous one is still in flight", async () => {
		const settings = hsSettings();
		cfgHindsightScoping.set(settings, "global");
		const session = await startSession(settings, { sessionId: "s-cwd-inflight", cwd: "/work/source" });
		const { parked, release } = parkFirstFlush();

		const firstEdit = applyBankId(session, settings, "first");
		await parked;
		const secondEdit = applyBankId(session, settings, "second");
		release();
		await rebindMemoryBackendForCwd(session as never, hindsightRan);
		await Promise.all([firstEdit, secondEdit]);
		expect(state(session).bankId).toBe("second");

		const settledState = state(session);
		let thirdEdit: Promise<void> | undefined;
		vi.spyOn(session, "getHindsightSessionState").mockImplementationOnce(() => {
			// Three microtasks land after loop retirement but before rebind resolves.
			queueMicrotask(() =>
				queueMicrotask(() =>
					queueMicrotask(() => {
						thirdEdit = applyBankId(session, settings, "third");
					}),
				),
			);
			return settledState;
		});
		await rebindMemoryBackendForCwd(session as never, hindsightRan);
		expect(state(session).bankId).toBe("third");
		await thirdEdit;
		state(session).dispose();
	});

	it("clears a failed attempt once a coalesced retry completes the transition", async () => {
		const settings = hsSettings({ "hindsight.mentalModelsEnabled": false });
		cfgHindsightScoping.set(settings, "global");
		const session = await startSession(settings, { sessionId: "s-cwd-retry", cwd: "/work/source" });
		// Fails before the outgoing state is replaced, so the destination route is still unbuilt.
		const { parked, release } = parkFirstFlush(new Error("outgoing flush failed"));
		try {
			const edit = applyBankId(session, settings, "destination");
			await parked;
			// Coalesces onto the doomed attempt; the retry clears the failure for both.
			const move = rebindMemoryBackendForCwd(session as never, hindsightRan);
			release();
			await Promise.all([edit, move]);
			expect(state(session).bankId).toBe("destination");
		} finally {
			session.getHindsightSessionState()?.dispose();
		}
	});
});

it("delivers a queued retain even when the session pointer clears before the flush (#1902)", async () => {
	const retainBatchSpy = stubRetainBatch();
	const session = await startSession(hsSettings({ "hindsight.bankId": "omp" }), { sessionId: "s-dispose-flush" });
	const st = state(session);
	await st.enqueueRetain("call-durable", [{ content: "durable fact", context: "test context" }]);

	session.setHindsightSessionState(undefined);
	await st.flushRetainQueue();
	st.dispose();

	expect(retainBatchSpy).toHaveBeenCalledTimes(1);
	const [bankId, items] = retainBatchSpy.mock.calls[0];
	expect(bankId).toBe("omp");
	expect(items).toHaveLength(1);
	expect(items[0].content).toBe("durable fact");
	expect(items[0].timestamp).toBeInstanceOf(Date);
});

it("delivers a real Hindsight retry after new content without changing the answered system prompt", async () => {
	using dir = TempDir.createSync("@hindsight-late-recall-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const recall = vi
		.spyOn(HindsightApi.prototype, "recall")
		.mockRejectedValueOnce(new Error("memory server unavailable"))
		.mockResolvedValue({ results: [{ id: "late-host", text: "The deploy host is alpha-7." }] } as never);
	const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
	const authStorage = createInMemoryAuthStorage();
	let session: AgentSession | undefined;
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's prefix-bound model");
		({ session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			model,
			settings: hsSettings({
				"providers.cacheRetention": "long",
				"compaction.enabled": false,
				"hindsight.mentalModelsEnabled": false,
				"hindsight.autoRetain": false,
				"hindsight.recallCooldownMs": 0,
			}),
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		}));
		await session.prompt("Where is the deploy host?");
		await session.prompt("Try the memory server again.");
		await session.refreshBaseSystemPrompt();
		await session.prompt("And now?");
		const [first, second, third] = gateway.requests;
		if (!first || !second || !third) throw new Error("Expected three requests");
		expect(recall).toHaveBeenCalledTimes(2);
		expect(withoutCacheControl(first.system)).not.toContain("alpha-7");
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(second.messages.slice(first.messages.length))).toContain("alpha-7");
		expect(continuesCachedPrompt(first, second)).toBe(true);
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
		expect(continuesCachedPrompt(second, third)).toBe(true);
	} finally {
		await session?.dispose();
		authStorage.close();
		gateway.restore();
	}
}, 30_000);

it("tells the model to use only the memory tools the request offers", async () => {
	using dir = TempDir.createSync("@hindsight-instruction-tools-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	vi.spyOn(HindsightApi.prototype, "recall").mockResolvedValue({ results: [] } as never);
	const gateway = mockGatewayFetch(turn => answer(turn));
	const authStorage = createInMemoryAuthStorage();
	const sessions: AgentSession[] = [];
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's prefix-bound model");
		// Each session registers the memory tools; its requests offer none of them, then `recall`, then all three. A
		// session keeps its bound prompt across a tool change, so each roster gets its own session.
		const rosters = [["read"], ["read", "recall"], ["read", "recall", "retain", "reflect"]];
		// What `/memory view` shows: the backend's block for the session's own tools, with no prompt build's list.
		const viewed: string[][] = [];
		for (const [index, toolNames] of rosters.entries()) {
			const settings = hsSettings({
				"compaction.enabled": false,
				"hindsight.mentalModelsEnabled": false,
				"hindsight.autoRetain": false,
			});
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager: SessionManager.create(dir.path(), dir.join(`sessions-${index}`)),
				authStorage,
				modelRegistry,
				model,
				settings,
				toolNames,
				contextFiles: [],
				skills: [],
			});
			sessions.push(session);
			await session.prompt("Say ok.");
			const view = await viewMemoryInstructions(hindsightBackend, dir.path(), dir.path(), settings, session);
			viewed.push(namedBuiltinTools(memoryBlock(view ?? "")));
		}
		const memoryTools = ["recall", "reflect", "retain"];
		const offered = gateway.requests.map(request => (request.tools ?? []).map(tool => tool.name));
		expect(offered.map(names => names.filter(name => memoryTools.includes(name)).sort())).toEqual([
			[],
			["recall"],
			["recall", "reflect", "retain"],
		]);
		const expected = [[], ["recall"], ["recall", "retain", "reflect"]];
		expect(gateway.requests.map(request => namedBuiltinTools(memoryBlock(textOf(request.system))))).toEqual(expected);
		expect(viewed).toEqual(expected);
	} finally {
		for (const session of sessions) await session.dispose();
		authStorage.close();
		gateway.restore();
	}
}, 30_000);

it("hands the advisor the memory the primary prompt carries, from one read of the session's state", async () => {
	using dir = TempDir.createSync("@hindsight-advisor-snapshot-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	vi.spyOn(HindsightApi.prototype, "recall").mockResolvedValue({ results: [] } as never);
	const gateway = mockGatewayFetch(turn => answer(turn));
	const authStorage = createInMemoryAuthStorage();
	let session: AgentSession | undefined;
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's prefix-bound model");
		const settings = hsSettings({
			"advisor.enabled": true,
			"compaction.enabled": false,
			"hindsight.mentalModelsEnabled": false,
			"hindsight.autoRetain": false,
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const started = Promise.withResolvers<void>();
		const realStart = hindsightBackend.start;
		vi.spyOn(hindsightBackend, "start").mockImplementation(async options => {
			await realStart.call(hindsightBackend, options);
			started.resolve();
		});
		({ session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			model,
			settings,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		}));
		await started.promise;
		const hindsight = session.getHindsightSessionState();
		if (!hindsight) throw new Error("Expected a Hindsight session state");
		// The mental models change after every read, as a reload may publish new ones while a prompt builds.
		let reads = 0;
		const marker = () => `<mental_models>\nDecision marker ${reads}.\n</mental_models>`;
		hindsight.mentalModelsSnippet = marker();
		const build = hindsightBackend.buildDeveloperInstructions;
		vi.spyOn(hindsightBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(hindsightBackend, args);
			reads++;
			hindsight.mentalModelsSnippet = marker();
			return instructions;
		});
		await session.refreshBaseSystemPrompt();
		const decision = (text: string) => /Decision marker \d+\./.exec(text)?.[0];
		const primary = decision(session.agent.state.systemPrompt.join("\n"));
		expect(primary).toBeDefined();
		// A live advisor takes the block the build handed it at its next runtime build, as `/advisor` off and on makes.
		expect([session.toggleAdvisorEnabled(), session.toggleAdvisorEnabled()]).toEqual([false, true]);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		const context = /<memory-context>\n[\s\S]*?\n<\/memory-context>/.exec(
			advisor.state.systemPrompt.join("\n\n"),
		)?.[0];
		expect(decision(context ?? "")).toBe(primary);
	} finally {
		await session?.dispose();
		authStorage.close();
		gateway.restore();
	}
}, 30_000);

it("keeps a newer failure paused after a stale first-turn success, then delivers recovery outside the cached prefix", async () => {
	using dir = TempDir.createSync("@hindsight-cooldown-late-recall-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const failedAt = Date.parse("2026-01-01T00:00:00.000Z");
	setSystemTime(failedAt);
	const entered = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<RecallResponse>();
	const started = Promise.withResolvers<void>();
	const start = hindsightBackend.start;
	vi.spyOn(hindsightBackend, "start").mockImplementation(async options => {
		await start.call(hindsightBackend, options);
		started.resolve();
	});
	const recall = vi
		.spyOn(HindsightApi.prototype, "recall")
		.mockImplementationOnce(() => {
			entered.resolve();
			return pending.promise;
		})
		.mockRejectedValueOnce(new Error("memory server unavailable"))
		.mockResolvedValue({ results: [{ id: "current-host", text: "The current deploy host is beta-9." }] });
	const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
	const authStorage = createInMemoryAuthStorage();
	let session: AgentSession | undefined;
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's prefix-bound model");
		({ session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			model,
			settings: hsSettings({
				"providers.cacheRetention": "long",
				"compaction.enabled": false,
				"hindsight.mentalModelsEnabled": false,
				"hindsight.autoRetain": false,
			}),
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		}));
		await started.promise;
		const runtime = session.getHindsightSessionState();
		if (!runtime) throw new Error("Expected Hindsight to start");
		const stale = runtime.beforeAgentStartPrompt("Where was the old deploy host?");
		await entered.promise;
		runtime.resetConversationTracking();

		await session.prompt("Where is the current deploy host?");
		expect(recall).toHaveBeenCalledTimes(2);
		expect(runtime.hasRecalledForFirstTurn).toBe(true);
		const afterFailure = session.sessionManager.getBranch();
		expect(
			afterFailure.filter(
				entry =>
					entry.type === "custom" &&
					(entry.customType === "memory_recall" || entry.customType === "memory_recall_failure"),
			),
		).toEqual([]);

		pending.resolve({ results: [{ id: "old-host", text: "The old deploy host was alpha-7." }] });
		expect(await stale).toBeUndefined();
		expect(session.sessionManager.getBranch()).toEqual(afterFailure);

		setSystemTime(failedAt + runtime.config.recallCooldownMs - 1);
		await session.prompt("The memory server has recovered, but the pause still runs.");
		expect(recall).toHaveBeenCalledTimes(2);
		expect(gateway.requests).toHaveLength(2);
		for (const request of gateway.requests) {
			expect(withoutCacheControl(request)).not.toContain("beta-9");
			expect(withoutCacheControl(request)).not.toContain("alpha-7");
		}

		setSystemTime(failedAt + runtime.config.recallCooldownMs);
		await session.prompt("Try the memory server after the pause.");
		await session.refreshBaseSystemPrompt();
		await session.prompt("Keep using the recovered memory.");
		expect(recall).toHaveBeenCalledTimes(3);
		expect(gateway.requests).toHaveLength(4);
		const [first, paused, recovered, rebuilt] = gateway.requests;
		if (!first || !paused || !recovered || !rebuilt) throw new Error("Expected four requests");
		for (const request of [paused, recovered, rebuilt]) {
			expect(withoutCacheControl(request.system)).toBe(withoutCacheControl(first.system));
			expect(withoutCacheControl(request)).not.toContain("alpha-7");
		}
		expect(continuesCachedPrompt(first, paused)).toBe(true);
		expect(continuesCachedPrompt(paused, recovered)).toBe(true);
		expect(continuesCachedPrompt(recovered, rebuilt)).toBe(true);
		expect(withoutCacheControl(recovered.messages.slice(paused.messages.length))).toContain("beta-9");
		expect(findDeliveredRecall(session.sessionManager.getBranchView())).toContain("beta-9");
		expect(runtime.lastRecallSnippet).toContain("beta-9");
	} finally {
		pending.resolve({ results: [] });
		await session?.dispose();
		authStorage.close();
		gateway.restore();
	}
}, 30_000);
