/**
 * E2E: AgentSession tree navigation with branch summarization, on the scripted model backend of `createTestSession`
 * (turns and summaries answered by pi-ai's mock provider, no network).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createTestSession, requestTexts, type TestSessionContext } from "./utilities";

describe("AgentSession tree navigation e2e", () => {
	let ctx: TestSessionContext;
	let observeTreePreparation: boolean;
	let treePreparationStarted: PromiseWithResolvers<void>;

	beforeEach(async () => {
		observeTreePreparation = false;
		treePreparationStarted = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => observeTreePreparation && eventType === "session_before_tree"),
			// AgentSession emits agent and turn events to the runner on every prompt, so only the
			// tree preparation's own event marks the point where its abort controller exists.
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type === "session_before_tree") treePreparationStarted.resolve();
				return undefined;
			}),
			// AgentSession asks the runner before every turn, whatever handlers it has.
			emitBeforeAgentStart: vi.fn(async () => undefined),
		} as unknown as ExtensionRunner;
		ctx = await createTestSession({
			systemPrompt: ["You are a helpful assistant. Reply with just a few words."],
			settingsOverrides: { compaction: { keepRecentTokens: 1 } },
			extensionRunner,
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

	it("navigates to the root user message without summarizing: editor text, empty leaf, no new entries", async () => {
		const { users } = await converse("First message", "Second message");
		const entryCount = ctx.sessionManager.getEntries().length;

		const result = await ctx.session.navigateTree(users[0].id, { summarize: false });

		expect(result).toMatchObject({ cancelled: false, editorText: "First message" });
		expect(ctx.sessionManager.getLeafId()).toBeNull();
		expect(ctx.sessionManager.getEntries()).toHaveLength(entryCount);
	}, 60000);

	it("navigates to an assistant message without editor text, and to the current leaf as a no-op", async () => {
		const { assistants } = await converse("Hello");
		const entryCount = ctx.sessionManager.getEntries().length;

		const same = await ctx.session.navigateTree(assistants[0].id, { summarize: false });
		expect(same).toMatchObject({ cancelled: false });
		expect(same.editorText).toBeUndefined();
		expect(ctx.sessionManager.getLeafId()).toBe(assistants[0].id);
		expect(ctx.sessionManager.getEntries()).toHaveLength(entryCount);
	}, 60000);

	it("summarizes into a root branch summary when navigating to the root user message", async () => {
		const { users } = await converse("What is 2+2?", "What is 3+3?");

		const result = await ctx.session.navigateTree(users[0].id, {
			summarize: true,
			customInstructions: "Summarize in exactly 3 words.",
		});

		expect(result).toMatchObject({ cancelled: false, editorText: "What is 2+2?" });
		expect(result.summaryEntry).toMatchObject({ type: "branch_summary", parentId: null });
		// The instruction reaches the summary request in place of the default prompt, after the conversation, and the
		// backend's reply becomes the summary.
		const summaryRequests = ctx.backend.calls.filter(call =>
			requestTexts(call.context).at(-1)?.startsWith("<conversation>"),
		);
		expect(summaryRequests).toHaveLength(1);
		const summaryPrompt = requestTexts(summaryRequests[0].context).at(-1) ?? "";
		expect(summaryPrompt.endsWith("</conversation>\n\nSummarize in exactly 3 words.")).toBe(true);
		// The branch left behind is the turn's reply: the target user message goes back to the editor.
		expect(summaryPrompt).toContain("Assistant: scripted reply 1");
		const summaryReply = `scripted reply ${ctx.backend.calls.indexOf(summaryRequests[0]) + 1}`;
		expect(result.summaryEntry?.summary).toContain(summaryReply);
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

		expect(result).toMatchObject({ cancelled: false });
		expect(result.editorText).toBeUndefined();
		expect(result.summaryEntry?.parentId).toBe(assistants[0].id);
		expect(ctx.sessionManager.getLeafId()).toBe(result.summaryEntry?.id ?? null);
	}, 120000);

	it("leaves the session unchanged when summarization is aborted", async () => {
		const { users } = await converse("Tell me about something", "Continue");
		const entryCount = ctx.sessionManager.getEntries().length;
		const leafBefore = ctx.sessionManager.getLeafId();

		// At session_before_tree the abort controller exists, so aborting cannot race setup.
		observeTreePreparation = true;
		const navigation = ctx.session.navigateTree(users[0].id, { summarize: true });
		await treePreparationStarted.promise;
		ctx.session.abortBranchSummary();
		const result = await navigation;

		expect(result).toMatchObject({ cancelled: true, aborted: true });
		expect(result.summaryEntry).toBeUndefined();
		expect(ctx.sessionManager.getEntries()).toHaveLength(entryCount);
		expect(ctx.sessionManager.getLeafId()).toBe(leafBefore);
	}, 60000);

	it("summarizes the branch it leaves when navigating back to the main path", async () => {
		const { users, assistants } = await converse("Main branch start", "Main branch continue");
		ctx.sessionManager.branch(assistants[0].id);
		await converse("Branch path");

		const result = await ctx.session.navigateTree(users[1].id, { summarize: true });

		expect(result).toMatchObject({ cancelled: false, editorText: "Main branch continue" });
		expect(result.summaryEntry?.summary.length).toBeGreaterThan(0);
	}, 180000);
});
