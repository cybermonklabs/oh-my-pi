/**
 * A branch summary abort (`abortBranchSummary`: Esc in `/tree`, RPC `abort_branch_summary`) cancels a summarizing
 * navigation wherever it lands before the commit: `navigateTree` resolves `{ cancelled: true, aborted: true }` and
 * leaves the session as it was. The provider is a stand-in or is never reached, so the file needs no API key.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import {
	ModelRouter,
	type RouteAnswer,
	type RouteCandidate,
	type RouteRequest,
} from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, createTestSession, type TestSessionContext, userMsg } from "./utilities";

type AbortPoint = { at: "hook"; hookSummary?: string } | { at: "key read" };

/** The store's own refusal: an append under an entry the session does not hold, refused before anything is written. */
function storeRefusal(sessionManager: SessionManager): unknown {
	try {
		sessionManager.appendMessageToBranch(userMsg("refused"), "missing-entry");
	} catch (error) {
		return error;
	}
	throw new Error("UNKNOWN: the store wrote an append under an entry it does not hold");
}

/** A lost Bash result as the flush logs it. */
function isLostResult(fields: unknown): fields is { command: string; error: string } {
	return typeof fields === "object" && fields !== null && "command" in fields && "error" in fields;
}

/** The commands of the Bash results in an agent's context. */
function bashCommandsIn(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => (message.role === "bashExecution" ? [message.command] : []));
}

describe("a branch summary abort before the summary request", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	/** Navigates to the first user message with a summary and aborts the summary at `point`. */
	async function navigateAbortingAt(point: AbortPoint) {
		let abort = () => {};
		const extensionRunner = {
			hasHandlers: (eventType: string) => point.at === "hook" && eventType === "session_before_tree",
			emit: async (event: { type: string }) => {
				if (point.at !== "hook" || event.type !== "session_before_tree") return undefined;
				abort();
				return point.hookSummary === undefined ? undefined : { summary: { summary: point.hookSummary } };
			},
		} as unknown as ExtensionRunner;
		ctx = await createTestSession({ inMemory: true, extensionRunner });
		const { session, sessionManager } = ctx;
		abort = () => session.abortBranchSummary();
		if (point.at === "key read") {
			vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
				abort();
				return "test-key";
			});
		}
		const firstUserId = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("one"));
		sessionManager.appendMessage(userMsg("second"));
		sessionManager.appendMessage(assistantMsg("two"));
		const entriesBefore = sessionManager.getEntries().length;
		const leafBefore = sessionManager.getLeafId();

		const result = await session.navigateTree(firstUserId, { summarize: true });

		expect(result).toEqual({ cancelled: true, aborted: true });
		expect(sessionManager.getEntries().length).toBe(entriesBefore);
		expect(sessionManager.getLeafId()).toBe(leafBefore);
	}

	it("resolves cancelled and aborted, not an AbortError, when the abort lands in the hook", async () => {
		await navigateAbortingAt({ at: "hook" });
	});

	it("cancels instead of committing the summary a hook supplied after the abort", async () => {
		await navigateAbortingAt({ at: "hook", hookSummary: "hook summary" });
	});

	it("resolves cancelled and aborted, not an AbortError, when the abort lands while the route reads its key", async () => {
		await navigateAbortingAt({ at: "key read" });
	});
});

/** Where a navigation is held while the test aborts its summary (or does not). */
type HeldPoint =
	| "wait behind an earlier transition"
	| "history load"
	| "history load that fails"
	| "history load, default summarizer"
	| "bash flush"
	| "bash flush that fails"
	| "hook that cancels"
	| "hook that fails"
	| "hook without a summary"
	| "key read after the route"
	| "key read after the route that fails"
	| "summary request"
	| "summary request that fails"
	| "summary request whose answer the summarizer cannot read"
	| "session_tree after the commit";

/** The points where a hook supplies the summary; at the others the default summarizer makes it. */
const HOOK_SUMMARY_POINTS: readonly HeldPoint[] = [
	"wait behind an earlier transition",
	"history load",
	"history load that fails",
	"bash flush",
	"bash flush that fails",
	"session_tree after the commit",
];

/** What a held navigation did. */
interface HeldNavigation {
	/** The navigation's result, or the message it threw. */
	result: unknown;
	before: { entries: number; leaf: string | null };
	sessionManager: TestSessionContext["sessionManager"];
	/** Branch summaries written. */
	summaryWrites: number;
	keyReads: number;
	/** Routes the router was asked to choose during the navigation. */
	routeChoices: number;
	/** Summary requests sent to the stand-in provider. */
	requests: number;
	/** Whether the summary request's signal was aborted right after the abort (undefined: no request yet). */
	requestAbortedAtAbort: boolean | undefined;
	/** `session_before_tree` calls of the summarizing navigation when the test aborted, and in all. */
	summaryHookCallsAtAbort: number;
	summaryHookCalls: number;
}

