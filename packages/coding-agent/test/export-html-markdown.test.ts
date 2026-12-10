import { describe, expect, test } from "bun:test";
import type { Element } from "@oh-my-pi/pi-utils/dom";
import { nestedChain, nestedChainJson } from "../../ai/test/helpers/deep-nesting";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

function renderMarkdown(source: string): Element {
	const { document } = renderExportViewer(
		[messageEntry("message-1", null, { role: "user", content: source })],
		"message-1",
	);
	const rendered = document.querySelector(".markdown-content");
	if (!rendered) throw new Error("Export viewer did not render Markdown content");
	return rendered;
}

describe("HTML export Markdown", () => {
	test("renders inline Markdown in ordered, unordered, and nested list items", () => {
		const rendered = renderMarkdown("**outside**\n\n- **bold** and *italic* and `code`\n  1. **nested**");
		expect(rendered.querySelector("p strong")?.textContent).toBe("outside");
		expect(rendered.querySelector("ul > li > strong")?.textContent).toBe("bold");
		expect(rendered.querySelector("ul > li > em")?.textContent).toBe("italic");
		expect(rendered.querySelector("ul > li > code")?.textContent).toBe("code");
		expect(rendered.querySelector("ol > li > strong")?.textContent).toBe("nested");
	});

	test("renders bold inline code before indented code blocks in ordered lists", () => {
		const item = (n: number, name: string) =>
			`${n}. **\`${name}\`** — description\n   \`\`\`json\n   { "crew": "..." }\n   \`\`\``;
		const rendered = renderMarkdown(`${item(1, "Crew Ship")}\n\n${item(2, "Hover Ship")}`);
		const names = [...rendered.querySelectorAll("ol > li > p > strong > code")].map(element => element.textContent);
		expect(names).toEqual(["Crew Ship", "Hover Ship"]);
	});

	test("renders a deep valid conversation tree without overflowing the call stack", () => {
		const entries = [messageEntry("message-0", null, { role: "user", content: "root" })];
		for (let i = 1; i < 30_000; i++)
			entries.push(messageEntry(`message-${i}`, `message-${i - 1}`, { role: "assistant", content: [] }, i));
		const { document } = renderExportViewer(entries, "message-0");
		expect(document.querySelectorAll(".tree-node").length).toBe(1);
		expect(document.querySelector(".tree-node.active")?.getAttribute("data-id")).toBe("message-0");
		expect(document.querySelector("#messages")?.textContent).toContain("root");
	});

	test("renders custom content nested past JSON.stringify's reach", () => {
		const { document } = renderExportViewer(
			[
				{
					type: "custom_message",
					id: "custom-deep",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					customType: "deep-value",
					content: nestedChain(),
					display: true,
				},
			],
			"custom-deep",
		);
		expect(document.querySelector(".hook-message .markdown-content")?.textContent?.trim()).toBe(nestedChainJson());
	});

	test("bounds an unknown tool's label while its arguments nest past JSON.stringify's reach", () => {
		const args = { note: nestedChain() };
		// The sidebar labels a call on its result's row; a call-only assistant row is hidden.
		const { document } = renderExportViewer(
			[
				messageEntry("deep-call", null, {
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "custom-tool", arguments: args }],
				}),
				messageEntry(
					"deep-result",
					"deep-call",
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "custom-tool",
						content: [{ type: "text", text: "ok" }],
						isError: false,
					},
					1,
				),
			],
			"deep-result",
		);
		const prefix = `{"note":${nestedChainJson()}}`.slice(0, 40);
		expect(document.querySelector(".tree-role-tool")?.textContent).toBe(`[custom-tool: ${prefix}...]`);
	});
});
