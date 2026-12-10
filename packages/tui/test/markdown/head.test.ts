import { describe, expect, it } from "bun:test";
import { Lexer } from "@oh-my-pi/pi-utils/marked";
import { renderMarkdown, renderMarkdownHead } from "../../src/text/markdown";
import { PROBE_WINDOW_BYTES } from "../../src/text/markdown/render";
import { loadThemeSync } from "../../src/theme";

const options = { theme: loadThemeSync("dark") };
const paragraphs = (count: number) =>
	Array.from({ length: count }, (_, i) => `Paragraph ${i} holds a single row of prose.`).join("\n\n");
const head = (doc: string, width = 120, minRows = 12) => renderMarkdownHead(doc, width, options, minRows);
const full = (doc: string, width = 120) => renderMarkdown(doc, width, options);
const elapsed = (render: () => void): number => {
	const start = Bun.nanoseconds();
	render();
	return Bun.nanoseconds() - start;
};
// The new renderer caches individual blocks. Repeated probes still pay their source scans and lexes.
const bestOf3 = (render: () => void): number => Math.min(elapsed(render), elapsed(render), elapsed(render));

describe("renderMarkdownHead", () => {
	for (const [name, doc] of [
		["a long document", `${paragraphs(5000)}\n`],
		["a long document whose first line is empty", `\n${paragraphs(5000)}\n`],
	] as const) {
		it(`renders only the leading rows of ${name}`, () => {
			const preview = head(doc);
			const rows = full(doc);
			expect(preview.truncated).toBe(true);
			expect(preview.rows.length).toBeGreaterThan(12);
			expect(preview.rows.length).toBeLessThan(rows.length);
			expect(preview.rows).toEqual(rows.slice(0, preview.rows.length));
		});
	}

	it("renders only rows of the full render when a bare math environment's closing line goes on", () => {
		const intro = `${paragraphs(40)}\n\n`;
		const env = "\\begin{align}\nx &= 1\n\\end{align}.\n\n";
		const fill = "y".repeat(PROBE_WINDOW_BYTES - intro.length - env.length - 2);
		const doc = `${intro}${fill}\n\n${env}${paragraphs(400)}\n`;
		const preview = head(doc);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("renders only rows of the full render when the cut falls after a bare math environment's closing line", () => {
		const env = "\\begin{aligned}\nx &= 1\n\\end{aligned} where x is one.\n\n";
		const doc = `${paragraphs(3)}\n\n${env}${paragraphs(2000)}\n`;
		const preview = head(doc, 120, 1);
		expect(preview.truncated).toBe(true);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("keeps a display-math block the first window cuts short whole after an empty first line", () => {
		const body = Array.from({ length: 200 }, (_, i) => `x_${i} = y`).join("\n\n");
		const doc = `\n${paragraphs(30)}\n\n$$\n${body}\n$$\n\n${paragraphs(2000)}\n`;
		const preview = head(doc);
		expect(preview.truncated).toBe(true);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("renders the head of a bracket-heavy document faster than the whole document", () => {
		const doc = `${paragraphs(200)}\n\n\`\`\`\n${"[".repeat(30_000)}\n\`\`\`\n\nA note]: no bracket opens it.\n\n${paragraphs(2000)}\n`;
		expect(
			bestOf3(() => {
				head(doc);
			}),
		).toBeLessThan(
			elapsed(() => {
				full(doc);
			}),
		);
		expect(head(doc).truncated).toBe(true);
	});

	it("cuts a document of display-math openers that never close about as fast as one with no openers", () => {
		const repeats = Math.ceil((1024 * 1024) / 6);
		const openers = "\\[\nx\n\n".repeat(repeats);
		const control = "yy\nx\n\n".repeat(repeats);
		const cut = (text: string) => () => {
			expect(head(text, 80).truncated).toBe(true);
		};
		expect(bestOf3(cut(openers))).toBeLessThan(5 * bestOf3(cut(control)));
	});

	it("probes past a display-math block whose closer is far away in one step", () => {
		const doc = `Intro.\n\n\\[\n${paragraphs(3000)}\n\\]\n\n${paragraphs(3000)}\n`;
		const closerEnd = doc.indexOf("\\]\n\n") + 4;
		const proto = Lexer.prototype;
		const { lex, blockTokens } = proto;
		let lexDepth = 0;
		let probedBytes = 0;
		proto.lex = function (this: Lexer, src: string) {
			lexDepth++;
			try {
				return lex.call(this, src);
			} finally {
				lexDepth--;
			}
		};
		proto.blockTokens = function (this: Lexer, src: string, tokens = this.tokens) {
			if (lexDepth === 0 && tokens === this.tokens) probedBytes += src.length;
			return blockTokens.call(this, src, tokens);
		};
		let truncated: boolean;
		try {
			truncated = head(doc).truncated;
		} finally {
			proto.lex = lex;
			proto.blockTokens = blockTokens;
		}
		expect(truncated).toBe(true);
		expect(probedBytes).toBeGreaterThan(closerEnd);
		expect(probedBytes).toBeLessThan(closerEnd + 2 * PROBE_WINDOW_BYTES);
	});

	it("cuts the text the renderer lexes after repairing an orphan closing fence", () => {
		const items = Array.from({ length: 20 }, (_, i) => `- a${i}`).join("\n");
		const doc = `${items}\n\n\`\`\`\n- b\n\n# Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${paragraphs(200)}\n`;
		const preview = head(doc);
		expect(preview.truncated).toBe(true);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("renders the whole document when only no-break spaces follow the last cut", () => {
		const code = Array.from({ length: 400 }, (_, i) => `const value${i} = ${i};`).join("\n");
		const doc = `Intro.\n\n\`\`\`ts\n${code}\n\`\`\`\n\n\u00a0\u00a0\u00a0`;
		const preview = head(doc, 80);
		expect(preview.truncated).toBe(false);
		expect(preview.rows).toEqual(full(doc, 80));
	});

	for (const [name, doc] of [
		["CRLF line endings", `${paragraphs(600)}\n`.replaceAll("\n", "\r\n")],
		["a document under 4 KB", `${paragraphs(80)}\n`],
	] as const) {
		it(`renders the whole document for ${name}`, () => {
			const preview = head(doc);
			expect(preview.truncated).toBe(false);
			expect(preview.rows).toEqual(full(doc));
		});
	}
});
