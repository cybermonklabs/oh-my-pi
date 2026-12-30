/**
 * Link targets of replies the session owns. The rewind selector's transcript replica replays the
 * session's own message objects, so selecting a reply's link targets there must leave its text
 * blocks as the session holds them: a frozen body cannot take the parsed links, and a hot block the
 * session transcript never drew outlives the replica. A full transcript rebuild draws frozen replies too.
 */
import { describe, expect, it, vi } from "bun:test";
import type { Message, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import type { AssistantView, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { refreshAssistantMessageLinkTargets } from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";
import { signal } from "@oh-my-pi/pi-tui";
import { TranscriptPresenter } from "../../../src/modes/interactive/transcript";
import type { UsageItem } from "../../../src/modes/view-model/overlays/usage-row";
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
				usageItems: signal<ReadonlySet<UsageItem>>(new Set()),
				requestDelayMs: signal(0),
			},
			messages: {
				expanded: () => false,
				activityVisible: () => true,
				audioFile: () => undefined,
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

describe("link targets of a full transcript rebuild over frozen session replies", () => {
	useEventControllerEnv();

	it("draws a frozen reply with its targets", async () => {
		const reply = assistant(INTRO_TEXT);
		const ctx = await sessionWith([PROMPT, reply]);
		for (const block of reply.content) Object.freeze(block);
		Object.freeze(reply.content);
		Object.freeze(reply);
		const presented = vi.spyOn(TranscriptPresenter.prototype, "presentAssistant");

		try {
			new UiHelpers(ctx).renderSessionContext(ctx.sessionManager.buildSessionContext({ transcript: true }));
			const drawn = presented.mock.results
				.map(result => result.value as AssistantView)
				.find(view => view.message.peek() === reply);
			expect(drawn?.linkTargets.peek().get(INTRO_HREF)).toBe(TARGETS.get(INTRO_HREF)!);
		} finally {
			presented.mockRestore();
		}
	});
});