describe("a branch summary abort at each point of a navigation", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	/**
	 * Navigates to the first user message with a summary, holds the navigation at `point`, aborts the summary there
	 * when `abort` is set, then lets the navigation go on. The stand-in provider answers with a summary once the hold
	 * ends, also after an abort. A row whose navigation never reached its point fails with "UNKNOWN".
	 */
	async function navigateHeldAt(point: HeldPoint, abort: boolean): Promise<HeldNavigation> {
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const hold = async () => {
			held.resolve();
			await release.promise;
		};
		// A preparation step that fails once the hold ends, also after an abort.
		const holdThenFail = (message: string) => async () => {
			await hold();
			throw new Error(message);
		};
		const hookSummary = HOOK_SUMMARY_POINTS.includes(point);
		let summaryHookCalls = 0;
		const emit = async (event: { type: string; preparation?: { userWantsSummary: boolean } }) => {
			if (event.type === "session_tree") {
				await hold();
				return undefined;
			}
			// The earlier transition: a navigation without a summary, held in its hook, which then cancels it.
			if (point === "wait behind an earlier transition" && event.preparation?.userWantsSummary === false) {
				await hold();
				return { cancel: true };
			}
			summaryHookCalls++;
			if (point === "hook that cancels") {
				await hold();
				return { cancel: true };
			}
			if (point === "hook that fails") return holdThenFail("the hook failed")();
			// The hook leaves the summary to the default summarizer.
			if (point === "hook without a summary") {
				await hold();
				return undefined;
			}
			return { summary: { summary: "hook summary" } };
		};
		let requests = 0;
		let requestSignal: AbortSignal | undefined;
		const sideStreamFn: StreamFn = (_model, _context, options) => {
			requests++;
			requestSignal = options?.signal;
			const events = new AssistantMessageEventStream();
			void hold().then(() => {
				if (point === "summary request whose answer the summarizer cannot read") {
					// An answer with no content list: the summarizer throws while it reads the text out of it.
					events.push({ type: "done", reason: "stop", message: { ...assistantMsg(""), content: null as never } });
					return;
				}
				if (point !== "summary request that fails") {
					events.push({ type: "done", reason: "stop", message: assistantMsg("late summary") });
					return;
				}
				// A refusal the oneshot retry does not retry: a 400 that is no context overflow.
				const failure = {
					...assistantMsg(""),
					stopReason: "error" as const,
					errorStatus: 400,
					errorMessage: "invalid_request_error: the summary request was refused",
				};
				events.push({ type: "error", reason: "error", error: failure });
			});
			return events;
		};
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) =>
					(type === "session_before_tree" &&
						(hookSummary ||
							point === "hook that cancels" ||
							point === "hook that fails" ||
							point === "hook without a summary")) ||
					(type === "session_tree" && point === "session_tree after the commit"),
				emit,
			} as unknown as ExtensionRunner,
			sideStreamFn,
		});
		const { session, sessionManager } = ctx;
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		sessionManager.appendMessage(assistantMsg("second reply"));
		const before = { entries: sessionManager.getEntries().length, leaf: sessionManager.getLeafId() };
		const summaryWrites = vi.spyOn(sessionManager, "branchWithSummary");
		if (point === "history load" || point === "history load, default summarizer") {
			vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
			vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(hold);
		}
		if (point === "history load that fails") {
			vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
			vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(holdThenFail("the history read failed"));
		}
		if (point === "bash flush") vi.spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(hold);
		if (point === "bash flush that fails") {
			vi.spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(holdThenFail("the bash flush failed"));
		}
		let keyReads = 0;
		vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
			keyReads++;
			// The route's choice reads the key first; the navigation reads it again after the route.
			if (point === "key read after the route" && keyReads === 2) {
				await hold();
				return undefined;
			}
			if (point === "key read after the route that fails" && keyReads === 2) {
				await hold();
				throw new Error("the token refresh failed");
			}
			return "fixture-key";
		});
		vi.spyOn(session.modelRegistry, "resolver").mockReturnValue(() => Promise.resolve("fixture-key"));
		const routeChoices = vi.spyOn(ModelRouter.prototype, "choose");

		const earlier =
			point === "wait behind an earlier transition" ? session.navigateTree(target, { summarize: false }) : undefined;
		routeChoices.mockClear();
		const navigation = session
			.navigateTree(target, { summarize: true })
			.catch((error: Error) => ({ threw: error.message }));
		const reached = await Promise.race([held.promise.then(() => true), navigation.then(() => false)]);
		expect(reached, `UNKNOWN: the navigation ended before the ${point}`).toBe(true);
		const summaryHookCallsAtAbort = summaryHookCalls;
		if (abort) session.abortBranchSummary();
		const requestAbortedAtAbort = requestSignal?.aborted;
		release.resolve();
		const result = await navigation;
		if (earlier) expect(await earlier).toEqual({ cancelled: true });
		return {
			result,
			before,
			sessionManager,
			summaryWrites: summaryWrites.mock.calls.length,
			keyReads,
			routeChoices: routeChoices.mock.calls.length,
			requests,
			requestAbortedAtAbort,
			summaryHookCallsAtAbort,
			summaryHookCalls,
		};
	}

	function expectNothingCommitted(row: HeldNavigation) {
		expect({ entries: row.sessionManager.getEntries().length, leaf: row.sessionManager.getLeafId() }).toEqual(
			row.before,
		);
		expect(row.summaryWrites).toBe(0);
	}

	function expectSummaryCommitted(row: HeldNavigation) {
		expect(row.result).toMatchObject({ cancelled: false });
		expect(row.summaryWrites).toBe(1);
		expect(row.sessionManager.getLeafId()).not.toBe(row.before.leaf);
	}

	// Before the hook: the navigation waits behind an earlier transition, loads history, or flushes bash output.
	// /tree shows "Summarizing branch... (Esc to cancel)" from before it calls navigateTree.

	it("control: without an abort, a navigation that waited behind an earlier one commits its hook summary", async () => {
		const row = await navigateHeldAt("wait behind an earlier transition", false);
		expect(row.summaryHookCallsAtAbort).toBe(0);
		expectSummaryCommitted(row);
	});

	it("cancels when the abort lands while the navigation waits behind an earlier session transition", async () => {
		const row = await navigateHeldAt("wait behind an earlier transition", true);
		expect(row.summaryHookCallsAtAbort).toBe(0);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	it("control: without an abort, the hook summary commits after the history load", async () => {
		const row = await navigateHeldAt("history load", false);
		expect(row.summaryHookCallsAtAbort).toBe(0);
		expectSummaryCommitted(row);
	});

	it("cancels, without asking the hook, when the abort lands while the history loads", async () => {
		const row = await navigateHeldAt("history load", true);
		expect(row.summaryHookCallsAtAbort).toBe(0);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	it("cancels before any key read when the abort lands while the history loads (default summarizer)", async () => {
		const row = await navigateHeldAt("history load, default summarizer", true);
		expect({ result: row.result, keyReads: row.keyReads, requests: row.requests }).toEqual({
			result: { cancelled: true, aborted: true },
			keyReads: 0,
			requests: 0,
		});
		expectNothingCommitted(row);
	});

	it("control: without an abort, the hook summary commits after the bash flush", async () => {
		const row = await navigateHeldAt("bash flush", false);
		expect(row.summaryHookCallsAtAbort).toBe(0);
		expectSummaryCommitted(row);
	});

	it("cancels, without asking the hook, when the abort lands while pending bash output is flushed", async () => {
		const row = await navigateHeldAt("bash flush", true);
		expect(row.summaryHookCallsAtAbort).toBe(0);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	// A preparation step that fails after the abort: the abort wins, and the caller (/tree) reopens its picker.

	it("control: without an abort, a history load that fails is an error", async () => {
		const row = await navigateHeldAt("history load that fails", false);
		expect(row.result).toEqual({ threw: "the history read failed" });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	it("cancels without an error when the history load fails after the abort", async () => {
		const row = await navigateHeldAt("history load that fails", true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	it("control: without an abort, a bash flush that fails is an error", async () => {
		const row = await navigateHeldAt("bash flush that fails", false);
		expect(row.result).toEqual({ threw: "the bash flush failed" });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	it("cancels without an error when the bash flush fails after the abort", async () => {
		const row = await navigateHeldAt("bash flush that fails", true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.summaryHookCalls).toBe(0);
	});

	// In the hook: a hook that answers the abort with its own cancel.

	it("control: a hook's cancel without an abort is an ordinary cancel", async () => {
		const row = await navigateHeldAt("hook that cancels", false);
		expect(row.result).toEqual({ cancelled: true });
		expectNothingCommitted(row);
	});

	it("reports the abort when the hook it lands in answers with its own cancel", async () => {
		const row = await navigateHeldAt("hook that cancels", true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
	});

	it("control: without an abort, a session_before_tree emit that rejects is an error", async () => {
		const row = await navigateHeldAt("hook that fails", false);
		expect(row.result).toEqual({ threw: "the hook failed" });
		expectNothingCommitted(row);
	});

	it("cancels without an error when the session_before_tree emit rejects after the abort", async () => {
		const row = await navigateHeldAt("hook that fails", true);
		expect(row.summaryHookCallsAtAbort).toBe(1);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expect({ routeChoices: row.routeChoices, keyReads: row.keyReads, requests: row.requests }).toEqual({
			routeChoices: 0,
			keyReads: 0,
			requests: 0,
		});
		expectNothingCommitted(row);
	});

	// In the hook, when the default summarizer would make the summary: after the abort nothing more is asked for it.
	// The router answers an aborted signal before it reads any key, so a missing check here shows as a route choice.

	it("control: without an abort, a hook that gives no summary leaves it to the provider", async () => {
		const row = await navigateHeldAt("hook without a summary", false);
		expect({ routeChoices: row.routeChoices, keyReads: row.keyReads, requests: row.requests }).toEqual({
			routeChoices: 1,
			keyReads: 2,
			requests: 1,
		});
		expectSummaryCommitted(row);
	});

	it("asks no route, reads no key and sends no summary request after an abort in the hook", async () => {
		const row = await navigateHeldAt("hook without a summary", true);
		expect(row.summaryHookCallsAtAbort).toBe(1);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expect({ routeChoices: row.routeChoices, keyReads: row.keyReads, requests: row.requests }).toEqual({
			routeChoices: 0,
			keyReads: 0,
			requests: 0,
		});
		expectNothingCommitted(row);
	});

	// After the route: the navigation's own key read, and the summary request.

	it("control: without an abort, no key after the route is an error", async () => {
		const row = await navigateHeldAt("key read after the route", false);
		expect(row.keyReads).toBe(2);
		expect(row.result).toEqual({ threw: "No API key for anthropic" });
		expectNothingCommitted(row);
	});

	it("cancels instead of failing when the abort lands in the key read after the route and no key comes", async () => {
		const row = await navigateHeldAt("key read after the route", true);
		expect(row.keyReads).toBe(2);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.requests).toBe(0);
	});

	it("control: without an abort, a key read after the route that fails is an error", async () => {
		const row = await navigateHeldAt("key read after the route that fails", false);
		expect(row.keyReads).toBe(2);
		expect(row.result).toEqual({ threw: "the token refresh failed" });
		expectNothingCommitted(row);
	});

	it("cancels without an error when the key read after the route fails after the abort", async () => {
		const row = await navigateHeldAt("key read after the route that fails", true);
		expect(row.keyReads).toBe(2);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
		expect(row.requests).toBe(0);
	});

	it("control: without an abort, the provider's summary commits", async () => {
		const row = await navigateHeldAt("summary request", false);
		expect(row.requests).toBe(1);
		expectSummaryCommitted(row);
	});

	it("does not commit a provider's summary that arrives after the abort", async () => {
		const row = await navigateHeldAt("summary request", true);
		expect(row.requests).toBe(1);
		expect(row.requestAbortedAtAbort).toBe(true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
	});

	it("control: without an abort, a provider error is shown", async () => {
		const row = await navigateHeldAt("summary request that fails", false);
		expect(row.requests).toBe(1);
		expect(row.result).toEqual({ threw: expect.stringContaining("the summary request was refused") });
		expectNothingCommitted(row);
	});

	it("cancels without an error when the provider's error arrives after the abort", async () => {
		const row = await navigateHeldAt("summary request that fails", true);
		expect(row.requests).toBe(1);
		expect(row.requestAbortedAtAbort).toBe(true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
	});

	it("control: without an abort, an answer the summarizer cannot read is an error", async () => {
		const row = await navigateHeldAt("summary request whose answer the summarizer cannot read", false);
		expect(row.requests).toBe(1);
		expect(row.result).toMatchObject({ threw: expect.any(String) });
		expectNothingCommitted(row);
	});

	it("cancels without an error when the summarizer fails on an answer that arrives after the abort", async () => {
		const row = await navigateHeldAt("summary request whose answer the summarizer cannot read", true);
		expect(row.requests).toBe(1);
		expect(row.requestAbortedAtAbort).toBe(true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expectNothingCommitted(row);
	});

	// After the commit nothing is left to cancel.

	it("control: an abort after the commit, while session_tree runs, leaves the navigation committed", async () => {
		const row = await navigateHeldAt("session_tree after the commit", true);
		expectSummaryCommitted(row);
	});

	// After the route, on a branch whose entries give the summarizer no message (only a model change): the summarizer
	// answers "No content to summarize" without reading the signal.
	it("cancels when the abort lands after the route on a branch with nothing to summarize", async () => {
		ctx = await createTestSession({ inMemory: true });
		const { session, sessionManager } = ctx;
		sessionManager.appendMessage(userMsg("first"));
		const target = sessionManager.appendMessage(assistantMsg("one"));
		sessionManager.appendModelChange("anthropic/claude-sonnet-4-5");
		vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => "test-key");
		const registry = session.modelRegistry as unknown as { resolver: (...args: unknown[]) => unknown };
		const resolver = registry.resolver.bind(session.modelRegistry);
		let resolvers = 0;
		vi.spyOn(registry, "resolver").mockImplementation((...args: unknown[]) => {
			resolvers++;
			session.abortBranchSummary();
			return resolver(...args);
		});
		const summaryWrites = vi.spyOn(sessionManager, "branchWithSummary");
		const before = { entries: sessionManager.getEntries().length, leaf: sessionManager.getLeafId() };
		const result = await session.navigateTree(target, { summarize: true }).catch((e: unknown) => `threw: ${e}`);
		expect(resolvers).toBeGreaterThan(0);
		expect(result).toEqual({ cancelled: true, aborted: true });
		expect({ entries: sessionManager.getEntries().length, leaf: sessionManager.getLeafId() }).toEqual(before);
		expect(summaryWrites).not.toHaveBeenCalled();
	});

	/**
	 * Navigates with a summary that the hook supplies; reading the summary's details, after the check that follows
	 * the hook and before the commit, calls `whileRead`. The details are read once, so the row sees that one window.
	 */
	async function navigateReadingHookDetails(whileRead: (session: TestSessionContext["session"]) => void) {
		let detailReads = 0;
		const summary = {
			summary: "hook summary",
			get details() {
				detailReads++;
				if (ctx) whileRead(ctx.session);
				return { from: "hook" };
			},
		};
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async (event: { type: string }) => (event.type === "session_before_tree" ? { summary } : undefined),
			} as unknown as ExtensionRunner,
		});
		const { session, sessionManager } = ctx;
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		const summaryWrites = vi.spyOn(sessionManager, "branchWithSummary");
		const before = { entries: sessionManager.getEntries().length, leaf: sessionManager.getLeafId() };
		const result = await session.navigateTree(target, { summarize: true }).catch((e: unknown) => `threw: ${e}`);
		return { result, detailReads, summaryWrites: summaryWrites.mock.calls.length, before, sessionManager };
	}

	// The last check is right before the commit: no await follows it, so an abort that lands anywhere before it
	// cancels. Here the abort lands while the hook's summary is read, after the check that follows the hook.
	it("control: without an abort, the hook summary whose details are read last commits", async () => {
		const row = await navigateReadingHookDetails(() => {});
		expect(row.detailReads).toBe(1);
		expect(row.result).toMatchObject({ cancelled: false });
		expect(row.summaryWrites).toBe(1);
	});

	it("cancels when the abort lands after the check that follows the hook, right before the commit", async () => {
		const row = await navigateReadingHookDetails(session => session.abortBranchSummary());
		expect(row.detailReads).toBe(1);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expect(row.summaryWrites).toBe(0);
		expect({ entries: row.sessionManager.getEntries().length, leaf: row.sessionManager.getLeafId() }).toEqual(
			row.before,
		);
	});
});

/**
 * The checks before the steps that read the session file and write to it. A navigation cancelled by an abort must
 * start neither: the history read is the file's, and the Bash flush appends the queued output of commands the user
 * ran and moves the leaf onto it. `/tree` also waits for whatever those steps take before it can reopen its picker.
 */
describe("an abort before the navigation's own reads and writes", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	/**
	 * Holds a first navigation (no summary) in its hook, so the summarizing navigation queues behind it, aborts that
	 * one when `abort` is set, then lets the first go. Reports what the second navigation did before it answered.
	 */
	async function behindAnEarlierTransition(abort: boolean) {
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async (event: { preparation?: { userWantsSummary: boolean } }) => {
					if (event.preparation?.userWantsSummary === false) {
						held.resolve();
						await release.promise;
						return { cancel: true };
					}
					return { summary: { summary: "hook summary" } };
				},
			} as unknown as ExtensionRunner,
		});
		const { session, sessionManager } = ctx;
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		const earlier = session.navigateTree(target, { summarize: false });
		await held.promise;
		// Installed here, so the counts are the second navigation's: the first one has done its own reads.
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
		const loads = vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(async () => {});
		const flushes = vi.spyOn(BashRunner.prototype, "flushPending");
		const navigation = session
			.navigateTree(target, { summarize: true })
			.catch((error: Error) => ({ threw: error.message }));
		if (abort) session.abortBranchSummary();
		release.resolve();
		expect(await earlier).toEqual({ cancelled: true });
		return { result: await navigation, loads: loads.mock.calls.length, flushes: flushes.mock.calls.length };
	}

	it("control: without an abort, a navigation behind an earlier one reads the history and flushes", async () => {
		expect(await behindAnEarlierTransition(false)).toEqual({
			result: expect.objectContaining({ cancelled: false }),
			loads: 1,
			flushes: 1,
		});
	});

	it("reads no history and starts no flush when the abort lands while it waits behind an earlier one", async () => {
		expect(await behindAnEarlierTransition(true)).toEqual({
			result: { cancelled: true, aborted: true },
			loads: 0,
			flushes: 0,
		});
	});

	/**
	 * Holds the history read, aborts there when `abort` is set and makes the read reject when `fail` is set, then
	 * reports whether the navigation settled before the next Bash flush started.
	 */
	async function historyThenFlush(abort: boolean, fail: boolean) {
		ctx = await createTestSession({ inMemory: true });
		const { session, sessionManager } = ctx;
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		const before = { leaf: sessionManager.getLeafId(), entries: sessionManager.getEntries().length };
		const reachedHistory = Promise.withResolvers<"history">();
		const releaseHistory = Promise.withResolvers<void>();
		const reachedFlush = Promise.withResolvers<"flush">();
		const releaseFlush = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(async () => {
			reachedHistory.resolve("history");
			await releaseHistory.promise;
			if (fail) throw new Error("the history read failed");
		});
		const flush = vi.spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(async () => {
			reachedFlush.resolve("flush");
			await releaseFlush.promise;
		});
		const navigation = session
			.navigateTree(target, { summarize: true })
			.catch((error: Error) => ({ threw: error.message }));
		let firstAfterHistory: "flush" | "settled" | undefined;
		try {
			expect(
				await Promise.race([reachedHistory.promise, navigation.then(() => "settled")]),
				"UNKNOWN: the navigation never reached the history read",
			).toBe("history");
			if (abort) session.abortBranchSummary();
			releaseHistory.resolve();
			firstAfterHistory = await Promise.race([reachedFlush.promise, navigation.then(() => "settled" as const)]);
			// A control that reaches the flush would go on to the summary request: abort it there instead.
			if (firstAfterHistory === "flush") session.abortBranchSummary();
		} finally {
			releaseHistory.resolve();
			releaseFlush.resolve();
		}
		return {
			firstAfterHistory,
			flushes: flush.mock.calls.length,
			result: await navigation,
			unchanged: sessionManager.getLeafId() === before.leaf && sessionManager.getEntries().length === before.entries,
		};
	}

	it("control: a history read that returns with no abort starts the flush that follows it", async () => {
		expect(await historyThenFlush(false, false)).toEqual({
			firstAfterHistory: "flush",
			flushes: 1,
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	it("control: a history read that fails with no abort reaches the caller and starts no flush", async () => {
		expect(await historyThenFlush(false, true)).toEqual({
			firstAfterHistory: "settled",
			flushes: 0,
			result: { threw: "the history read failed" },
			unchanged: true,
		});
	});

	it("settles without starting a flush when the abort lands in a history read that then fails", async () => {
		expect(await historyThenFlush(true, true)).toEqual({
			firstAfterHistory: "settled",
			flushes: 0,
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	it("settles without starting a flush when the abort lands in a history read that then returns", async () => {
		expect(await historyThenFlush(true, false)).toEqual({
			firstAfterHistory: "settled",
			flushes: 0,
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	/**
	 * Queues one real Bash result (recorded while the session streams, so it waits for a flush), holds the history
	 * read, aborts there when `abort` is set and fails the read when `fail` is set, and reports what the session
	 * holds afterwards. The hook cancels, so no row reaches a summary request.
	 */
	async function withQueuedBashOutput(abort: boolean, fail: boolean) {
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async () => ({ cancel: true }),
			} as unknown as ExtensionRunner,
		});
		const { session, sessionManager } = ctx;
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		const before = { leaf: sessionManager.getLeafId(), entries: sessionManager.getEntries().length };
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		session.recordBashResult("echo queued", {
			output: "queued bash output",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 18,
			outputLines: 1,
			outputBytes: 18,
		});
		streaming = false;
		expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
		const reached = Promise.withResolvers<"history">();
		const release = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(async () => {
			reached.resolve("history");
			await release.promise;
			if (fail) throw new Error("the history read failed");
		});
		const navigation = session
			.navigateTree(target, { summarize: true })
			.catch((error: Error) => ({ threw: error.message }));
		try {
			expect(
				await Promise.race([reached.promise, navigation.then(() => "settled")]),
				"UNKNOWN: the navigation never reached the history read",
			).toBe("history");
			if (abort) session.abortBranchSummary();
		} finally {
			release.resolve();
		}
		const result = await navigation;
		const last = sessionManager.getEntry(sessionManager.getLeafId() ?? "");
		return {
			result,
			pending: session.hasPendingBashMessages,
			sameLeaf: sessionManager.getLeafId() === before.leaf,
			addedEntries: sessionManager.getEntries().length - before.entries,
			lastRole: last?.type === "message" ? last.message.role : undefined,
		};
	}

	it("control: a history read that returns with no abort drains the queued Bash output", async () => {
		expect(await withQueuedBashOutput(false, false)).toEqual({
			result: { cancelled: true },
			pending: false,
			sameLeaf: false,
			addedEntries: 1,
			lastRole: "bashExecution",
		});
	});

	it("control: a history read that fails with no abort leaves the output queued and shows the error", async () => {
		expect(await withQueuedBashOutput(false, true)).toEqual({
			result: { threw: "the history read failed" },
			pending: true,
			sameLeaf: true,
			addedEntries: 0,
			lastRole: "user",
		});
	});

	// The cancelled navigation must change nothing: before the fix it drained the queue, appended the
	// `bashExecution` entry and moved the leaf onto it, then answered `{ cancelled: true, aborted: true }`.
	it("leaves the queued Bash output queued when the abort lands in a history read that then fails", async () => {
		expect(await withQueuedBashOutput(true, true)).toEqual({
			result: { cancelled: true, aborted: true },
			pending: true,
			sameLeaf: true,
			addedEntries: 0,
			lastRole: "user",
		});
	});

	it("leaves the queued Bash output queued when the abort lands in a history read that then returns", async () => {
		expect(await withQueuedBashOutput(true, false)).toEqual({
			result: { cancelled: true, aborted: true },
			pending: true,
			sameLeaf: true,
			addedEntries: 0,
			lastRole: "user",
		});
	});
});

/** What a real extension's `session_before_tree` handler returns, and which of its getters runs. */
type RealHookKind =
	| "cancel getter"
	| "cancel getter after an abort"
	| "details getter"
	| "throwing details getter"
	| "summary getter after an abort";

/** A session built on a real `ExtensionRunner` that holds one extension. */
interface RealRunnerSession {
	session: AgentSession;
	sessionManager: SessionManager;
	extensionRunner: ExtensionRunner;
}

/**
 * Builds a session on a real `ExtensionRunner` with one extension, which `register` sets up (`current` answers the
 * session once it is built), and passes it to `run`; the session is disposed afterwards.
 */
async function withRealExtension<R>(
	register: (pi: ExtensionAPI, current: () => AgentSession | undefined) => void,
	run: (fixture: RealRunnerSession) => Promise<R>,
): Promise<R> {
	using dir = TempDir.createSync("@omp-tree-abort-real-hook-");
	const cwd = dir.path();
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const sessionManager = SessionManager.inMemory(cwd);
	const runtime = new ExtensionRuntime();
	let session: AgentSession | undefined;
	const extension = await loadExtensionFromFactory(
		pi => register(pi, () => session),
		cwd,
		new EventBus(),
		runtime,
		"tree-abort-hook",
	);
	const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const agent = new Agent({
		getApiKey: () => "fixture-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
	});
	try {
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			extensionRunner,
		});
		return await run({ session, sessionManager, extensionRunner });
	} finally {
		await session?.dispose();
		authStorage.close();
	}
}

/**
 * The hook rows above use a stand-in runner. These load a real extension into the real `ExtensionRunner`, which
 * catches a handler's throw but reads the handler's result: a result whose `cancel` getter throws rejects `emit`,
 * and a summary whose `details` getter runs is read after the check that follows the hook.
 */
describe("an abort in a real extension runner's hook", () => {
	async function runHook(kind: RealHookKind, abort: boolean) {
		let reads = 0;
		return withRealExtension(
			(pi, current) => {
				pi.on("session_before_tree", () => {
					// The handler lands the abort before it returns: the result's summary getter must not run.
					if (kind === "summary getter after an abort") {
						if (abort) current()?.abortBranchSummary();
						return {
							get summary(): never {
								reads++;
								throw new Error("the summary getter failed");
							},
						};
					}
					if (kind === "cancel getter" || kind === "cancel getter after an abort") {
						// The handler lands the abort before it returns: the runner must not read the result's cancel.
						if (kind === "cancel getter after an abort" && abort) current()?.abortBranchSummary();
						return {
							get cancel(): boolean {
								reads++;
								if (abort) current()?.abortBranchSummary();
								throw new Error("the extension's result getter failed");
							},
						};
					}
					return {
						summary: {
							summary: "extension summary",
							get details() {
								reads++;
								if (abort) current()?.abortBranchSummary();
								if (kind === "throwing details getter") throw new Error("the details getter failed");
								return { from: "extension" };
							},
						},
					};
				});
			},
			async ({ session, sessionManager }) => {
				const target = sessionManager.appendMessage(userMsg("first"));
				sessionManager.appendMessage(assistantMsg("first reply"));
				sessionManager.appendMessage(userMsg("second"));
				const before = { leaf: sessionManager.getLeafId(), entries: sessionManager.getEntries().length };
				const result = await session
					.navigateTree(target, { summarize: true })
					.catch((error: Error) => ({ threw: error.message }));
				if (kind.endsWith("after an abort") && abort) {
					expect(reads, `the ${kind} ran after the abort`).toBe(0);
				} else {
					expect(reads, "UNKNOWN: the getter was never read").toBe(1);
				}
				return {
					result,
					unchanged:
						sessionManager.getLeafId() === before.leaf && sessionManager.getEntries().length === before.entries,
				};
			},
		);
	}

	/**
	 * The extension still handles an earlier event (`session_tree`, held) when the navigation emits its hook, so the
	 * runner waits for that delivery before it calls the extension's `session_before_tree` handler, which cancels.
	 * With `abort`, the abort lands during that wait.
	 */
	async function hookBehindAnEarlierEvent(abort: boolean) {
		const earlierHeld = Promise.withResolvers<void>();
		const releaseEarlier = Promise.withResolvers<void>();
		let hookCalls = 0;
		return withRealExtension(
			pi => {
				pi.on("session_tree", async () => {
					earlierHeld.resolve();
					await releaseEarlier.promise;
				});
				pi.on("session_before_tree", () => {
					hookCalls++;
					return { cancel: true };
				});
			},
			async ({ session, sessionManager, extensionRunner }) => {
				const target = sessionManager.appendMessage(userMsg("first"));
				sessionManager.appendMessage(assistantMsg("first reply"));
				sessionManager.appendMessage(userMsg("second"));
				const earlier = extensionRunner.emit({ type: "session_tree", newLeafId: null, oldLeafId: null });
				await earlierHeld.promise;
				// The navigation asks for handlers right before it emits the hook, with no await between.
				const hookEmitted = Promise.withResolvers<"emitted">();
				const hasHandlers = extensionRunner.hasHandlers.bind(extensionRunner);
				vi.spyOn(extensionRunner, "hasHandlers").mockImplementation(type => {
					if (type === "session_before_tree") hookEmitted.resolve("emitted");
					return hasHandlers(type);
				});
				const navigation = session
					.navigateTree(target, { summarize: true })
					.catch((error: Error) => ({ threw: error.message }));
				try {
					expect(
						await Promise.race([hookEmitted.promise, navigation.then(() => "settled")]),
						"UNKNOWN: the navigation never emitted its hook",
					).toBe("emitted");
					expect(hookCalls, "UNKNOWN: the hook did not wait for the earlier event").toBe(0);
					if (abort) session.abortBranchSummary();
				} finally {
					releaseEarlier.resolve();
				}
				const result = await navigation;
				await earlier;
				return { result, hookCalls };
			},
		);
	}

	it("control: without an abort, the hook runs once the earlier event is handled", async () => {
		expect(await hookBehindAnEarlierEvent(false)).toEqual({ result: { cancelled: true }, hookCalls: 1 });
	});

	it("calls no handler when the abort lands while the hook waits for the extension's earlier event", async () => {
		expect(await hookBehindAnEarlierEvent(true)).toEqual({
			result: { cancelled: true, aborted: true },
			hookCalls: 0,
		});
	});

	it("does not read the cancel getter when a real extension lands the abort before it returns", async () => {
		expect(await runHook("cancel getter after an abort", true)).toEqual({
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	it("control: without an abort, a result getter that throws reaches the caller", async () => {
		expect(await runHook("cancel getter", false)).toEqual({
			result: { threw: "the extension's result getter failed" },
			unchanged: true,
		});
	});

	it("cancels without an error when the runner rejects after the abort", async () => {
		expect(await runHook("cancel getter", true)).toEqual({
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	it("control: without an abort, the extension's summary commits", async () => {
		expect(await runHook("details getter", false)).toMatchObject({ result: { cancelled: false }, unchanged: false });
	});

	it("cancels when the abort lands while the extension's summary is read, after the last await", async () => {
		expect(await runHook("details getter", true)).toEqual({
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	it("control: without an abort, a summary getter that throws reaches the caller", async () => {
		expect(await runHook("summary getter after an abort", false)).toEqual({
			result: { threw: "the summary getter failed" },
			unchanged: true,
		});
	});

	it("reads no getter of a hook's result when the hook lands the abort before it returns", async () => {
		expect(await runHook("summary getter after an abort", true)).toEqual({
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});

	it("control: without an abort, a details getter that throws reaches the caller", async () => {
		expect(await runHook("throwing details getter", false)).toEqual({
			result: { threw: "the details getter failed" },
			unchanged: true,
		});
	});

	it("cancels without an error when the details getter lands the abort and then throws", async () => {
		expect(await runHook("throwing details getter", true)).toEqual({
			result: { cancelled: true, aborted: true },
			unchanged: true,
		});
	});
});

/**
 * After the abort the navigation starts no step, even inside a stretch with no await of its own: no second append of
 * the Bash flush, no key read once the route is chosen, no getter of a hook's result. A step already running when the
 * abort lands (an append, a getter) is let finish, and what it throws afterwards is the abort's.
 */
describe("an abort that lands inside one step of the navigation", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	/** What happens as the flush appends the first of two queued Bash results. */
	type FirstAppend =
		| "nothing"
		| "the abort lands"
		| "the abort lands and the append throws"
		| "the append throws"
		| "the abort lands and the store refuses it before writing"
		| "the store refuses it before writing"
		| "the abort lands and the append fails before writing";

	/** A navigation that flushed two queued Bash results, and each `bashExecution` append it made. */
	interface FlushedBash {
		/** The navigation's result, or the error it threw. */
		result: unknown;
		aborted: boolean;
		writes: { command: string; afterAbort: boolean; entry: string }[];
		session: TestSessionContext["session"];
		sessionManager: TestSessionContext["sessionManager"];
		target: string;
		oldLeaf: string;
		/** The lost Bash results logged at error level. */
		lostLogged: () => { command: string; error: string }[];
		/** The commands of the Bash results in the agent's context. */
		agentResults: () => string[];
		/** The error notices the session emitted for its Bash results. */
		notices: string[];
	}

	/**
	 * Queues two real Bash results (recorded while the session streams) and navigates with a hook summary; `first`
	 * says what happens as the first queued result is appended. The navigation's error, if any, is its result.
	 * `reportsLostBashResult` is the caller's, as `/tree` and RPC `navigate_tree` pass it.
	 */
	async function flushTwoBashResults(
		first: FirstAppend,
		{ reportsLostBashResult }: { reportsLostBashResult?: boolean } = {},
	): Promise<FlushedBash> {
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async () => ({ summary: { summary: "the old branch" } }),
			} as unknown as ExtensionRunner,
		});
		const { session, sessionManager } = ctx;
		sessionManager.appendMessage(userMsg("first"));
		const target = sessionManager.appendMessage(assistantMsg("selected target"));
		const oldLeaf = sessionManager.appendMessage(userMsg("leaving this branch"));
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		// An abort before the navigation starts is not its abort: each navigation has a controller of its own.
		session.abortBranchSummary();
		for (const command of ["first Bash command", "second Bash command"]) {
			session.recordBashResult(command, {
				output: command,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: command.length,
				outputLines: 1,
				outputBytes: command.length,
			});
		}
		streaming = false;
		expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
		let aborted = false;
		const beforeWriting = first.endsWith("before writing");
		const appends: string[] = [];
		const writes: { command: string; afterAbort: boolean; entry: string }[] = [];
		const errorLogs = vi.spyOn(logger, "error").mockImplementation(() => {});
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const append = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "bashExecution") {
				const attempt = appends.push(message.command);
				if (attempt === 1 && first.startsWith("the abort lands and") && beforeWriting) {
					aborted = true;
					session.abortBranchSummary();
				}
				if (attempt === 1 && first.endsWith("the store refuses it before writing")) {
					throw storeRefusal(sessionManager);
				}
				if (attempt === 1 && first.endsWith("the append fails before writing")) {
					throw new Error("the append failed before writing");
				}
				const entry = append(message);
				writes.push({ command: message.command, afterAbort: aborted, entry });
				if (writes.length === 1 && first === "the abort lands") {
					queueMicrotask(() => {
						aborted = true;
						session.abortBranchSummary();
					});
				}
				if (writes.length === 1 && first === "the abort lands and the append throws") {
					aborted = true;
					session.abortBranchSummary();
					throw "the append failed after the abort";
				}
				if (writes.length === 1 && first === "the append throws") throw new Error("the append failed");
				return entry;
			}
			return append(message);
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error" && event.source === "bash") notices.push(event.message);
		});
		const result = await session
			.navigateTree(target, { summarize: true, reportsLostBashResult })
			.catch((error: unknown) => ({ threw: error instanceof Error ? error.message : error }));
		if (!beforeWriting) {
			expect(writes[0]?.command, "UNKNOWN: no queued Bash result was appended").toBe("first Bash command");
			expect(sessionManager.getEntry(writes[0].entry)?.parentId).toBe(oldLeaf);
		} else {
			expect(appends, "UNKNOWN: the first Bash result's append was not attempted").toEqual(["first Bash command"]);
			expect(writes, "UNKNOWN: an append that failed before writing still wrote").toEqual([]);
		}
		return {
			result,
			aborted,
			writes,
			session,
			sessionManager,
			target,
			oldLeaf,
			lostLogged: () => errorLogs.mock.calls.flatMap(([, fields]) => (isLostResult(fields) ? [fields] : [])),
			agentResults: () => bashCommandsIn(session.agent.state.messages),
			notices,
		};
	}

	it("control: without an abort, the flush appends both results on the old branch and the summary commits", async () => {
		const row = await flushTwoBashResults("nothing");
		expect(row.writes.map(write => [write.command, write.afterAbort])).toEqual([
			["first Bash command", false],
			["second Bash command", false],
		]);
		expect(row.sessionManager.getEntry(row.writes[1].entry)?.parentId).toBe(row.writes[0].entry);
		expect(row.session.hasPendingBashMessages).toBe(false);
		expect(row.result).toMatchObject({ cancelled: false });
		expect(row.sessionManager.getEntry(row.sessionManager.getLeafId() ?? "")?.parentId).toBe(row.target);
	});

	it("starts no second Bash append when the abort lands while the first is appended", async () => {
		const row = await flushTwoBashResults("the abort lands");
		expect(row.aborted, "UNKNOWN: the abort never landed in the flush").toBe(true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expect(row.writes.filter(write => write.afterAbort).map(write => write.command)).toEqual([]);
		expect(row.sessionManager.getLeafId()).toBe(row.writes[0].entry);
		// The second result stays queued: the next flush appends it after the first, on the branch both ran on.
		expect(row.session.hasPendingBashMessages).toBe(true);
		await row.session.flushToDisk();
		expect(row.writes.map(write => write.command)).toEqual(["first Bash command", "second Bash command"]);
		expect(row.sessionManager.getEntry(row.writes[1].entry)?.parentId).toBe(row.writes[0].entry);
		expect(row.session.hasPendingBashMessages).toBe(false);
	});

	/** A result whose append threw is not appended again; the one after it is appended once, after it, on its branch. */
	async function expectNextResultKeptOnce(row: FlushedBash) {
		expect(row.writes.map(write => write.command)).toEqual(["first Bash command"]);
		expect(row.session.hasPendingBashMessages).toBe(true);
		await row.session.flushToDisk();
		expect(row.writes.map(write => write.command)).toEqual(["first Bash command", "second Bash command"]);
		expect(row.sessionManager.getEntry(row.writes[1].entry)?.parentId).toBe(row.writes[0].entry);
		expect(row.session.hasPendingBashMessages).toBe(false);
	}

	it("names the lost Bash result when the first append throws after the abort, and logs it", async () => {
		const row = await flushTwoBashResults("the abort lands and the append throws");
		expect(row.aborted, "UNKNOWN: the abort never landed in the flush").toBe(true);
		// The abort keeps the append's error from the caller, so the cancellation names the result it dropped.
		const lost = { command: "first Bash command", error: "the append failed after the abort" };
		expect(row.result).toEqual({ cancelled: true, aborted: true, lostBashResult: lost });
		expect(row.lostLogged()).toEqual([lost]);
		await expectNextResultKeptOnce(row);
	});

	it("keeps the next Bash result queued when the first append throws with no abort, and shows the error", async () => {
		const row = await flushTwoBashResults("the append throws");
		expect(row.result).toEqual({
			threw: "The Bash result of `first Bash command` was not saved to the session: the append failed",
		});
		await expectNextResultKeptOnce(row);
	});

	/** A result the store refused before writing stays queued: the next flush appends both, in order, on their branch. */
	async function expectRefusedResultKept(row: FlushedBash) {
		expect(row.writes).toEqual([]);
		expect(row.session.hasPendingBashMessages).toBe(true);
		await row.session.flushToDisk();
		expect(row.writes.map(write => write.command)).toEqual(["first Bash command", "second Bash command"]);
		expect(row.sessionManager.getEntry(row.writes[0].entry)?.parentId).toBe(row.oldLeaf);
		expect(row.sessionManager.getEntry(row.writes[1].entry)?.parentId).toBe(row.writes[0].entry);
		expect(row.session.hasPendingBashMessages).toBe(false);
		// The agent's context took each result once: none before the refusal, both at the flush that wrote them.
		expect(row.agentResults()).toEqual(["first Bash command", "second Bash command"]);
		expect(row.lostLogged()).toEqual([]);
	}

	it("keeps a Bash result the store refused before writing when the abort lands with it", async () => {
		const row = await flushTwoBashResults("the abort lands and the store refuses it before writing");
		expect(row.aborted, "UNKNOWN: the abort never landed in the flush").toBe(true);
		// Nothing of it was written, so it is kept rather than named as lost: the next flush writes it.
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		await expectRefusedResultKept(row);
	});

	it("keeps a Bash result the store refused before writing with no abort, and shows the refusal", async () => {
		const row = await flushTwoBashResults("the store refuses it before writing");
		expect(row.result).toEqual({ threw: "Entry missing-entry not found" });
		await expectRefusedResultKept(row);
	});

	it("names a Bash result whose append failed before writing as the abort landed, with no proof of it", async () => {
		const row = await flushTwoBashResults("the abort lands and the append fails before writing");
		expect(row.aborted, "UNKNOWN: the abort never landed in the flush").toBe(true);
		// Only the store's refusal shows nothing was written; any other failure is named as lost and not retried.
		const lost = { command: "first Bash command", error: "the append failed before writing" };
		expect(row.result).toEqual({ cancelled: true, aborted: true, lostBashResult: lost });
		expect(row.lostLogged()).toEqual([lost]);
		await row.session.flushToDisk();
		expect(row.writes.map(write => write.command)).toEqual(["second Bash command"]);
		expect(row.sessionManager.getEntry(row.writes[0].entry)?.parentId).toBe(row.oldLeaf);
		expect(row.session.hasPendingBashMessages).toBe(false);
	});

	it("names a lost Bash result in an error notice for a caller that does not report it itself", async () => {
		const row = await flushTwoBashResults("the abort lands and the append fails before writing");
		expect(row.result).toMatchObject({ cancelled: true, aborted: true });
		expect(row.notices).toEqual([expect.stringContaining("first Bash command")]);
		expect(row.notices[0]).toContain("the append failed before writing");
	});

	it("emits no notice for a caller that reports the lost Bash result itself", async () => {
		const row = await flushTwoBashResults("the abort lands and the append fails before writing", {
			reportsLostBashResult: true,
		});
		const lost = { command: "first Bash command", error: "the append failed before writing" };
		expect(row.result).toEqual({ cancelled: true, aborted: true, lostBashResult: lost });
		expect(row.notices).toEqual([]);
	});

	it("control: a cancellation with no lost Bash result emits no notice", async () => {
		const row = await flushTwoBashResults("the abort lands");
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expect(row.notices).toEqual([]);
	});

	/**
	 * Navigates with the default summarizer, whose stand-in provider answers at once. With `abort`, the abort lands
	 * as the real router answers with a route; the key the router read for it is the one read before the abort.
	 */
	async function chooseThenAbort(abort: boolean) {
		let requests = 0;
		ctx = await createTestSession({
			inMemory: true,
			sideStreamFn: () => {
				requests++;
				const events = new AssistantMessageEventStream();
				events.push({ type: "done", reason: "stop", message: assistantMsg("the old branch") });
				return events;
			},
		});
		const { session, sessionManager } = ctx;
		sessionManager.appendMessage(userMsg("first"));
		const target = sessionManager.appendMessage(assistantMsg("selected target"));
		sessionManager.appendMessage(userMsg("leaving this branch"));
		sessionManager.appendMessage(assistantMsg("old answer"));
		const oldLeaf = sessionManager.getLeafId();
		let aborted = false;
		let routed = false;
		const keyReadsAfterAbort: boolean[] = [];
		vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
			keyReadsAfterAbort.push(aborted);
			return "fixture-key";
		});
		vi.spyOn(session.modelRegistry, "resolver").mockReturnValue(() => Promise.resolve("fixture-key"));
		const choose = ModelRouter.prototype.choose;
		vi.spyOn(ModelRouter.prototype, "choose").mockImplementationOnce(async function <T extends RouteCandidate>(
			this: ModelRouter,
			request: RouteRequest<T>,
		): Promise<RouteAnswer<T>> {
			const answer = (await choose.call(this, request)) as RouteAnswer<T>;
			routed = answer.kind === "model";
			if (abort) {
				aborted = true;
				session.abortBranchSummary();
			}
			return answer;
		});
		const result = await session.navigateTree(target, { summarize: true });
		expect(routed, "UNKNOWN: the real router chose no model").toBe(true);
		return { result, keyReadsAfterAbort, requests, leafChanged: sessionManager.getLeafId() !== oldLeaf };
	}

	it("control: without an abort, the chosen route's key is read again and the summary request goes out", async () => {
		const row = await chooseThenAbort(false);
		expect(row.keyReadsAfterAbort).toEqual([false, false]);
		expect(row.requests).toBe(1);
		expect(row.leafChanged).toBe(true);
	});

	it("reads no key after an abort that lands as the route is chosen", async () => {
		const row = await chooseThenAbort(true);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
		expect(row.keyReadsAfterAbort).toEqual([false]);
		expect(row.requests).toBe(0);
		expect(row.leafChanged).toBe(false);
	});

	type HookResultAbort = "none" | "hook" | "cancel getter" | "cancel getter that throws" | "summary text getter";

	/**
	 * A stand-in hook answers with a result whose every field is a getter, so each read is seen; the abort lands in
	 * the hook before it returns or in the getter `abortIn` names. The navigation is the first to read the result (a
	 * real runner reads `cancel` first).
	 */
	async function readHookResult(abortIn: HookResultAbort) {
		const reads: string[] = [];
		const abortHere = (point: HookResultAbort) => {
			if (abortIn === point || (abortIn === "cancel getter that throws" && point === "cancel getter")) {
				ctx?.session.abortBranchSummary();
			}
		};
		const hookResult = {
			get cancel() {
				reads.push("cancel");
				abortHere("cancel getter");
				if (abortIn === "cancel getter that throws") throw new Error("the cancel getter failed");
				return false;
			},
			get summary() {
				reads.push("summary");
				return {
					get summary() {
						reads.push("summary text");
						abortHere("summary text getter");
						return "hook summary";
					},
					get details() {
						reads.push("details");
						return { from: "hook" };
					},
				};
			},
		};
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async () => {
					abortHere("hook");
					return hookResult;
				},
			} as unknown as ExtensionRunner,
		});
		const { session, sessionManager } = ctx;
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		const before = { leaf: sessionManager.getLeafId(), entries: sessionManager.getEntries().length };
		const result = await session
			.navigateTree(target, { summarize: true })
			.catch((error: Error) => ({ threw: error.message }));
		return {
			result,
			reads,
			unchanged: sessionManager.getLeafId() === before.leaf && sessionManager.getEntries().length === before.entries,
		};
	}

	it("control: without an abort, every getter of the hook's result is read and its summary commits", async () => {
		expect(await readHookResult("none")).toMatchObject({
			result: { cancelled: false },
			reads: ["cancel", "summary", "summary text", "details"],
			unchanged: false,
		});
	});

	it("reads no getter of the hook's result when the hook lands the abort before it returns", async () => {
		expect(await readHookResult("hook")).toEqual({
			result: { cancelled: true, aborted: true },
			reads: [],
			unchanged: true,
		});
	});

	it("reads no summary after a cancel getter that lands the abort", async () => {
		expect(await readHookResult("cancel getter")).toEqual({
			result: { cancelled: true, aborted: true },
			reads: ["cancel"],
			unchanged: true,
		});
	});

	it("cancels without an error when the cancel getter lands the abort and then throws", async () => {
		expect(await readHookResult("cancel getter that throws")).toEqual({
			result: { cancelled: true, aborted: true },
			reads: ["cancel"],
			unchanged: true,
		});
	});

	it("reads no details after a summary text getter that lands the abort", async () => {
		expect(await readHookResult("summary text getter")).toEqual({
			result: { cancelled: true, aborted: true },
			reads: ["cancel", "summary", "summary text"],
			unchanged: true,
		});
	});
});

/**
 * A Bash result the flush keeps queued (the flush stopped before it, or the append before it threw) belongs to the
 * branch it ran on: after a branch change the next flush appends it there, once, and the leaf stays where it moved.
 */
describe("a queued Bash result after a branch change", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	async function keepSecondThenChangeBranch(how: "the flush stops" | "the first append throws") {
		ctx = await createTestSession({ inMemory: true });
		const { session, sessionManager } = ctx;
		const newLeaf = sessionManager.appendMessage(userMsg("new branch"));
		const oldLeaf = sessionManager.appendMessage(userMsg("old branch"));
		const runner = new BashRunner({
			agent: session.agent,
			sessionManager,
			settings: session.settings,
			extensionRunner: () => undefined,
			isStreaming: () => true,
			reportLostBashResult: () => {},
			reportLeftTranscriptStored: () => {},
		});
		for (const command of ["first", "second"]) {
			runner.recordBashResult(command, {
				output: command,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: command.length,
				outputLines: 1,
				outputBytes: command.length,
			});
		}
		expect(runner.hasPendingMessages, "UNKNOWN: no Bash result was queued").toBe(true);
		if (how === "the flush stops") {
			let checks = 0;
			await runner.flushPending(() => ++checks === 2);
		} else {
			const append = sessionManager.appendMessage.bind(sessionManager);
			let appends = 0;
			vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
				const entry = append(message);
				if (message.role === "bashExecution" && ++appends === 1) throw new Error("the append failed");
				return entry;
			});
			await expect(runner.flushPending()).rejects.toThrow("the append failed");
		}
		const entries = sessionManager.getEntries();
		const firstEntry = entries.find(entry => entry.type === "message" && entry.message.role === "bashExecution");
		expect(firstEntry?.parentId, "UNKNOWN: the first result was not appended").toBe(oldLeaf);
		const first = firstEntry?.id;
		const keptBeforeTheChange = runner.hasPendingMessages;
		runner.withBranchTransition(() => sessionManager.branch(newLeaf));
		await runner.flushPending();
		await runner.flushPending();
		const parentName = (id: string | null) => (id === oldLeaf ? "old branch" : id === first ? "first" : id);
		return {
			keptBeforeTheChange,
			leafStayed: sessionManager.getLeafId() === newLeaf,
			results: sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "bashExecution"
						? [[entry.message.command, parentName(entry.parentId)]]
						: [],
				),
		};
	}

	it("appends a result the flush stopped before once, on its own branch", async () => {
		expect(await keepSecondThenChangeBranch("the flush stops")).toEqual({
			keptBeforeTheChange: true,
			leafStayed: true,
			results: [
				["first", "old branch"],
				["second", "first"],
			],
		});
	});

	it("appends the result after an append that threw once, on its own branch", async () => {
		expect(await keepSecondThenChangeBranch("the first append throws")).toEqual({
			keptBeforeTheChange: true,
			leafStayed: true,
			results: [
				["first", "old branch"],
				["second", "first"],
			],
		});
	});
});

/**
 * A queued Bash result the store refuses before writing any of it stays queued, ahead of the results after it, and a
 * later flush writes it on the branch it ran on. A second refusal of it is a loss, logged at error level, so a refusal
 * that persists (a parent entry gone for good) never holds the results after it.
 */
describe("a queued Bash result the store refuses before writing it", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	/**
	 * Queues two results on the old branch, moves to another branch, and flushes until nothing is queued (three
	 * flushes at most); the store refuses the first result `refusals` times, each time before writing any of it.
	 */
	async function refuseFirst(refusals: number) {
		ctx = await createTestSession({ inMemory: true });
		const { session, sessionManager } = ctx;
		const newLeaf = sessionManager.appendMessage(userMsg("new branch"));
		const oldLeaf = sessionManager.appendMessage(userMsg("old branch"));
		const runner = new BashRunner({
			agent: session.agent,
			sessionManager,
			settings: session.settings,
			extensionRunner: () => undefined,
			isStreaming: () => true,
			reportLostBashResult: () => {},
			reportLeftTranscriptStored: () => {},
		});
		for (const command of ["first", "second"]) {
			runner.recordBashResult(command, {
				output: command,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: command.length,
				outputLines: 1,
				outputBytes: command.length,
			});
		}
		runner.withBranchTransition(() => sessionManager.branch(newLeaf));
		const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const appendToBranch = sessionManager.appendMessageToBranch.bind(sessionManager);
		let refused = 0;
		// The store's own refusal: the append is sent under an entry the session does not hold.
		vi.spyOn(sessionManager, "appendMessageToBranch").mockImplementation((message, parentId, options) => {
			const refuse = message.role === "bashExecution" && message.command === "first" && refused < refusals;
			if (refuse) refused++;
			return appendToBranch(message, refuse ? "missing-entry" : parentId, options);
		});
		const flushes: string[] = [];
		for (let flush = 0; flush < 3 && runner.hasPendingMessages; flush++) {
			const outcome = await runner.flushPending().then(
				() => "flushed",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			flushes.push(outcome);
		}
		expect(refused, "UNKNOWN: the store refused the first result fewer times than asked").toBe(refusals);
		const entries = sessionManager.getEntries();
		const first = entries.find(entry => entry.type === "message" && entry.message.role === "bashExecution");
		const parentName = (id: string | null) => (id === oldLeaf ? "old branch" : id === first?.id ? "first" : id);
		return {
			flushes,
			queued: runner.hasPendingMessages,
			leafStayed: sessionManager.getLeafId() === newLeaf,
			results: entries.flatMap(entry =>
				entry.type === "message" && entry.message.role === "bashExecution"
					? [[entry.message.command, parentName(entry.parentId)]]
					: [],
			),
			lost: errors.mock.calls.flatMap(([, fields]) => (isLostResult(fields) ? [fields] : [])),
		};
	}

	it("writes a refused result at the next flush, ahead of the one after it, on its own branch", async () => {
		expect(await refuseFirst(1)).toEqual({
			flushes: ["Entry missing-entry not found", "flushed"],
			queued: false,
			leafStayed: true,
			results: [
				["first", "old branch"],
				["second", "first"],
			],
			lost: [],
		});
	});

	it("logs a result refused twice as lost, and writes the one after it at the next flush", async () => {
		expect(await refuseFirst(2)).toEqual({
			flushes: [
				"Entry missing-entry not found",
				"The Bash result of `first` was not saved to the session: Entry missing-entry not found",
				"flushed",
			],
			queued: false,
			leafStayed: true,
			results: [["second", "old branch"]],
			lost: [{ command: "first", error: "Entry missing-entry not found" }],
		});
	});
});

/**
 * The router serves the candidates at their usage reserve once its loop over the others ends, with no check of the
 * signal in between. The candidate list here is a generator that lands the abort when the loop asks it for the
 * candidate after the last ordinary one, so the abort lands in that window without depending on microtask timing.
 * A key press reaches a running choice only in a new event-loop task, after the reserved key read has started, so
 * Escape alone does not reach this window; an abort already queued in the process can.
 */
describe("an abort before a reserved route's key read", () => {
	async function chooseWithAReserve(abort: boolean) {
		const ctx = await createTestSession({ inMemory: true });
		try {
			const controller = new AbortController();
			const { session } = ctx;
			const router = new ModelRouter({ registry: session.modelRegistry, settings: session.settings });
			const original = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const ordinary = { model: { ...original, id: "ordinary" } };
			const reserve = { model: { ...original, id: "reserve" } };
			const keyReads: Array<[string, boolean]> = [];
			let listEnded = false;
			vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async model => {
				keyReads.push([model.id, controller.signal.aborted]);
				return model.id === "reserve" ? "fixture-key" : undefined;
			});
			// The reserved candidate comes first and waits; the ordinary one has no key and is passed over. The loop
			// then asks the list for one more candidate: the list lands the abort there and ends.
			function* candidates() {
				yield reserve;
				yield ordinary;
				listEnded = true;
				if (abort) controller.abort();
			}
			const answer = await router.choose({
				candidates: candidates(),
				signal: controller.signal,
				admits: candidate => (candidate === reserve ? "reserve" : true),
			});
			expect(listEnded, "UNKNOWN: the router did not reach the end of its candidate list").toBe(true);
			return { answer: answer.kind, keyReads };
		} finally {
			vi.restoreAllMocks();
			await ctx.cleanup();
		}
	}

	it("control: without an abort, the router reads the ordinary key, then the reserved one, and serves it", async () => {
		expect(await chooseWithAReserve(false)).toEqual({
			answer: "model",
			keyReads: [
				["ordinary", false],
				["reserve", false],
			],
		});
	});

	it("reads no reserved key after an abort that lands as the loop over the ordinary candidates ends", async () => {
		expect(await chooseWithAReserve(true)).toEqual({
			answer: "aborted",
			keyReads: [["ordinary", false]],
		});
	});
});
