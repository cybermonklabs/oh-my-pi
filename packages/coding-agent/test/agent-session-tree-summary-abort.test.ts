/**
 * A branch summary abort (`abortBranchSummary`: Esc in `/tree`, RPC `abort_branch_summary`) that lands before the
 * summary request — while the `session_before_tree` hook runs, or while the summary's route reads its key —
 * cancels the navigation: `navigateTree` resolves `{ cancelled: true, aborted: true }` and leaves the session as it
 * was. No model request is made, so the file needs no API key.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { assistantMsg, createTestSession, type TestSessionContext, userMsg } from "./utilities";

type AbortPoint = { at: "hook"; hookSummary?: string } | { at: "key read" };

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
