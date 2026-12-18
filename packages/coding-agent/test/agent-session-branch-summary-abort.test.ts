import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type NavigateTreeResult } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	ModelRouter,
	type RouteAnswer,
	type RouteCandidate,
	type RouteRequest,
} from "@oh-my-pi/pi-coding-agent/session/model-router";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// An abort of a branch summary that lands before the summarizer starts (while its route is chosen)
// cancels the navigation as an abort during the summary does, and sends nothing.
describe("AgentSession branch summary abort before the summarizer starts", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			vi.restoreAllMocks();
			session = undefined;
			authStorage = undefined;
		}
	});

	it("returns cancelled and aborted, sends no summary request, and leaves the tree as it was", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-6");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		const assistant = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		const firstUser = sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("first answer"));
		sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("second answer"));
		const entriesBefore = sessionManager.getEntries().length;
		const leafBefore = sessionManager.getLeafId();

		const summarize = vi.spyOn(compactionModule, "generateBranchSummary");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				// The abort lands while navigateTree holds its abort controller and has not chosen the summary's route.
				emit: async (event: { type: string }) => {
					if (event.type === "session_before_tree") session?.abortBranchSummary();
					return undefined;
				},
				emitBeforeAgentStart: async () => undefined,
			} as never,
		});

		const result = await session.navigateTree(firstUser, { summarize: true });

		expect(result).toEqual({ cancelled: true, aborted: true });
		expect(summarize).not.toHaveBeenCalled();
		expect(sessionManager.getEntries()).toHaveLength(entriesBefore);
		expect(sessionManager.getLeafId()).toBe(leafBefore);
	});

	it("cancels only its own navigation when aborted before the nested navigation starts", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-6");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		const assistant = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		const firstUser = sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("first answer"));
		const secondUser = sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("second answer"));

		vi.spyOn(compactionModule, "generateBranchSummary").mockImplementation(async () => ({
			summary: "child summary",
		}));
		// The child's session_before_tree hook holds until the parent has handled its abort.
		const childAtHook = Promise.withResolvers<void>();
		const releaseChild = Promise.withResolvers<void>();
		let treeHooks = 0;
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async (event: { type: string }) => {
					if (event.type === "session_before_tree" && ++treeHooks === 2) {
						childAtHook.resolve();
						await releaseChild.promise;
					}
					return undefined;
				},
				emitBeforeAgentStart: async () => undefined,
			} as never,
		});
		const activeSession = session;

		// The parent's route choice: abort the parent, start the child from inside it (a nested navigation), let the
		// child install its own abort controller, then answer that the parent's choice was aborted. The child's own
		// route choice is the router's.
		const choose = ModelRouter.prototype.choose;
		let child: Promise<NavigateTreeResult> | undefined;
		let routeChoices = 0;
		vi.spyOn(ModelRouter.prototype, "choose").mockImplementation(async function <T extends RouteCandidate>(
			this: ModelRouter,
			request: RouteRequest<T>,
		): Promise<RouteAnswer<T>> {
			if (++routeChoices > 1) return choose.bind(this)(request);
			activeSession.abortBranchSummary();
			child = activeSession.navigateTree(secondUser, { summarize: true });
			await childAtHook.promise;
			return { kind: "aborted" };
		});

		// The child resumes only once the parent has handled its abort and returned.
		const parent = await activeSession
			.navigateTree(firstUser, { summarize: true })
			.finally(() => releaseChild.resolve());
		if (!child) throw new Error("The parent's route choice did not start the child navigation");
		const childResult = await child;

		expect(parent).toEqual({ cancelled: true, aborted: true });
		expect(childResult.cancelled).toBe(false);
		expect(childResult.summaryEntry?.summary).toContain("child summary");
	});
});

/**
 * Esc in `/tree` and RPC `abort_branch_summary` call `abortBranchSummary()` while the user waits on a navigation, and a
 * navigation's `session_before_tree` hook can start navigations of its own. One Esc stops every navigation still
 * running, whichever finished, was vetoed or is still waiting at its hook. No model call: the summarizer is mocked,
 * holds until its signal aborts (an Esc) or the test lets it finish, and reports an abort as the real one does.
 */
