/**
 * grep and ast_grep print rows from their own read of a file, and tag the file from a later read. A row counts as
 * seen only when its text is the whole line the tag names: a part of a line (an ast_grep match), or a line the file
 * no longer holds (a write between the search and the tag), leaves that line unseen, so an edit on it is refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import * as piNatives from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const NEVER_DISPLAYED = "never displayed";
const textOutput = (result: AgentToolResult<unknown>) =>
	result.content.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");

let cwd: string;
let session: ToolSession;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-search-seen-"));
	session = {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		settings: Settings.isolated({ "edit.mode": "hashline" }),
	} as unknown as ToolSession;
});

afterEach(async () => {
	vi.restoreAllMocks();
	await removeWithRetries(cwd);
});

async function write(name: string, content: string): Promise<string> {
	const file = path.join(cwd, name);
	await Bun.write(file, content);
	return file;
}

/** Replaces line `line` of `file` with `text` under the tag the last search left, returning the edit's text. */
async function put(file: string, line: number, text: string): Promise<string> {
	const tag = getEditStore(session).headHash(file);
	expect(tag).not.toBeNull();
	const result = await new EditTool(session, "hashline").execute("edit", {
		input: `[${file}#${tag}]\nPUT ${line}.=${line}:\n+${text}\n`,
	});
	return textOutput(result);
}

/**
 * The lines of `file` the store counts as seen under its current tag, without the entry 0 that a search records first.
 * Read it before an edit: a refused edit shows the lines around its anchor, and so counts them as seen.
 */
function seenLines(file: string): number[] {
	const store = getEditStore(session);
	const tag = store.headHash(file);
	expect(tag).not.toBeNull();
	return (store.seenLines(file, tag!) ?? []).filter(line => line > 0);
}

const astGrep = async (pat: string, selector: string) =>
	textOutput(await new AstGrepTool(session).execute("ast-grep", { pat, path: selector }));
const grep = async (pattern: string, selector: string, options = { contextBefore: 0, contextAfter: 0 }) =>
	textOutput(await new GrepTool(session, options).execute("grep", { pattern, path: selector }));

