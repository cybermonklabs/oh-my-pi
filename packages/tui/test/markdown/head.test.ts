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
// Cached blocks do not avoid the source scans and lexes that these timings exercise.
const bestOf3 = (render: () => void): number => Math.min(elapsed(render), elapsed(render), elapsed(render));

describe("renderMarkdownHead", () => {
	for (const [name, doc] of [
		["a long document", `${paragraphs(5000)}\n`],
		// The lexer gives a lone leading newline no token, so the probe's tokens
		// start one byte into the window.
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
		// The lexer leaves the `.` after `\end{align}` out of every token, so
		// offsets summed from the token raws misplace the tokens after it.
		// The blank line after it ends the first probe window.
		const intro = `${paragraphs(40)}\n\n`;
		const env = "\\begin{align}\nx &= 1\n\\end{align}.\n\n";
		const fill = "y".repeat(PROBE_WINDOW_BYTES - intro.length - env.length - 2);
		const doc = `${intro}${fill}\n\n${env}${paragraphs(400)}\n`;
		const preview = head(doc);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("renders only rows of the full render when the cut falls after a bare math environment's closing line", () => {
		// The lexer leaves text after `\end{aligned}` out of every token, so a later
		// token starts beyond the sum of the preceding raws. Cutting by those
		// summed offsets would end the head inside a paragraph.
		const env = "\\begin{aligned}\nx &= 1\n\\end{aligned} where x is one.\n\n";
		const doc = `${paragraphs(3)}\n\n${env}${paragraphs(2000)}\n`;
		const preview = head(doc, 120, 1);
		expect(preview.truncated).toBe(true);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("keeps a display-math block the first window cuts short whole after an empty first line", () => {
		// The block opens inside the first 2,048-byte window and closes past it,
		// with blank lines inside, so only the math check stops a cut inside it.
		const body = Array.from({ length: 200 }, (_, i) => `x_${i} = y`).join("\n\n");
		const doc = `\n${paragraphs(30)}\n\n$$\n${body}\n$$\n\n${paragraphs(2000)}\n`;
		const preview = head(doc);
		expect(preview.truncated).toBe(true);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("renders the head of a bracket-heavy document faster than the whole document", () => {
		// The 30,000 `[` sit on one fenced line past the first probe window; the
		// later `]:` is on a line with no opening bracket. The reference check must
		// scan the whole run before cutting, so restarting at each `[` is quadratic.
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
		// The timing comparison must exercise a cut prefix, not the whole-render fallback.
		expect(head(doc).truncated).toBe(true);
	});

	it("cuts a document of display-math openers that never close about as fast as one with no openers", () => {
		// No `\]` line closes any of these `\[` paragraphs, so no block forms.
		// Searching the remaining source at each opener would repeat the same work.
		// The same-size control pays the same whole-document passes except one
		// closer search, so a large timing gap exposes repeated searches.
		const repeats = Math.ceil((1024 * 1024) / 6);
		const openers = "\\[\nx\n\n".repeat(repeats);
		const control = "yy\nx\n\n".repeat(repeats);
		const cut = (text: string) => () => {
			expect(head(text, 80).truncated).toBe(true);
		};
		expect(bestOf3(cut(openers))).toBeLessThan(5 * bestOf3(cut(control)));
	});

	it("probes past a display-math block whose closer is far away in one step", () => {
		// Every window before the distant `\]` stops at the `\[`. Doubling toward
		// the closer would re-lex the block each time; jumping just past it lets
		// the probes lex the first window and the block once.
		const doc = `Intro.\n\n\\[\n${paragraphs(3000)}\n\\]\n\n${paragraphs(3000)}\n`;
		const closerEnd = doc.indexOf("\\]\n\n") + 4;
		// A probe block-lexes directly; a render enters through `lex`, so count
		// only depth-zero block lexes toward the bytes spent probing.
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
		// Final-mode repair drops the bare fence as an orphan (prose before it,
		// a heading and table after it), so `- b` continues the list. A cut on the
		// unrepaired source would end the list at `- a19` and never show `- b`.
		const items = Array.from({ length: 20 }, (_, i) => `- a${i}`).join("\n");
		const doc = `${items}\n\n\`\`\`\n- b\n\n# Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${paragraphs(200)}\n`;
		const preview = head(doc);
		expect(preview.truncated).toBe(true);
		expect(preview.rows).toEqual(full(doc).slice(0, preview.rows.length));
	});

	it("renders the whole document when only no-break spaces follow the last cut", () => {
		// The fence holds no blank line, so the last cut after `Intro.` is past
		// the fence, followed only by no-break spaces. Those are not a blank line
		// to marked and render a row of their own. Cutting there would skip only
		// that row's render and turn an exact footer count into a minimum.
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
