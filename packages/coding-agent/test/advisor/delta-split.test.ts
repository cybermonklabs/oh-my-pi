// The multi-message delta renderer (src/advisor/delta-split.ts) must stay byte-equivalent to the
// single-block render, mark only its last chunk in progress, and redact what it actually renders.
import { describe, expect, it } from "bun:test";
import { type AgentMessage, createSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	ADVISOR_RENDER_OPTIONS,
	type AdvisorObfuscator,
	renderAdvisorDeltaChunks,
} from "../../src/advisor/delta-split";
import { formatSessionHistoryMarkdown } from "../../src/session/session-history-format";
import { assistant, custom, toolCall, toolResult, user } from "../helpers/tcodingagen25";

const render = (messages: AgentMessage[], options: { wip?: boolean; obfuscator?: AdvisorObfuscator } = {}) =>
	renderAdvisorDeltaChunks(messages, {
		wip: false,
		includeThinking: true,
		advisorRegexSecretValues: new Set(),
		...options,
	});

const chunkTexts = (chunks: AgentMessage[] | null) =>
	chunks?.map(c => ((c as { content: unknown }).content as { text: string }[])[0].text) ?? [];

const redactSecret: AdvisorObfuscator = { obfuscate: text => text.replace(/SECRETVALUE123/g, "[REDACTED]") };

describe("renderAdvisorDeltaChunks", () => {
	it("renders a mixed history byte-identically to the single-block render", () => {
		const messages = [
			user("question", 1),
			assistant("thinking", { timestamp: 2 }),
			toolCall("c2", "read", { path: "a.ts" }, { timestamp: 3 }),
			toolResult("c2", "read", "file content", { timestamp: 4 }),
			assistant("answer", { timestamp: 5 }),
			user("follow-up", 6),
			user("steering", 7),
			assistant("final", { timestamp: 8 }),
		];
		const single = formatSessionHistoryMarkdown(messages, {
			includeToolIntent: true,
			watchedRoles: true,
			expandPrimaryContext: true,
			expandEditDiffs: true,
			expandToolIO: true,
			includeThinking: true,
		});
		expect(chunkTexts(render(messages)).join("\n")).toBe(`### Session update\n\n${single}`);
	});

	it("splits multi-message history and marks only the last chunk in progress", () => {
		const texts = chunkTexts(
			render([user("u1", 1), assistant("a1", { timestamp: 2 }), user("u2", 3)], { wip: true }),
		);
		expect(texts.length).toBeGreaterThan(1);
		for (const text of texts.slice(0, -1)) expect(text).not.toContain("[in progress");
		expect(texts.at(-1)).toContain("[in progress — more steps follow]");
	});

	it("puts the heading on the first emitted chunk when earlier messages render empty", () => {
		const texts = chunkTexts(render([custom("advisor", "internal advice"), user("visible", 2)]));
		expect(texts.join("\n")).toStartWith("### Session update\n\n");
	});

	it.each([
		["toolResult details.diff", toolResult("c1", "edit", "ok", { details: { diff: "-SECRETVALUE123\n+new" } })],
		["user message text", user("prefix SECRETVALUE123 suffix")],
	])("redacts secrets in %s", (_label, message) => {
		const text = chunkTexts(render([message], { obfuscator: redactSecret })).join("\n");
		expect(text).not.toContain("SECRETVALUE123");
		expect(text).toContain("[REDACTED]");
	});

	it("falls back when full-delta redaction spans source chunks", () => {
		const crossChunk: AdvisorObfuscator = { obfuscate: text => text.replace(/first[\s\S]*second/g, "[REDACTED]") };
		expect(render([user("first", 1), user("second", 2)], { obfuscator: crossChunk })).toBeNull();
	});

	// A turn the provider refused after it began a tool call leaves a placeholder result that quotes the refusal.
	// The session's own requests send a fixed sentence in its place; the advisor reads the history as text.
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";
	const refusedTurn = (): AgentMessage[] => {
		const turn = toolCall("c1", "bash", { command: "ls" }, { stopReason: "error", errorMessage: REFUSAL });
		const call = (turn as AssistantMessage).content.find(block => block.type === "toolCall")!;
		return [turn, createSyntheticToolResultMessage(call as never, "error", REFUSAL)];
	};
	// Control: a tool's own error still reaches the advisor.
	const failedRead = () => [
		toolCall("c2", "read", { path: "a.ts" }, { timestamp: 3 }),
		toolResult("c2", "read", "ENOENT: no such file, a.ts", { isError: true, timestamp: 4 }),
	];

	it.each([
		["single-block", (messages: AgentMessage[]) => formatSessionHistoryMarkdown(messages, ADVISOR_RENDER_OPTIONS)],
		["split", (messages: AgentMessage[]) => chunkTexts(render(messages)).join("\n")],
	])("the %s render does not quote a refusal that ended a tool call's turn", (_label, renderText) => {
		const text = renderText([...refusedTurn(), ...failedRead()]);
		expect(text).not.toContain(REFUSAL);
		expect(text).toContain("not executed");
		expect(text).toContain("ENOENT: no such file, a.ts");
	});

	it("does not quote the refusal in a placeholder whose refused turn was not stored", () => {
		const text = chunkTexts(render(refusedTurn().slice(1))).join("\n");
		expect(text).not.toContain(REFUSAL);
		expect(text).toContain("not executed");
	});

	it("control: a history a person reads keeps the provider's words", () => {
		const text = formatSessionHistoryMarkdown(refusedTurn(), { ...ADVISOR_RENDER_OPTIONS, audience: "human" });
		expect(text).toContain(REFUSAL);
	});
});
