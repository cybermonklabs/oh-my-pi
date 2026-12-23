/**
 * Link targets of replies the session owns. The rewind selector's transcript replica replays the
 * session's own message objects, so selecting a reply's link targets there must leave its text
 * blocks as the session holds them: a cold body is frozen, and a hot block the session transcript
 * never drew outlives the replica. The full transcript's rebuild reads frozen cold bodies too.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Message, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import type { AssistantView, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { refreshAssistantMessageLinkTargets } from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";
import { signal } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { TranscriptPresenter } from "../../../src/modes/interactive/transcript";
import type { FigureCell } from "../../../src/ui/transcript/figures/svg";
import { contextDisplay, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistant, useEventControllerEnv } from "../../helpers/t-coding-agen-1";

const INTRO_HREF = "local://intro.md";
const AFTER_HREF = "local://after.md";
const TARGETS: ReadonlyMap<string, string> = new Map([
	[INTRO_HREF, "file:///tmp/intro.md"],
	[AFTER_HREF, "file:///tmp/after.md"],
]);
const INTRO_TEXT = `See [intro](${INTRO_HREF}).`;
const PROMPT: Message = { role: "user", content: "summarize the reports", timestamp: 1 };

/** The targets resolve from another reply, so a reply under test starts with nothing parsed on its blocks. */
async function sessionWith(messages: readonly Message[]): Promise<InteractiveModeContext> {
	const ctx = createInteractiveModeContext();
	for (const message of messages) ctx.sessionManager.appendMessage(message);
	await refreshAssistantMessageLinkTargets(
		{ viewSession: ctx.viewSession, resolveAssistantMessageLinkHrefs: async () => TARGETS },
		[assistant(`[intro](${INTRO_HREF}) [after](${AFTER_HREF})`)],
	);
	return ctx;
}

function replayReplica(ctx: InteractiveModeContext): ReadonlyMap<string, string>[] {
	const helpers = new UiHelpers(ctx);
	const display = contextDisplay(ctx);
	const presented = vi.spyOn(TranscriptPresenter.prototype, "presentAssistant");
	const replica = new TranscriptReplica(
		{
			mode: ctx,
			shell: ctx.shell,
			display: {
				toolOutputExpanded: display.toolOutputExpanded,
				toolActivity: display.toolActivity,
				hideThinking: display.hideThinkingBlock,
				proseOnlyThinking: display.proseOnlyThinking,
				expandThinkingBlocks: display.expandThinkingBlocks,
				showImages: signal(false),
				renderSvg: signal(false),
				renderEmbeds: signal(false),
				figureCell: signal<FigureCell | undefined>(undefined),
				figureRows: signal<number | undefined>(undefined),
				tableCharts: signal(true),
				shellVisualization: signal(true),
				mcpMarkdown: signal(false),
				readPreview: signal(false),
			},
			messages: {
				expanded: () => false,
				activityVisible: () => true,
				advisorCollapsedLines: () => 0,
				renderer: () => undefined,
				onRenderError: () => {},
				imageLinks: () => undefined,
				skillPath: () => undefined,
				actions: () => false,
				hour12: () => undefined,
				promptZones: () => false,
				magicKeywords: () => [],
				onUserAction: () => {},
			},
			replaySteps: (target, context) => helpers.replaySteps(target, context),
		},
		ctx.sessionManager.getBranch().filter(isTranscriptEntry),
		false,
	);
	const targets = presented.mock.results.map(result => (result.value as AssistantView).linkTargets.peek());
	presented.mockRestore();
	replica.dispose();
	return targets;
}

