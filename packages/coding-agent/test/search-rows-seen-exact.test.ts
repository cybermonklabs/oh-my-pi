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
});

describe("grep rows read before the tag", () => {
	/** Greps `^needle` in `file`, writing `after` to it once the native search returns. */
	async function grepWhileChanging(file: string, after: string): Promise<string> {
		const realGrep = piNatives.grep;
		vi.spyOn(piNatives, "grep").mockImplementation(async (...args) => {
			const result = await realGrep(...args);
			await Bun.write(file, after);
			return result;
		});
		return grep("^needle", path.basename(file));
	}

	it("leaves a row unseen when its line changed after the search", async () => {
		const file = await write("race.txt", "keep\nneedle old\nkeep\n");
		expect(await grepWhileChanging(file, "keep\nneedle new\nkeep\n")).toContain("*2:needle old");
		expect(await put(file, 2, "EDITED")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe("keep\nneedle new\nkeep\n");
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

	it("counts context rows seen that print their whole line", async () => {
		const file = await write("ctx.txt", "before\nneedle\nafter\n");
		const output = await grep("^needle", "ctx.txt", { contextBefore: 1, contextAfter: 1 });
		expect(output).toContain(" 1:before\n*2:needle\n 3:after");
		await put(file, 3, "AFTER");
		expect(await Bun.file(file).text()).toBe("before\nneedle\nAFTER\n");
	});
});
