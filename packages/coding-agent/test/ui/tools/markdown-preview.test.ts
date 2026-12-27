import { describe, expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { PROBE_WINDOW_BYTES } from "@oh-my-pi/pi-tui/text/markdown/render";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { readPresenter } from "../../../src/ui/tools/read";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const prose = (label: string, count: number) =>
	Array.from(
		{ length: count },
		(_, i) => `${label} paragraph ${i} carries enough ordinary words to wrap across rows at narrow widths.`,
	).join("\n\n");
const outro = prose("outro", 100);
const numbered = (count: number, line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i));
/**
 * Put a "\n\n" inside the construct exactly at PROBE_WINDOW_BYTES, where a
 * probe that accepts a boundary at its window's end would cut the construct.
 */
const straddleFirstWindow = (open: string, line: (i: number) => string, close: string, rest: string) => {
	const prefix = `Intro.\n\n${open}\n`;
	let body = "";
	let i = 0;
	while (prefix.length + body.length < PROBE_WINDOW_BYTES - 60) body += `${line(i++)}\n\n`;
	body += `${"y".repeat(PROBE_WINDOW_BYTES - prefix.length - body.length - 2)}\n\n${line(i)}\n`;
	return `${prefix}${body}${close}\n\n${rest}`;
};

function previewRows(content: string, width: number) {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "read-preview",
		name: "read",
		presenter: readPresenter,
		args: { path: "docs/read.md" },
	});
	call.updateResult({ content: [{ type: "text", text: content }], details: { contentType: "text/markdown" } }, false);
	const collapsed = plainToolRows(call, env, width);
	call.setExpanded(true);
	const expanded = plainToolRows(call, env, width);
	// The expanded preview has no footer; hidden-count comparisons add back
	// the one footer row present only in the collapsed preview.
	const footer = collapsed.findIndex(row => /… \d+\+? more lines/.test(row));
	return { collapsed, expanded, footer };
}

describe("Markdown read collapsed previews", () => {
	// Each document is over 8 KB with a construct crossing the first 2 KB probe
	// window, so the preview renders a cut prefix, or the whole document for
	// reference definitions and the fence inside an HTML block.
	const documents: Record<string, string> = {
		"headings and paragraphs": numbered(60, i => `## Section ${i}\n\n${prose(`section ${i}`, 2)}`).join("\n\n"),
		"a loose list": `Intro.\n\n${numbered(60, i => `- item ${i} with a few words so the list spans the probe window`).join("\n\n")}\n\n${outro}`,
		"a fence": `Intro.\n\n\`\`\`ts\n${numbered(150, i => `const value${i} = ${i};`).join("\n")}\n\`\`\`\n\n${outro}`,
		"a table": `Intro.\n\n| key | value |\n|---|---|\n${numbered(120, i => `| key ${i} | value number ${i} |`).join("\n")}\n\n${outro}`,
		"a block quote": `Intro.\n\n${numbered(80, i => `> quoted line ${i} with some words in it`).join("\n")}\n\n${outro}`,
		"an HTML block": `Intro.\n\n<div>\n${numbered(200, i => `html line ${i}`).join("\n\n")}\n</div>\n\n${outro}`,
		"an HTML comment across the probe window's edge": straddleFirstWindow(
			"<!--",
			i => `comment line ${i}`,
			"-->",
			outro,
		),
		// Orphan-fence repair pairs the fence inside <div> with one after the
		// cut; a prefix rendered alone would lose that fence line.
		"a fence line inside an HTML block": `Intro.\n\n<div>\n\`\`\`\n# H\n| a | b |\n|---|---|\n</div>\n\n${outro}\n\n\`\`\`\ncode\n\`\`\`\n`,
		"a display-math block": `Intro.\n\n$$\n${numbered(150, i => `x_{${i}} = y_{${i}} + z_{${i}}`).join("\n\n")}\n$$\n\n${outro}`,
		"a tab-indented list continuation": `${prose("head", 5)}\n\n- a\n- b\n- c\n\n\tcontinued ${"word ".repeat(600)}\n\n${outro}\n`,
		"a reference definition nested in a quote": `See [the docs][d] for details.\n\n${outro}\n\n> [d]: https://example.com/docs\n`,
		"a reference definition nested in a list": `See [the docs][d] for details.\n\n${outro}\n\n- [d]: https://example.com/docs\n`,
	};
	for (const [name, content] of Object.entries(documents)) {
		it(`shows the first rows of the full render for ${name}`, () => {
			expect(content.length).toBeGreaterThan(8 * 1024);
			for (const width of [40, 80, 120]) {
				const { collapsed, expanded, footer } = previewRows(content, width);
				expect(footer).toBeGreaterThan(0);
				expect(collapsed.slice(0, footer)).toEqual(expanded.slice(0, footer));
			}
		});
	}

	it("marks a cut preview's count as a minimum between 1 and the rows expanding shows", () => {
		const paragraphs = numbered(120, i => `Paragraph ${i} holds a single row of prose.`).join("\n\n");
		// An HTML comment renders no rows, however many source lines it spans,
		// so the long source tail must not inflate the minimum hidden-row count.
		const content = `${paragraphs}\n\n<!--\n${numbered(5000, i => `comment line ${i}`).join("\n")}\n-->\n`;
		const { collapsed, expanded, footer } = previewRows(content, 120);
		const hidden = /… (\d+)\+ more lines/.exec(collapsed[footer]!);
		expect(hidden).not.toBeNull();
		expect(Number(hidden![1])).toBeGreaterThan(0);
		expect(Number(hidden![1])).toBeLessThanOrEqual(expanded.length - collapsed.length + 1);
	});

	it("keeps the whole-document count for a document that cannot be cut", () => {
		const paragraphs = numbered(4600, i => `Paragraph ${i} holds a single row of prose.`).join("\n\n");
		const content = `See [the docs][d] for details.\n\n${paragraphs}\n\n- [d]: https://example.com/docs\n`;
		expect(content.length).toBeGreaterThan(200 * 1024);
		const { collapsed, expanded, footer } = previewRows(content, 120);
		expect(collapsed[footer]).toContain(`… ${expanded.length - collapsed.length + 1} more lines`);
	});
});