describe("link targets of a transcript replica", () => {
	useEventControllerEnv();

	it("replays frozen session replies, before and after a tool call, with each segment's targets", async () => {
		const call: ToolCall = { type: "toolCall", id: "call-1", name: "contract_probe", arguments: {} };
		const after: TextContent = { type: "text", text: `Then [after](${AFTER_HREF}).` };
		const reply = assistant([{ type: "text", text: INTRO_TEXT }, call, after], { stopReason: "toolUse" });
		const result: Message = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "probe output" }],
			isError: false,
			timestamp: 2,
		};
		const ctx = await sessionWith([PROMPT, reply, result]);
		// As a cold body reads back from its store.
		for (const block of reply.content) Object.freeze(block);
		Object.freeze(reply.content);
		Object.freeze(reply);

		const [beforeTool, afterTool, ...rest] = replayReplica(ctx);

		expect(rest).toEqual([]);
		expect(beforeTool?.get(INTRO_HREF)).toBe(TARGETS.get(INTRO_HREF)!);
		expect([...(afterTool ?? [])]).toEqual([[AFTER_HREF, TARGETS.get(AFTER_HREF)!]]);
	});

	it("leaves no parsed links on a hot session reply the session transcript never drew", async () => {
		const reply = assistant(INTRO_TEXT);
		const ctx = await sessionWith([PROMPT, reply]);

		const [drawn] = replayReplica(ctx);

		expect(drawn?.get(INTRO_HREF)).toBe(TARGETS.get(INTRO_HREF)!);
		expect([reply, ...reply.content].flatMap(part => Object.getOwnPropertySymbols(part))).toEqual([]);
	});

	it("keeps the parsed links of a reply the session transcript draws", async () => {
		const reply = assistant(INTRO_TEXT);
		const ctx = await sessionWith([PROMPT, reply]);
		const [block] = reply.content;
		expect(Object.getOwnPropertySymbols(block!)).toEqual([]);

		new UiHelpers(ctx).renderSessionContext(ctx.sessionManager.buildSessionContext({ transcript: true }));

		expect(Object.getOwnPropertySymbols(block!)).toHaveLength(1);
	});
});

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

/** Reply `a1` lies before compaction `c1`'s cut, so the cold store keeps its body and gives it back frozen. */
async function compactedSession(dir: string): Promise<SessionManager> {
	const entry = (id: string, parentId: string | null, message: Message) => ({
		type: "message",
		id,
		parentId,
		timestamp: TIMESTAMP,
		message,
	});
	// The session's id is its directory's name: test processes share session ownership leases.
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	const lines = [
		header,
		entry("u1", null, PROMPT),
		entry("a1", "u1", assistant(INTRO_TEXT)),
		entry("u2", "a1", { role: "user", content: "and the rest", timestamp: 3 }),
		{
			type: "compaction",
			id: "c1",
			parentId: "u2",
			timestamp: TIMESTAMP,
			summary: "The reports were summarized.",
			firstKeptEntryId: "u2",
			tokensBefore: 1000,
		},
		entry("a2", "c1", assistant("The rest is done.")),
	];
	const file = path.join(dir, "session.jsonl");
	await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
	return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore: true });
}

describe("link targets of a full transcript rebuild over cold session replies", () => {
	useEventControllerEnv();

	it("draws a frozen reply from before the compaction with its targets", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		using dir = TempDir.createSync("@omp-cold-reply-links-");
		const sessionManager = await compactedSession(dir.path());
		try {
			const ctx = createInteractiveModeContext({
				sessionManager,
				session: {
					buildTranscriptSessionContext: options =>
						sessionManager.buildSessionContext({
							transcript: true,
							collapseCompactedHistory: options?.collapseCompactedHistory,
						}),
				},
				resolveAssistantMessageLinkHrefs: async () => TARGETS,
			});
			const helpers = new UiHelpers(ctx);
			ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
			const presented = vi.spyOn(TranscriptPresenter.prototype, "presentAssistant");

			await helpers.renderInitialMessages();

			const reply = sessionManager.getEntry("a1");
			if (reply?.type !== "message" || reply.message.role !== "assistant") throw new Error("Expected reply a1");
			// Without these the test could pass over a hydrated reply, which takes the memo.
			expect(isColdEntry(reply)).toBe(true);
			expect(Object.isFrozen(reply.message.content[0])).toBe(true);
			const drawn = presented.mock.results
				.map(result => result.value as AssistantView)
				.find(view => view.message.peek() === reply.message);
			expect(drawn?.linkTargets.peek().get(INTRO_HREF)).toBe(TARGETS.get(INTRO_HREF)!);
		} finally {
			await sessionManager.close();
		}
	});
});