describe("AgentSession branch summary abort across nested navigations", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			vi.restoreAllMocks();
			session = undefined;
			authStorage = undefined;
		}
	});

	interface SummaryCall {
		/** Resolves once the summarizer is running with this navigation's signal. */
		readonly started: PromiseWithResolvers<void>;
		/** Lets the summarizer finish unless its signal aborted first. */
		readonly finish: PromiseWithResolvers<void>;
		readonly text: string;
	}

	/**
	 * A three-turn session whose navigations run `hook` at `session_before_tree` (with the hook's call number, 1 for the
	 * first navigation, and the event, whose `signal` is that navigation's) and `onTree`, when given, at `session_tree`
	 * (after the navigation has committed), and whose nth summary is `calls[n - 1]`.
	 */
	async function createHarness(
		calls: SummaryCall[],
		hook: (call: number, session: AgentSession, event: { signal?: AbortSignal }) => Promise<unknown>,
		onTree?: (session: AgentSession) => Promise<void>,
	): Promise<{ session: AgentSession; users: string[]; sessionManager: SessionManager }> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-6");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		const users: string[] = [];
		for (const turn of ["first", "second", "third"]) {
			users.push(sessionManager.appendMessage({ role: "user", content: turn, timestamp: Date.now() }));
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `${turn} answer` }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "stop",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			});
		}
		let summaries = 0;
		vi.spyOn(compactionModule, "generateBranchSummary").mockImplementation(async (_entries, options) => {
			const call = calls[summaries++];
			if (!call) throw new Error(`Unexpected summary ${summaries}`);
			const signal = options.signal;
			call.started.resolve();
			const aborted = Promise.withResolvers<void>();
			if (signal?.aborted) aborted.resolve();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await Promise.race([aborted.promise, call.finish.promise]);
			return signal?.aborted ? { aborted: true } : { summary: call.text };
		});
		let hooks = 0;
		const activeSession = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree" || (type === "session_tree" && !!onTree),
				emit: async (event: { type: string; signal?: AbortSignal }) => {
					if (event.type === "session_before_tree") return hook(++hooks, activeSession, event);
					if (event.type === "session_tree") await onTree?.(activeSession);
					return undefined;
				},
				emitBeforeAgentStart: async () => undefined,
			} as never,
		});
		session = activeSession;
		return { session: activeSession, users, sessionManager };
	}

	function summaryCall(text: string): SummaryCall {
		return { started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>(), text };
	}

	it("reaches the outer navigation after a navigation its hook awaited has finished", async () => {
		const inner = summaryCall("inner summary");
		const outer = summaryCall("outer summary");
		inner.finish.resolve();
		let innerResult: NavigateTreeResult | undefined;
		const { session, users } = await createHarness([inner, outer], async (call, active) => {
			if (call === 1) innerResult = await active.navigateTree(users[1], { summarize: true });
			return undefined;
		});

		const outerNavigation = session.navigateTree(users[0], { summarize: true });
		await outer.started.promise;
		session.abortBranchSummary();

		expect(await outerNavigation).toEqual({ cancelled: true, aborted: true });
		expect(innerResult?.summaryEntry?.summary).toContain("inner summary");
	});

	it("reaches a navigation still running after the navigation that started it has finished", async () => {
		const outer = summaryCall("outer summary");
		const inner = summaryCall("inner summary");
		outer.finish.resolve();
		const outerDone = Promise.withResolvers<void>();
		let innerNavigation: Promise<NavigateTreeResult> | undefined;
		const { session, users } = await createHarness([outer, inner], async (call, active) => {
			// The outer hook starts the inner navigation without awaiting it; the inner one waits at its own hook until the
			// outer navigation has returned.
			if (call === 1) innerNavigation = active.navigateTree(users[1], { summarize: true });
			if (call === 2) await outerDone.promise;
			return undefined;
		});

		const outerResult = await session.navigateTree(users[0], { summarize: true }).finally(() => outerDone.resolve());
		if (!innerNavigation) throw new Error("The outer hook did not start the inner navigation");
		await inner.started.promise;
		session.abortBranchSummary();

		expect(outerResult.summaryEntry?.summary).toContain("outer summary");
		expect(await innerNavigation).toEqual({ cancelled: true, aborted: true });
	});

	it("reaches the outer navigation after a navigation its hook awaited was vetoed", async () => {
		const outer = summaryCall("outer summary");
		let innerResult: NavigateTreeResult | undefined;
		const { session, users } = await createHarness([outer], async (call, active) => {
			if (call === 1) innerResult = await active.navigateTree(users[1], { summarize: true });
			return call === 2 ? { cancel: true } : undefined;
		});

		const outerNavigation = session.navigateTree(users[0], { summarize: true });
		await outer.started.promise;
		session.abortBranchSummary();

		expect(innerResult).toEqual({ cancelled: true });
		expect(await outerNavigation).toEqual({ cancelled: true, aborted: true });
	});

	it("stops the navigation the user waits on and every navigation it started with one Esc", async () => {
		const outer = summaryCall("outer summary");
		const inner = summaryCall("inner summary");
		let innerNavigation: Promise<NavigateTreeResult> | undefined;
		const { session, users } = await createHarness([inner, outer], async (call, active) => {
			// The inner navigation starts summarizing before the outer one does; both are running at the Esc.
			if (call === 1) {
				innerNavigation = active.navigateTree(users[1], { summarize: true });
				await inner.started.promise;
			}
			return undefined;
		});

		const outerNavigation = session.navigateTree(users[0], { summarize: true });
		await outer.started.promise;
		session.abortBranchSummary();

		expect(await outerNavigation).toEqual({ cancelled: true, aborted: true });
		if (!innerNavigation) throw new Error("The outer hook did not start the inner navigation");
		expect(await innerNavigation).toEqual({ cancelled: true, aborted: true });
	});

	it("cancels a navigation whose hook supplies the summary after an Esc, and moves nothing", async () => {
		let hookSignal: AbortSignal | undefined;
		const { session, users, sessionManager } = await createHarness([], async (_call, active, event) => {
			// The Esc lands while the hook is building its own summary; the hook still returns one.
			hookSignal = event.signal;
			active.abortBranchSummary();
			return { summary: { summary: "hook summary" } };
		});
		const leafBefore = sessionManager.getLeafId();
		const entriesBefore = sessionManager.getEntries().length;

		const result = await session.navigateTree(users[0], { summarize: true });

		expect(hookSignal?.aborted).toBe(true);
		expect(result).toEqual({ cancelled: true, aborted: true });
		expect(sessionManager.getLeafId()).toBe(leafBefore);
		expect(sessionManager.getEntries()).toHaveLength(entriesBefore);
	});

	it("cancels a navigation that writes no summary after an Esc, and moves nothing", async () => {
		// RPC abort_branch_summary, or a hook-started nested navigation, can reach a navigation with summarize off.
		const { session, users, sessionManager } = await createHarness([], async (_call, active) => {
			active.abortBranchSummary();
			return undefined;
		});
		const leafBefore = sessionManager.getLeafId();
		const entriesBefore = sessionManager.getEntries().length;

		const result = await session.navigateTree(users[0], { summarize: false });

		expect(result).toEqual({ cancelled: true, aborted: true });
		expect(sessionManager.getLeafId()).toBe(leafBefore);
		expect(sessionManager.getEntries()).toHaveLength(entriesBefore);
	});

	it("does not signal a navigation that has committed when an Esc comes during session_tree", async () => {
		let hookSignal: AbortSignal | undefined;
		const { session, users, sessionManager } = await createHarness(
			[],
			async (_call, _active, event) => {
				hookSignal = event.signal;
				return { summary: { summary: "hook summary" } };
			},
			async active => active.abortBranchSummary(),
		);
		const leafBefore = sessionManager.getLeafId();

		const result = await session.navigateTree(users[0], { summarize: true });

		expect(result.cancelled).toBe(false);
		expect(result.summaryEntry?.summary).toContain("hook summary");
		expect(sessionManager.getLeafId()).not.toBe(leafBefore);
		expect(hookSignal?.aborted).toBe(false);
	});
});