describe("ast_grep rows that are only part of their line", () => {
	it("leaves a line unseen when the match is part of it", async () => {
		const source = "const x = foo(1) || bar();\n";
		const file = await write("a.ts", source);
		const output = await astGrep("foo($A)", "a.ts");
		expect(output).toContain("*1:foo(1)");
		expect(await put(file, 1, "const x = foo(2);")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(source);
	});

	it("leaves the cut first and last lines of a multi-line match unseen and its inner lines seen", async () => {
		const source = "const x = call(\n\ta,\n\tb\n);\n";
		const file = await write("b.ts", source);
		const output = await astGrep("call($$$ARGS)", "b.ts");
		expect(output).toContain("*1:call(\n 2:\ta,\n 3:\tb\n 4:)");
		expect(seenLines(file)).toEqual([2, 3]);
		expect(await put(file, 4, ") as never;")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(source);
		await put(file, 2, "\tA,");
		expect(await Bun.file(file).text()).toBe("const x = call(\n\tA,\n\tb\n);\n");
	});

	it("counts a match that is its whole line as seen (control)", async () => {
		const file = await write("c.ts", "let y = 0;\nfoo(1)\n");
		await astGrep("foo($A)", "c.ts");
		await put(file, 2, "foo(2)");
		expect(await Bun.file(file).text()).toBe("let y = 0;\nfoo(2)\n");
	});

	it("leaves a line unseen when the file changed after the search", async () => {
		const file = await write("d.ts", "let y = 0;\nfoo(1)\n");
		const realAstGrep = piNatives.astGrep;
		vi.spyOn(piNatives, "astGrep").mockImplementation(async (...args) => {
			const result = await realAstGrep(...args);
			await Bun.write(file, "let y = 0;\nfoo(9)\n");
			return result;
		});
		expect(await astGrep("foo($A)", "d.ts")).toContain("*2:foo(1)");
		expect(await put(file, 2, "foo(2)")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe("let y = 0;\nfoo(9)\n");
	});

	it("keeps the line unseen when trailing white space changed between the search and the edit", async () => {
		const file = await write("spaced.ts", "const x = foo(1) || bar();\n// note\n");
		expect(await astGrep("foo($A)", "spaced.ts")).toContain("*1:foo(1)");
		// The tag leaves trailing white space out, so it still names the file.
		const spaced = "const x = foo(1) || bar();\n// note  \n";
		await Bun.write(file, spaced);
		expect(await put(file, 1, "const x = foo(2);")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(spaced);
	});
});

describe("grep rows read before the tag", () => {
	/** Greps `^needle` in `file`, writing `after` to it once the native search returns. */
	async function grepWhileChanging(
		file: string,
		after: string,
		options?: Parameters<typeof grep>[2],
	): Promise<string> {
		const realGrep = piNatives.grep;
		vi.spyOn(piNatives, "grep").mockImplementation(async (...args) => {
			const result = await realGrep(...args);
			await Bun.write(file, after);
			return result;
		});
		return grep("^needle", path.basename(file), options);
	}

	it("leaves a row unseen when its line changed after the search", async () => {
		const file = await write("race.txt", "keep\nneedle old\nkeep\n");
		expect(await grepWhileChanging(file, "keep\nneedle new\nkeep\n")).toContain("*2:needle old");
		expect(await put(file, 2, "EDITED")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe("keep\nneedle new\nkeep\n");
	});

	it("leaves a row unseen when a trailing character the tag counts joined its line after the search", async () => {
		const file = await write("nbsp-race.txt", "keep\nneedle\nkeep\n");
		expect(await grepWhileChanging(file, "keep\nneedle\u00A0\nkeep\n")).toMatch(/^\*2:needle$/m);
		expect(await put(file, 2, "EDITED")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe("keep\nneedle\u00A0\nkeep\n");
	});

	it("keeps a row seen when the change after the search left its line as it was", async () => {
		const file = await write("race-other.txt", "keep\nneedle old\nkeep\n");
		await grepWhileChanging(file, "keep\nneedle old\nchanged\n");
		await put(file, 2, "EDITED");
		expect(await Bun.file(file).text()).toBe("keep\nEDITED\nchanged\n");
	});

	it("counts a row seen when the file did not change (control)", async () => {
		const file = await write("still.txt", "keep\nneedle old\nkeep\n");
		await grep("^needle", "still.txt");
		await put(file, 2, "EDITED");
		expect(await Bun.file(file).text()).toBe("keep\nEDITED\nkeep\n");
	});

	it("counts rows seen whose line ends in white space grep does not print, or in CRLF", async () => {
		const file = await write("space.txt", "keep\r\nneedle one  \r\n\tneedle two\t\r\n");
		const output = await grep("needle", "space.txt");
		expect(output).toContain("*2:needle one\n");
		await put(file, 2, "ONE");
		await put(file, 3, "TWO");
		expect(await Bun.file(file).text()).toBe("keep\r\nONE\r\nTWO\r\n");
	});

	it("leaves a line unseen that ends in white space grep does not print but the tag counts", async () => {
		const source = "keep\nneedle\u00A0\nkeep\n";
		const file = await write("nbsp.txt", source);
		expect(await grep("^needle", "nbsp.txt")).toMatch(/^\*2:needle$/m);
		expect(await put(file, 2, "EDITED")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(source);
	});

	it("counts context rows seen that print their whole line", async () => {
		const file = await write("ctx.txt", "before\nneedle\nafter\n");
		const output = await grep("^needle", "ctx.txt", { contextBefore: 1, contextAfter: 1 });
		expect(output).toContain(" 1:before\n*2:needle\n 3:after");
		await put(file, 3, "AFTER");
		expect(await Bun.file(file).text()).toBe("before\nneedle\nAFTER\n");
	});

	it("counts a whole context row that ends in `...` as seen, and not a context row grep cut", async () => {
		// 510 bytes, within grep's 512-byte column limit; the 600-byte line prints as its first 509 bytes and `...`.
		const whole = `${"x".repeat(507)}...`;
		const long = "y".repeat(600);
		const file = await write("dots.txt", `needle\n${whole}\nneedle\n${long}\n`);
		const output = await grep("^needle", "dots.txt", { contextBefore: 0, contextAfter: 1 });
		expect(output).toContain(`*1:needle\n 2:${whole}\n*3:needle\n 4:${"y".repeat(509)}...`);
		expect(seenLines(file)).toEqual([1, 2, 3]);
		await put(file, 4, "Y");
		expect(await Bun.file(file).text()).toBe(`needle\n${whole}\nneedle\n${long}\n`);
		await put(file, 2, "X");
		expect(await Bun.file(file).text()).toBe(`needle\nX\nneedle\n${long}\n`);
	});

	it("leaves a context row grep cut unseen when a change after the search made its line read as the cut", async () => {
		const cut = `${"y".repeat(509)}...`;
		const file = await write("cut-race.txt", `needle\n${"y".repeat(600)}\n`);
		const output = await grepWhileChanging(file, `needle\n${cut}\n`, { contextBefore: 0, contextAfter: 1 });
		expect(output).toContain(`*1:needle\n 2:${cut}`);
		expect(await put(file, 2, "Y")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(`needle\n${cut}\n`);
	});
});

describe("a file whose text the store does not keep", () => {
	// Past 4 MiB the store hashes a file but keeps no text: no row can be checked against it, and the edit guard lets
	// such a tag anchor any line within the display width. So a search prints the file's rows without a tag.
	const padding = "pad pad pad pad\n".repeat(300_000);
	const TAG_HEADER = /#[0-9A-F]{4}\]/;

	it("gets no tag from ast_grep, whose match shows part of its line", async () => {
		await write("big.ts", `const x = foo(1) || bar();\n/*\n${padding}*/\n`);
		const output = await astGrep("foo($A)", "big.ts");
		expect(output).toContain("*1|foo(1)");
		expect(output).not.toMatch(TAG_HEADER);
	});

	it("gets no tag from grep, whose row the file may no longer hold when the tag is taken", async () => {
		await write("big.txt", `needle old\n${padding}`);
		const output = await grep("^needle", "big.txt");
		expect(output).toContain("*1|needle old");
		expect(output).not.toMatch(TAG_HEADER);
	});

	it("keeps checking a tag whose text the store kept before trailing white space took the file past 4 MiB", async () => {
		const file = await write("grown.ts", "const x = foo(1) || bar();\n// note\n");
		await astGrep("foo($A)", "grown.ts");
		const grown = `const x = foo(1) || bar();\n// note${" ".repeat(4.5 * 1024 * 1024)}\n`;
		await Bun.write(file, grown);
		// The kept version has the same lines but trailing white space, so its tag still names the file.
		expect(await astGrep("foo($A)", "grown.ts")).toMatch(TAG_HEADER);
		expect(await put(file, 1, "const x = foo(2);")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(grown);
	});
});

describe("a search whose own later files evict its snapshots", () => {
	it("keeps the evicted files' lines unseen", async () => {
		// 17 files just under the 4 MiB snapshot cap outgrow the store's 64 MiB, so recording the later ones evicts the
		// first ones this search tagged.
		const padding = "pad pad pad pad\n".repeat(261_000);
		const names = Array.from({ length: 17 }, (_, i) => `big${String(i).padStart(2, "0")}.txt`);
		const files = await Promise.all(names.map((name, i) => write(name, `needle ${i}\nkeep\n${padding}`)));
		const output = await grep("^needle", ".");
		const store = getEditStore(session);
		const evicted = files.filter(file => store.headHash(file) === null);
		expect(evicted.length).toBeGreaterThan(0);
		const file = evicted[0]!;
		const tag = new RegExp(`${path.basename(file)}#([0-9A-F]{4})`).exec(output)?.[1];
		expect(tag).toBeDefined();
		const result = await new EditTool(session, "hashline").execute("edit", {
			input: `[${file}#${tag}]\nPUT 2.=2:\n+EDITED\n`,
		});
		expect(textOutput(result)).toContain(NEVER_DISPLAYED);
		expect((await Bun.file(file).text()).startsWith(`needle ${files.indexOf(file)}\nkeep\n`)).toBe(true);
	}, 30_000);
});
