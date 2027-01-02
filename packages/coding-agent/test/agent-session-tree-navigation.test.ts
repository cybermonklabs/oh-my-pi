/** E2E: AgentSession tree navigation with branch summarization (needs ANTHROPIC_API_KEY). */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createTestSession, e2eApiKey, requestTexts, type TestSessionContext } from "./utilities";

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("AgentSession tree navigation e2e", () => {
	let ctx: TestSessionContext;
	/** While set, each scripted reply waits this long before it is sent. */
	let replyDelayMs: number | undefined;
	/** Resolved by the first request made while `replyDelayMs` is set. */
	let delayedRequest: PromiseWithResolvers<void>;

	beforeEach(async () => {
		replyDelayMs = undefined;
		delayedRequest = Promise.withResolvers<void>();
		let replies = 0;
		ctx = await createTestSession({
			systemPrompt: ["You are a helpful assistant. Reply with just a few words."],
			settingsOverrides: { compaction: { keepRecentTokens: 1 } },
			// The default scripted replies. The scripted backend reads a request's abort signal only while it delays a
			// reply, as a provider's request does until it is answered.
			reply: () => {
				if (replyDelayMs !== undefined) delayedRequest.resolve();
				return {
					content: [`scripted reply ${++replies}`],
					usage: { input: 100, output: 10 },
					delayMs: replyDelayMs,
				};
			},
		});
	});

	afterEach(async () => {
		await ctx.cleanup();
	});

	/** Prompts each message in turn and returns the user and assistant entries. */
	async function converse(...prompts: string[]): Promise<{ users: SessionEntry[]; assistants: SessionEntry[] }> {
		for (const prompt of prompts) {
			await ctx.session.prompt(prompt);
			await ctx.session.agent.waitForIdle();
		}
		const entries = ctx.sessionManager.getEntries();
		const byRole = (role: string) => entries.filter(e => e.type === "message" && e.message.role === role);
		return { users: byRole("user"), assistants: byRole("assistant") };
	}

	it("navigates to the first user message without summarizing: editor text, empty context, no new entries", async () => {
		const { users } = await converse("First message", "Second message");
		const entryCount = ctx.sessionManager.getEntries().length;

		const result = await ctx.session.navigateTree(users[0].id, { summarize: false });

		expect(result).toMatchObject({ cancelled: false, editorText: "First message" });
		// The leaf goes back to where the first message was sent from, before any message.
		expect(ctx.sessionManager.getLeafId()).toBe(users[0].parentId);
		expect(ctx.session.messages).toEqual([]);
		expect(ctx.sessionManager.getEntries()).toHaveLength(entryCount);
	}, 60000);

	it("navigates to an assistant message without editor text, and to the current leaf as a no-op", async () => {
		const { assistants } = await converse("Hello", "Goodbye");

		const moved = await ctx.session.navigateTree(assistants[0].id, { summarize: false });
		expect(moved.cancelled).toBe(false);
		expect(moved.editorText).toBeUndefined();
		expect(ctx.sessionManager.getLeafId()).toBe(assistants[0].id);

		const entryCount = ctx.sessionManager.getEntries().length;
		const same = await ctx.session.navigateTree(assistants[0].id, { summarize: false });
		expect(same).toEqual({ cancelled: false });
		expect(ctx.sessionManager.getLeafId()).toBe(assistants[0].id);
		expect(ctx.sessionManager.getEntries()).toHaveLength(entryCount);
	}, 60000);

	it("summarizes beside the first user message when navigating to it", async () => {
		const { users } = await converse("What is 2+2?", "What is 3+3?");

		const result = await ctx.session.navigateTree(users[0].id, {
			summarize: true,
			customInstructions: "Summarize in exactly 3 words.",
		});

		expect(result).toMatchObject({ cancelled: false, editorText: "What is 2+2?" });
		// The summary takes the first message's place: where it was sent from, before any message.
		expect(result.summaryEntry).toMatchObject({ type: "branch_summary", parentId: users[0].parentId });
		// The scripted reply does not follow the instructions, so the summary request is where they are checked.
		expect(requestTexts(ctx.backend.calls.at(-1)!.context).join("\n")).toContain("Summarize in exactly 3 words.");
		expect(ctx.sessionManager.getLeafId()).toBe(result.summaryEntry?.id ?? null);
	}, 120000);

	it("attaches the summary beside a nested user message, under its parent", async () => {
		const { users } = await converse("Message one", "Message two", "Message three");
		const a1Id = users[1].parentId!;

		const result = await ctx.session.navigateTree(users[1].id, { summarize: true });

		expect(result).toMatchObject({ cancelled: false, editorText: "Message two" });
		expect(result.summaryEntry?.parentId).toBe(a1Id);
		expect(
			ctx.sessionManager
				.getChildren(a1Id)
				.map(c => c.type)
				.sort(),
		).toEqual(["branch_summary", "message"]);
	}, 120000);

	it("attaches the summary under a selected assistant message", async () => {
		const { assistants } = await converse("Hello", "Goodbye");

		const result = await ctx.session.navigateTree(assistants[0].id, { summarize: true });

		expect(result).toMatchObject({ cancelled: false, editorText: undefined });
		expect(result.summaryEntry?.parentId).toBe(assistants[0].id);
		expect(ctx.sessionManager.getLeafId()).toBe(result.summaryEntry?.id ?? null);
	}, 120000);

	it("leaves the conversation unchanged when summarization is aborted", async () => {
		const { users } = await converse("Tell me about something", "Continue");
		const entryCount = ctx.sessionManager.getEntries().length;
		const leafBefore = ctx.sessionManager.getLeafId();
		const messagesBefore = [...ctx.session.messages];

		// The summary request waits 30 s for its reply, and the abort comes while it is in flight. A reply that came
		// anyway would be written as a summary, and the checks below would fail.
		replyDelayMs = 30_000;
		const navigation = ctx.session.navigateTree(users[0].id, { summarize: true });
		await delayedRequest.promise;
		ctx.session.abortBranchSummary();
		const result = await navigation;

		expect(result).toEqual({ cancelled: true, aborted: true });
		// Only the aborted request's usage is written, on the branch the session stays on (every summary request's
		// usage is journaled), and the conversation is the one from before the navigation.
		const written = ctx.sessionManager.getEntries().slice(entryCount);
		expect(written).toMatchObject([
			{ type: "model_usage", purpose: "branch-summary", stopReason: "aborted", parentId: leafBefore },
		]);
		expect(ctx.sessionManager.getLeafId()).toBe(written[0].id);
		expect(ctx.session.messages).toEqual(messagesBefore);
	}, 60000);

	it("summarizes the branch it leaves when navigating back to the main path", async () => {
		const { users, assistants } = await converse("Main branch start", "Main branch continue");
		ctx.sessionManager.branch(assistants[0].id);
		await converse("Branch path");

		const result = await ctx.session.navigateTree(users[1].id, { summarize: true });

		expect(result).toMatchObject({ cancelled: false, editorText: "Main branch continue" });
		expect(result.summaryEntry?.summary.length).toBeGreaterThan(0);
		// The summary request carries the branch left behind, not the path navigated to.
		const summarized = requestTexts(ctx.backend.calls.at(-1)!.context).join("\n");
		expect(summarized).toContain("Branch path");
		expect(summarized).not.toContain("Main branch continue");
	}, 180000);
});
