/**
 * Regression: column truncation in `read` is display-only. The snapshot
 * recorded for the hashline TAG returned to the model MUST contain the
 * on-disk content, not the ellipsis-truncated display content.
 *
 * Before the fix, `collectedLines` was mutated in place with `…`-terminated
 * lines and that mutated array was passed straight to the snapshot store.
 * Every subsequent edit on a file with any line wider than
 * `tools.outputMaxColumns` failed with a permanent hash-mismatch loop
 * (`Section is bound to #XYZ, but the current file hashes to #ABC`).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { renameSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

import { normalizeToLF } from "@oh-my-pi/pi-coding-agent/edit/normalize";
import { RACY_STAMP_WINDOW_MS } from "@oh-my-pi/pi-coding-agent/tools/racy-stamp";
import { lastContentLine, lfNormalizedLength } from "@oh-my-pi/pi-coding-agent/tools/write";
import { cfgReadSummarizeEnabled, cfgToolsOutputMaxColumns } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as piNatives from "@oh-my-pi/pi-natives";

const HASHLINE_HEADER_LINE = /^\[([^#\r\n]+)#([0-9A-F]{4})\]$/m;
const COLUMN_CAP = 64;
const LONG_LINE_LEN = COLUMN_CAP * 3;

function textOutput(result: AgentToolResult<unknown>): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

function createSession(cwd: string, overrides: Record<string, unknown> = {}): ToolSession {
	const settings = Settings.isolated(overrides);
	cfgToolsOutputMaxColumns.set(settings, COLUMN_CAP);
	cfgReadSummarizeEnabled.set(settings, false);
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings,
		enableLsp: false,
	};
}

function extractHeader(text: string): { header: string; tag: string; relPath: string } {
	const match = HASHLINE_HEADER_LINE.exec(text);
	if (!match) throw new Error(`no hashline header in:\n${text}`);
	const [header, relPath, tag] = match;
	return { header: header!, tag: tag!, relPath: relPath! };
}

async function applyEditWithTag(args: { session: ToolSession; header: string; patchBody: string }): Promise<void> {
	const patchInput = `${args.header}\n${args.patchBody}`;
	await new EditTool(args.session, "hashline").execute("call-edit", { input: patchInput });
}

describe("read tool column truncation vs hashline snapshot", () => {
	let tmpDir: string;

	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-column-trunc-test-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	it("snapshot keeps untruncated content for a full-file read with long lines", async () => {
		const filePath = path.join(tmpDir, "wide.txt");
		const longLine = "x".repeat(LONG_LINE_LEN);
		const fullText = `first short line\n${longLine}\nthird short line\n`;
		await fs.writeFile(filePath, fullText);

		const session = createSession(tmpDir);
		const tool = new ReadTool(session);
		const result = await tool.execute("call-1", { path: filePath });
		const text = textOutput(result);

		// Sanity: display IS column-truncated.
		expect(text).toContain("…");
		expect(text).not.toContain(longLine);

		const { tag } = extractHeader(text);
		const snapshot = getEditStore(session).byHashText(filePath, tag);
		expect(snapshot).not.toBeNull();

		// The snapshot MUST hold the on-disk text, not the display-truncated version.
		expect(snapshot).toBe(fullText);
		expect(snapshot?.split("\n")[1]).toBe(longLine);
	});

	it("range read snapshot keeps untruncated content for long lines", async () => {
		const filePath = path.join(tmpDir, "wide-range.txt");
		const longLine = "y".repeat(LONG_LINE_LEN);
		const fullText = `head\n${longLine}\ntail\n`;
		await fs.writeFile(filePath, fullText);

		const session = createSession(tmpDir);
		const tool = new ReadTool(session);
		const result = await tool.execute("call-range", { path: `${filePath}:1-3` });
		const text = textOutput(result);
		expect(text).toContain("…");

		const { tag } = extractHeader(text);
		const snapshot = getEditStore(session).byHashText(filePath, tag);
		expect(snapshot?.split("\n")[1]).toBe(longLine);
	});

	it("multi-range read snapshot keeps untruncated content for long lines", async () => {
		const filePath = path.join(tmpDir, "wide-multi.txt");
		const longLine = "z".repeat(LONG_LINE_LEN);
		const fullText = ["a", longLine, "c", "d", "e", longLine, "g"].join("\n");
		await fs.writeFile(filePath, fullText);

		const session = createSession(tmpDir);
		const tool = new ReadTool(session);
		const result = await tool.execute("call-multi", { path: `${filePath}:1-2,6-7` });
		const text = textOutput(result);
		expect(text).toContain("…");

		const { tag } = extractHeader(text);
		const snapshot = getEditStore(session).byHashText(filePath, tag);
		expect(snapshot?.split("\n")[1]).toBe(longLine);
		expect(snapshot?.split("\n")[5]).toBe(longLine);
	});

	it("edit can apply against a file with long lines without re-reading", async () => {
		// The bug: after reading a file with column-truncated lines, ANY follow-up
		// hashline edit failed with "current file hashes to #XYZ" because the
		// recorded snapshot held `…`-suffixed lines instead of the on-disk content.
		const filePath = path.join(tmpDir, "editable-wide.txt");
		const longLine = "w".repeat(LONG_LINE_LEN);
		const original = `intro\n${longLine}\noutro\n`;
		await fs.writeFile(filePath, original);

		const session = createSession(tmpDir);
		const readTool = new ReadTool(session);
		const readResult = await readTool.execute("call-read", { path: filePath });
		const readText = textOutput(readResult);
		const { header } = extractHeader(readText);

		// Replace line 3 ("outro") using the TAG returned by the truncating read.
		await applyEditWithTag({
			session,
			header,
			patchBody: "PUT 3-3:\n+epilogue\n",
		});

		const after = await fs.readFile(filePath, "utf8");
		expect(after).toBe(`intro\n${longLine}\nepilogue\n`);
	});

	it("rejects a PUT or CUT of a column-cut line until a raw read shows its tail", async () => {
		const filePath = path.join(tmpDir, "tail.txt");
		const longLine = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		const original = `first\n${longLine}\nlast\n`;
		await fs.writeFile(filePath, original);

		const session = createSession(tmpDir);
		cfgToolsOutputMaxColumns.set(session.settings, 768);
		const readTool = new ReadTool(session);
		const readText = textOutput(await readTool.execute("read-cut", { path: filePath }));
		const { header } = extractHeader(readText);
		const shownLine = readText
			.split("\n")
			.find(line => line.startsWith("2:"))!
			.slice(2);
		expect(shownLine.endsWith("…")).toBe(true);

		const editTool = new EditTool(session, "hashline");
		for (const body of [
			`PUT 2.=2:\n+${shownLine.slice(0, -1).replace("note:", "NOTE:")}\n`,
			`PUT 2.=2:\n+${shownLine.replace("note:", "NOTE:")}\n`,
			"CUT 2.=2\n",
		]) {
			const result = await editTool.execute("edit-cut", { input: `${header}\n${body}` });
			expect(textOutput(result)).toContain("tail.txt:2:raw");
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		}

		const raw = textOutput(await readTool.execute("read-raw", { path: `${filePath}:2-2:raw` }));
		expect(raw).toContain(longLine);
		await editTool.execute("edit-full", {
			input: `${header}\nPUT 2.=2:\n+${longLine.replace("note:", "NOTE:")}\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe(original.replace("note:", "NOTE:"));
	});

	it("rejects a cut line in a multi-range read but allows edits to the other displayed range", async () => {
		const filePath = path.join(tmpDir, "multi-cut.txt");
		const longLine = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		const original = `first\n${longLine}\nthird\nfourth\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir);
		cfgToolsOutputMaxColumns.set(session.settings, 768);
		const readText = textOutput(
			await new ReadTool(session).execute("read-multi-cut", { path: `${filePath}:2-2,4-4` }),
		);
		const { header } = extractHeader(readText);
		const editTool = new EditTool(session, "hashline");
		const cut = await editTool.execute("edit-multi-cut", {
			input: `${header}\nCUT 2.=2\n`,
		});
		expect(textOutput(cut)).toContain("multi-cut.txt:2:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
		await editTool.execute("edit-multi-full", {
			input: `${header}\nPUT 4.=4:\n+FOURTH\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe(original.replace("fourth", "FOURTH"));
	});

	it("rejects a block PUT or CUT whose interior holds a column-cut line", async () => {
		const filePath = path.join(tmpDir, "block.ts");
		const longLine = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		const original = `function f() {\n\tconst x = "${longLine}";\n\treturn x;\n}\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir);
		cfgToolsOutputMaxColumns.set(session.settings, 768);
		const readText = textOutput(await new ReadTool(session).execute("read-block", { path: filePath }));
		const { header } = extractHeader(readText);
		const shownLine = readText
			.split("\n")
			.find(line => line.startsWith("2:"))!
			.slice(2, -1);
		const editTool = new EditTool(session, "hashline");
		for (const body of [`PUT 1*:\n+function f() {\n+${shownLine}\n+\treturn x.trim();\n+}\n`, "CUT 1*\n"]) {
			const result = await editTool.execute("edit-block", { input: `${header}\n${body}` });
			expect(textOutput(result)).toContain("block.ts:2:raw");
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		}
	});

	it("marks a line seen when column capping is disabled", async () => {
		const filePath = path.join(tmpDir, "uncapped.txt");
		const longLine = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		await fs.writeFile(filePath, `${longLine}\n`);
		const session = createSession(tmpDir);
		cfgToolsOutputMaxColumns.set(session.settings, 0);
		const readText = textOutput(await new ReadTool(session).execute("read-full", { path: filePath }));
		const { header } = extractHeader(readText);
		await new EditTool(session, "hashline").execute("edit-full", {
			input: `${header}\nPUT 1.=1:\n+${longLine.replace("note:", "NOTE:")}\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe(`${longLine.replace("note:", "NOTE:")}\n`);
	});

	it("does not treat a clipped grep match as an editable full line", async () => {
		const filePath = path.join(tmpDir, "grep-wide.txt");
		const longLine = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		const original = `${longLine}\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir);
		const grepText = textOutput(
			await new GrepTool(session).execute("grep-cut", {
				pattern: "note:",
				path: filePath,
			}),
		);
		expect(grepText).not.toContain("END-OF-LINE-TAIL");
		const tag = getEditStore(session).headHash(filePath);
		expect(tag).not.toBeNull();
		const result = await new EditTool(session, "hashline").execute("edit-grep-cut", {
			input: `[${filePath}#${tag}]\nPUT 1.=1:\n+NOTE: cut\n`,
		});
		expect(textOutput(result)).toContain("grep-wide.txt:1:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	it("treats a grep match line shown whole at grep.maxColumns 0 as seen whole", async () => {
		const filePath = path.join(tmpDir, "grep-whole.txt");
		const longLine = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		await fs.writeFile(filePath, `${longLine}\n`);
		const session = createSession(tmpDir, { "grep.maxColumns": 0 });
		const grepText = textOutput(
			await new GrepTool(session).execute("grep-whole", {
				pattern: "note:",
				path: filePath,
			}),
		);
		expect(grepText).toContain("END-OF-LINE-TAIL");
		const tag = getEditStore(session).headHash(filePath);
		expect(tag).not.toBeNull();
		await new EditTool(session, "hashline").execute("edit-grep-whole", {
			input: `[${filePath}#${tag}]\nPUT 1.=1:\n+NOTE: whole\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe("NOTE: whole\n");
	});

	/** Greps `pattern` in a file of `lines` under `overrides`, then tries `PUT n.=n` on each of `edits`. */
	async function grepThenEdit(
		name: string,
		lines: string[],
		pattern: string,
		overrides: Record<string, unknown>,
		edits: number[],
	): Promise<{ grepText: string; filePath: string; replies: string[] }> {
		const filePath = path.join(tmpDir, name);
		await fs.writeFile(filePath, `${lines.join("\n")}\n`);
		const session = createSession(tmpDir, overrides);
		const grepText = textOutput(await new GrepTool(session).execute(`grep-${name}`, { pattern, path: filePath }));
		const replies: string[] = [];
		for (const line of edits) {
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			const result = await new EditTool(session, "hashline").execute(`edit-${name}-${line}`, {
				input: `[${filePath}#${tag}]\nPUT ${line}.=${line}:\n+EDITED ${line}\n`,
			});
			replies.push(textOutput(result));
		}
		return { grepText, filePath, replies };
	}

	it("does not treat a grep match line the 50 KB result cap left out as seen", async () => {
		const first = `note: ${"abcdefghij".repeat(3000)} FIRST-LINE-END`;
		const second = `note: ${"abcdefghij".repeat(3000)} END-OF-LINE-TAIL`;
		const { grepText, filePath, replies } = await grepThenEdit(
			"grep-capped.txt",
			[first, second],
			"note:",
			{ "grep.maxColumns": 0, "grep.contextBefore": 0, "grep.contextAfter": 0 },
			[2, 1],
		);
		expect(grepText).toContain("FIRST-LINE-END");
		expect(grepText).not.toContain("END-OF-LINE-TAIL");
		expect(replies[0]).not.toContain("EDITED 2");
		expect(await fs.readFile(filePath, "utf8")).toBe(`EDITED 1\n${second}\n`);
	});

	it("treats every block of a pattern that spans lines as seen when nothing cuts the result", async () => {
		const lines = ["sep", "BEGIN a", "END", "sep", "BEGIN b", "END", "sep"];
		const { filePath } = await grepThenEdit(
			"grep-blocks-uncut.txt",
			lines,
			"BEGIN.*\\nEND",
			{ "grep.contextBefore": 0, "grep.contextAfter": 0 },
			[5],
		);
		expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.with(4, "EDITED 5").join("\n")}\n`);
	});

	// A match of a pattern that spans lines is one row of several lines; the cap counts lines.
	for (const [label, pattern] of [
		["a pattern that spans lines", "BEGIN.*\\nEND"],
		["a one-line pattern (control)", "^BEGIN"],
	] as const) {
		it(`does not treat a block the 50 KB cap left out as seen at grep.maxColumns 0, for ${label}`, async () => {
			const lines = [
				"sep",
				`BEGIN${"y".repeat(30_000)}`,
				"END",
				"sep",
				`BEGIN${"z".repeat(30_000)}TAIL`,
				"END",
				"sep",
			];
			const { grepText, filePath } = await grepThenEdit(
				`grep-block-${label.length}.txt`,
				lines,
				pattern,
				{ "grep.maxColumns": 0, "grep.contextBefore": 0, "grep.contextAfter": 0 },
				[5],
			);
			expect(grepText).not.toContain("TAIL");
			expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.join("\n")}\n`);
		});

		it(`does not treat a block the 50 KB cap left out as seen at the default cap, for ${label}`, async () => {
			const lines = Array.from({ length: 150 }, (_, index) => [
				`BEGIN-${index} ${"q".repeat(400)}`,
				"END",
				"sep",
			]).flat();
			const { grepText, filePath } = await grepThenEdit(
				`grep-blocks-${label.length}.txt`,
				lines,
				pattern === "^BEGIN" ? "^BEGIN-" : "BEGIN-\\d+ .*\\nEND",
				{ "grep.contextBefore": 0, "grep.contextAfter": 0 },
				[448],
			);
			expect(grepText).not.toContain("BEGIN-149 ");
			expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.join("\n")}\n`);
		});
	}

	it("treats a whole context line ending in `...` as seen at grep.maxColumns 0", async () => {
		const dotted = `note: ${"abcdefghij".repeat(40)}...`;
		expect(Buffer.byteLength(dotted)).toBeLessThan(512 - 6);
		const { grepText, filePath } = await grepThenEdit(
			"grep-dotted.txt",
			[dotted, "needle"],
			"^needle$",
			{ "grep.maxColumns": 0, "grep.contextBefore": 1, "grep.contextAfter": 0 },
			[1],
		);
		expect(grepText).toContain(dotted);
		expect(await fs.readFile(filePath, "utf8")).toBe("EDITED 1\nneedle\n");
	});

	// A context line native grep did not cut can still end in `...` and come close to the fetch
	// width; it is judged against the tagged snapshot, so it stays editable.
	for (const [label, dotted, overrides] of [
		["510 bytes, at the default width", `note: ${"x".repeat(501)}...`, {}],
		["512 bytes, at the default width", `note: ${"x".repeat(503)}...`, {}],
		["3 bytes, at grep.maxColumns 4", "...", { "grep.maxColumns": 4 }],
	] as const) {
		it(`treats a whole context line ending in \`...\` as seen: ${label}`, async () => {
			const { grepText, filePath } = await grepThenEdit(
				`grep-dotted-${Buffer.byteLength(dotted)}.txt`,
				[dotted, "needle"],
				"^needle$",
				{ "grep.contextBefore": 1, "grep.contextAfter": 0, ...overrides },
				[1],
			);
			expect(grepText).toContain(dotted);
			expect(await fs.readFile(filePath, "utf8")).toBe("EDITED 1\nneedle\n");
		});
	}

	// Native grep trims trailing Unicode white space (Rust's `trim_end`) before it measures and
	// prints a line, so a context line past the fetch width only by trailing spaces, or ending in a
	// character JavaScript's `trimEnd` keeps (U+0085), is printed whole and stays editable.
	for (const [label, source, printed] of [
		["trailing spaces past the default width", `${"a".repeat(500)}...${" ".repeat(20)}`, `${"a".repeat(500)}...`],
		["a line ending in U+0085", "hello...\u0085", "hello..."],
	] as const) {
		it(`treats a whole context line ending in \`...\` as seen: ${label}`, async () => {
			const { grepText, filePath } = await grepThenEdit(
				`grep-dotted-trimmed-${source.length}.txt`,
				[source, "needle"],
				"^needle$",
				{ "grep.contextBefore": 1, "grep.contextAfter": 0 },
				[1],
			);
			expect(grepText).toContain(`1:${printed}\n`);
			expect(await fs.readFile(filePath, "utf8")).toBe("EDITED 1\nneedle\n");
		});
	}

	// Native grep prints line 1's byte-order mark, which the snapshot drops: a whole line 1 ending in
	// `...` is still the snapshot line once the mark is set aside.
	it("treats a whole BOM line 1 ending in `...` as seen", async () => {
		const { grepText, filePath } = await grepThenEdit(
			"grep-dotted-bom.txt",
			["\uFEFFnote: dotted...", "needle"],
			"^needle$",
			{ "grep.contextBefore": 1, "grep.contextAfter": 0 },
			[1],
		);
		expect(grepText).toContain("note: dotted...");
		expect(await fs.readFile(filePath, "utf8")).toBe("\uFEFFEDITED 1\nneedle\n");
	});

	// The snapshot's text is copied out of the store only to judge a context line ending in `...`,
	// for a file not written since the search started (one written since is checked row by row; see
	// "a file that changes between the search and the tag"). The clock is set past the racy window
	// from the file's change time. The dotted line is the control.
	for (const [label, lines, contextBefore, reads] of [
		["no context lines", ["note: plain", "needle"], 0, false],
		["context lines, none ending in `...`", ["note: plain", "needle"], 1, false],
		["a context line ending in `...` (control)", ["note: dotted...", "needle"], 1, true],
	] as const) {
		it(`reads the tagged snapshot's text only for a dotted context line: ${label}`, async () => {
			const filePath = path.join(tmpDir, `grep-snapshot-reads-${contextBefore}-${reads}.txt`);
			await fs.writeFile(filePath, `${lines.join("\n")}\n`);
			const { ctimeMs } = await fs.stat(filePath);
			setSystemTime(new Date(Math.ceil(ctimeMs) + RACY_STAMP_WINDOW_MS + 200));
			try {
				const session = createSession(tmpDir, { "grep.contextBefore": contextBefore, "grep.contextAfter": 0 });
				const byHashText = vi.spyOn(getEditStore(session), "byHashText");
				await new GrepTool(session).execute("grep-snapshot-reads", { pattern: "^needle$", path: filePath });
				expect(byHashText.mock.calls.length > 0).toBe(reads);
			} finally {
				setSystemTime();
			}
		});
	}

	// Native grep keeps a trailing U+FEFF that JavaScript's trim drops, so a cut line whose hidden
	// tail is U+FEFF can match its trimmed snapshot line; only a line no longer than the fetch width
	// can have been shown whole.
	const feff = "\uFEFF";
	for (const [label, lines, overrides, target] of [
		["at grep.maxColumns 0", [`${"x".repeat(509)}...${feff}`, "needle"], { "grep.maxColumns": 0 }, 1],
		["at the default width", [`${"x".repeat(509)}...${feff}`, "needle"], {}, 1],
		["with two U+FEFF", [`${"x".repeat(509)}...${feff}${feff}`, "needle"], {}, 1],
		["at grep.maxColumns 100", [`${"x".repeat(97)}...${feff}`, "needle"], { "grep.maxColumns": 100 }, 1],
		[
			"after the match",
			["needle", `${"x".repeat(509)}...${feff}`],
			{ "grep.contextBefore": 0, "grep.contextAfter": 1 },
			2,
		],
		["on a BOM line 1", [`${feff}${"x".repeat(506)}...${feff}`, "needle"], {}, 1],
	] as const) {
		it(`does not treat a cut context line whose hidden tail is U+FEFF as seen: ${label}`, async () => {
			const { filePath } = await grepThenEdit(
				`grep-feff-${label.replaceAll(/\W+/g, "-")}.txt`,
				[...lines],
				"^needle$",
				{ "grep.contextBefore": 1, "grep.contextAfter": 0, ...overrides },
				[target],
			);
			expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.join("\n")}\n`);
		});
	}

	it("does not treat a context line over 512 bytes as seen at grep.maxColumns 0", async () => {
		const line = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		const original = `${line}\nneedle\n`;
		const { grepText, filePath } = await grepThenEdit(
			"grep-long-context.txt",
			[line, "needle"],
			"^needle$",
			{ "grep.maxColumns": 0, "grep.contextBefore": 1, "grep.contextAfter": 0 },
			[1],
		);
		expect(grepText).not.toContain("END-OF-LINE-TAIL");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	// A continuation line of a match that spans lines has no gutter, so text such as `7: value`
	// in it must not count as a displayed line 7; the line after it is the control.
	for (const [label, line] of [
		["the line its text names", 7],
		["another unshown line (control)", 8],
	] as const) {
		it(`does not treat ${label} as seen from a continuation line`, async () => {
			const lines = ["sep", "BEGIN", "7: value", "sep", "sep", "sep", "line seven", "line eight", "sep"];
			const { filePath } = await grepThenEdit(
				`grep-continuation-${line}.txt`,
				lines,
				"BEGIN\\n7:",
				{ "grep.contextBefore": 0, "grep.contextAfter": 0 },
				[line],
			);
			expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.join("\n")}\n`);
		});

		it(`does not treat ${label} as seen from the continuation line of a block the cap dropped, at 0`, async () => {
			const target = line + 2;
			const lines = [
				"sep",
				`BEGIN ${"y".repeat(30_000)}`,
				"END",
				"sep",
				`BEGIN ${"z".repeat(30_000)}`,
				"9: prefix-like",
				"sep",
				"sep",
				"line nine",
				"line ten",
				"sep",
			];
			const { filePath } = await grepThenEdit(
				`grep-dropped-continuation-${target}.txt`,
				lines,
				"BEGIN.*\\n\\S+",
				{ "grep.maxColumns": 0, "grep.contextBefore": 0, "grep.contextAfter": 0 },
				[target],
			);
			expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.join("\n")}\n`);
		});
	}

	// An ast_grep capture that spans lines is printed as written after `meta:`, so its lines have
	// no gutter: a capture line `7: x,` must not count as a displayed line 7.
	for (const [label, line] of [
		["the line a capture line names", 7],
		["another unshown line (control)", 8],
	] as const) {
		it(`does not treat ${label} as seen from an ast_grep capture that spans lines`, async () => {
			const filePath = path.join(tmpDir, `capture-${line}.ts`);
			const lines = [
				"call({",
				"7: x,",
				"});",
				"const a = 1;",
				"const b = 2;",
				"const c = 3;",
				"const seven = 7;",
				"const eight = 8;",
				"const nine = 9;",
			];
			const original = `${lines.join("\n")}\n`;
			await fs.writeFile(filePath, original);
			const session = createSession(tmpDir);
			const astText = textOutput(
				await new AstGrepTool(session).execute("ast-capture", { pat: "call($A)", path: filePath }),
			);
			expect(astText).toContain("\n7: x,");
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			await new EditTool(session, "hashline").execute(`edit-capture-${line}`, {
				input: `[${filePath}#${tag}]\nPUT ${line}.=${line}:\n+EDITED\n`,
			});
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		});
	}

	/** Runs ast_grep `foo($A)` over a file of `lines`, then tries `PUT n.=n` on each of `edits`. */
	async function astGrepThenEdit(
		name: string,
		lines: string[],
		edits: number[],
	): Promise<{ astText: string; filePath: string; original: string }> {
		const filePath = path.join(tmpDir, name);
		const original = `${lines.join("\n")}\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir);
		const astText = textOutput(
			await new AstGrepTool(session).execute(`ast-${name}`, { pat: "foo($A)", path: filePath }),
		);
		for (const line of edits) {
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			await new EditTool(session, "hashline").execute(`edit-${name}-${line}`, {
				input: `[${filePath}#${tag}]\nPUT ${line}.=${line}:\n+EDITED ${line}\n`,
			});
		}
		return { astText, filePath, original };
	}

	const astLines = [
		"const keep = 1; const x = foo(1); // TAIL-NOT-SHOWN",
		"const a = 2;",
		"const b = 3;",
		"foo(2)",
		"const c = 4;",
	];

	// ast_grep prints a match's own text, so a match inside a longer line shows only part of it.
	for (const [label, line] of [
		["a line ast_grep printed only part of", 1],
		["a line ast_grep did not print (control)", 3],
	] as const) {
		it(`does not treat ${label} as seen`, async () => {
			const { astText, filePath, original } = await astGrepThenEdit(`ast-partial-${line}.ts`, astLines, [line]);
			expect(astText).toContain("foo(1)");
			expect(astText).not.toContain("TAIL-NOT-SHOWN");
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		});
	}

	it("treats a line an ast_grep match printed whole as seen", async () => {
		const { filePath } = await astGrepThenEdit("ast-whole.ts", astLines, [4]);
		expect(await fs.readFile(filePath, "utf8")).toBe(`${astLines.with(3, "EDITED 4").join("\n")}\n`);
	});

	// The seen lines belong to the snapshot the tag names, so whether a line was printed whole is
	// judged against that snapshot's text, not the file as it is a moment later.
	it("judges an ast_grep line whole against the tagged snapshot, not the file changed after it", async () => {
		const filePath = path.join(tmpDir, "ast-changed.ts");
		await fs.writeFile(filePath, "foo(1); // TAIL-IN-SNAPSHOT\nconst a = 2;\n");
		const session = createSession(tmpDir);
		const store = getEditStore(session);
		const recordSnapshotFile = store.recordSnapshotFile.bind(store);
		store.recordSnapshotFile = (snapshotPath: string) => {
			const tag = recordSnapshotFile(snapshotPath);
			// After the tag, the file's line 1 becomes exactly the text ast_grep printed.
			if (snapshotPath === filePath) require("node:fs").writeFileSync(filePath, "foo(1)\nconst a = 2;\n");
			return tag;
		};
		const astText = textOutput(
			await new AstGrepTool(session).execute("ast-changed", { pat: "foo($A)", path: filePath }),
		);
		expect(astText).toContain("foo(1)");
		const tag = store.headHash(filePath);
		expect(tag).not.toBeNull();
		expect(store.byHashText(filePath, tag!)).toContain("TAIL-IN-SNAPSHOT");
		expect(store.seenLines(filePath, tag!) ?? []).not.toContain(1);
	});

	/** Runs ast_grep through the meta-notice wrapper in a session whose spill applies. */
	async function astGrepInSession(
		session: ToolSession,
		params: { pat: string; path: string },
	): Promise<{ result: AgentToolResult<unknown>; artifactText: (id: string) => Promise<string | null> }> {
		const manager = SessionManager.create(tmpDir, tmpDir);
		try {
			const context = { sessionManager: manager, settings: session.settings } as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(new AstGrepTool(session)).execute(
				"ast-session",
				params,
				undefined,
				undefined,
				context,
			);
			const artifacts = new Map<string, string | null>();
			for (const match of textOutput(result).matchAll(/artifact:\/\/(\w+)/g)) {
				const id = match[1]!;
				const artifactPath = await manager.getArtifactPath(id);
				artifacts.set(id, artifactPath ? await fs.readFile(artifactPath, "utf8") : manager.getArtifactContent(id));
			}
			return { result, artifactText: async id => artifacts.get(id) ?? null };
		} finally {
			await manager.close();
		}
	}

	async function editLine(session: ToolSession, filePath: string, line: number): Promise<void> {
		const tag = getEditStore(session).headHash(filePath);
		await new EditTool(session, "hashline").execute(`edit-${path.basename(filePath)}-${line}`, {
			input: `[${filePath}#${tag}]\nPUT ${line}.=${line}:\n+EDITED ${line}\n`,
		});
	}

	it("caps a long ast_grep result in a session, links its full text as an artifact, and does not treat unshown rows as seen", async () => {
		const filePath = path.join(tmpDir, "ast-artifact.ts");
		// 50 matches of 1.5 KB, each printed twice (the match and its capture): past the default 50 KB threshold.
		const lines = Array.from(
			{ length: 50 },
			(_, index) => `foo("${String(index).padStart(2, "0")}${"x".repeat(1_500)}")`,
		);
		const original = `${lines.join("\n")}\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir);
		const { result, artifactText } = await astGrepInSession(session, { pat: "foo($A)", path: filePath });

		const text = textOutput(result);
		const artifact = /Read artifact:\/\/(\w+) for full output/.exec(text);
		expect(artifact).not.toBeNull();
		expect(text).not.toContain("to continue");
		expect(text).not.toContain('foo("45');
		const full = await artifactText(artifact![1]!);
		for (const line of lines) expect(full).toContain(line);
		await editLine(session, filePath, 46);
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
		// A row the capped view shows is still seen.
		await editLine(session, filePath, 2);
		expect(await fs.readFile(filePath, "utf8")).toBe(`${lines.with(1, "EDITED 2").join("\n")}\n`);
	});

	// With every printed line partial, the only seen entry is the one no edit can anchor: an empty
	// seen set would mean no restriction at all. Each edit is one the edit tool would otherwise
	// apply (a function's boundary rows are refused on their own, so lines 1 and 3 are statements).
	for (const [name, original, line] of [
		["indented-call", "function f() {\n\tfoo(1);\n}\n", 2],
		["statements-1", "const a = 1;\n\tfoo(1);\nconst b = 2;\n", 1],
		["statements-3", "const a = 1;\n\tfoo(1);\nconst b = 2;\n", 3],
	] as const) {
		it(`does not treat line ${line} as seen when every line ast_grep printed is partial (${name})`, async () => {
			const filePath = path.join(tmpDir, `ast-all-partial-${name}.ts`);
			await fs.writeFile(filePath, original);
			const session = createSession(tmpDir);
			const astText = textOutput(
				await new AstGrepTool(session).execute("ast-all-partial", { pat: "foo($A)", path: filePath }),
			);
			expect(astText).toContain("foo(1)");
			await editLine(session, filePath, line);
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		});
	}

	// The limit notice after the matches counts against the threshold too: without room for it, a
	// result just under the threshold would pass it with the notice, and the spill would cut rows
	// already recorded as seen.
	it("keeps room for its closing notes under the threshold, so the spill never cuts rows ast_grep recorded", async () => {
		const filePath = path.join(tmpDir, "ast-notes.ts");
		const lines = Array.from({ length: 60 }, (_, index) => `foo(${index})`);
		const original = `${lines.join("\n")}\n`;
		await fs.writeFile(filePath, original);
		const note = "\n\nResult limit reached; narrow path or use skip to page through results.";
		const uncapped = textOutput(
			await new AstGrepTool(createSession(tmpDir)).execute("ast-notes", { pat: "foo($A)", path: filePath }),
		);
		expect(uncapped.endsWith(note)).toBe(true);
		// A threshold between the matches alone and the matches with the note.
		const bodyBytes = Buffer.byteLength(uncapped) - Buffer.byteLength(note);
		const session = createSession(tmpDir, {
			"tools.artifactSpillThreshold": (bodyBytes + 30) / 1024,
			"tools.artifactHeadBytes": 0,
			"tools.artifactTailBytes": 0.5,
		});
		const { result } = await astGrepInSession(session, { pat: "foo($A)", path: filePath });
		const text = textOutput(result);
		const hidden = [1, 25, 50].filter(line => !text.includes(`foo(${line - 1})\n`));
		expect(hidden.length).toBeGreaterThan(0);
		for (const line of hidden) {
			await editLine(session, filePath, line);
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		}
	});

	it("does not treat a row the spill threshold would cut as seen: grep caps its result there", async () => {
		const filePath = path.join(tmpDir, "grep-spill.txt");
		const lines = Array.from({ length: 100 }, (_, index) => `needle ${index} ${"x".repeat(400)}`);
		const original = `${lines.join("\n")}\n`;
		await fs.writeFile(filePath, original);
		const settings = {
			"tools.artifactSpillThreshold": 10,
			"tools.artifactHeadBytes": 2,
			"tools.artifactTailBytes": 2,
		};
		const session = createSession(tmpDir, { ...settings, "grep.contextBefore": 0, "grep.contextAfter": 0 });
		const manager = SessionManager.create(tmpDir, tmpDir);
		try {
			const context = { sessionManager: manager, settings: session.settings } as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(new GrepTool(session)).execute(
				"grep-spill",
				{ pattern: "needle", path: filePath },
				undefined,
				undefined,
				context,
			);
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
			expect(textOutput(result)).not.toContain("needle 50 ");
			const tag = getEditStore(session).headHash(filePath);
			await new EditTool(session, "hashline").execute("edit-grep-spill", {
				input: `[${filePath}#${tag}]\nPUT 51.=51:\n+EDITED 51\n`,
			});
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		} finally {
			await manager.close();
		}
	});

	it("does not treat a context line grep cut at a low grep.maxColumns as seen", async () => {
		const line = `note: ${"abcdefghij".repeat(30)} END-OF-LINE-TAIL`;
		const original = `${line}\nneedle\n`;
		const { grepText, filePath, replies } = await grepThenEdit(
			"grep-cut-context.txt",
			[line, "needle"],
			"^needle$",
			{ "grep.maxColumns": 100, "grep.contextBefore": 1, "grep.contextAfter": 0 },
			[1],
		);
		expect(grepText).not.toContain("END-OF-LINE-TAIL");
		expect(replies[0]).not.toContain("EDITED 1");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	// A new session holds no read of the file, so only the display caps say which
	// lines can have been shown cut.
	async function editAfterRestart(
		name: string,
		line: string,
		caps: { grep: number; read: number },
	): Promise<{ original: string; replyText: string; filePath: string }> {
		const filePath = path.join(tmpDir, name);
		const original = `${line}\n`;
		await fs.writeFile(filePath, original);
		const open = (): ToolSession => {
			const session = createSession(tmpDir, { "grep.maxColumns": caps.grep });
			cfgToolsOutputMaxColumns.set(session.settings, caps.read);
			return session;
		};
		const before = open();
		await new GrepTool(before).execute("grep-before-restart", { pattern: "note:", path: filePath });
		const tag = getEditStore(before).headHash(filePath);
		expect(tag).not.toBeNull();
		const result = await new EditTool(open(), "hashline").execute("edit-after-restart", {
			input: `[${filePath}#${tag}]\nPUT 1.=1:\n+NOTE: edited\n`,
		});
		return { original, replyText: textOutput(result), filePath };
	}

	it("after a restart, rejects an anchor on a line wider than a grep.maxColumns below 512", async () => {
		const line = `note: ${"abcdefghij".repeat(30)} END-OF-LINE-TAIL`;
		expect(Buffer.byteLength(line)).toBeGreaterThan(100);
		expect(Buffer.byteLength(line)).toBeLessThan(512);
		const { original, replyText, filePath } = await editAfterRestart("grep-narrow.txt", line, {
			grep: 100,
			read: 768,
		});
		expect(replyText).toContain("grep-narrow.txt:1:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	it("after a restart, keeps 512 as the ceiling when no cap in force is lower", async () => {
		const line = `note: ${"abcdefghij".repeat(60)} END-OF-LINE-TAIL`;
		expect(Buffer.byteLength(line)).toBeGreaterThan(512);
		const { original, replyText, filePath } = await editAfterRestart("grep-ceiling.txt", line, {
			grep: 0,
			read: 100_000,
		});
		expect(replyText).toContain("grep-ceiling.txt:1:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	it("after a restart, follows a read cap below 512 when grep sets none", async () => {
		const line = `note: ${"abcdefghij".repeat(30)} END-OF-LINE-TAIL`;
		expect(Buffer.byteLength(line)).toBeGreaterThan(100);
		expect(Buffer.byteLength(line)).toBeLessThan(512);
		const { original, replyText, filePath } = await editAfterRestart("grep-read-cap.txt", line, {
			grep: 0,
			read: 100,
		});
		expect(replyText).toContain("grep-read-cap.txt:1:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	it("after a restart with no column cap at all, still rejects an anchor on a line wider than 512", async () => {
		const line = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;
		const { original, replyText, filePath } = await editAfterRestart("grep-nocap.txt", line, { grep: 0, read: 0 });
		expect(replyText).toContain("grep-nocap.txt:1:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	it("keeps a genuine blank line editable without exposing the EOF sentinel", async () => {
		const filePath = path.join(tmpDir, "eof-blank.txt");
		await fs.writeFile(filePath, "first\n\nlast\n");

		const session = createSession(tmpDir);
		const readText = textOutput(await new ReadTool(session).execute("call-eof-blank", { path: filePath }));
		expect(readText).toContain("1:first\n2:\n3:last");
		expect(readText).not.toContain("\n4:");

		const { header } = extractHeader(readText);
		await applyEditWithTag({
			session,
			header,
			patchBody: "CUT 2\n",
		});

		expect(await fs.readFile(filePath, "utf8")).toBe("first\nlast\n");
	});

	// grep, ast_grep and read number lines at LF alone, so the edit snapshot keeps a lone CR (one no LF
	// follows) inside its line: the line a tool shows as N is the line an edit of N replaces, and the
	// lone CR survives the edit.
	describe("a file holding a lone CR", () => {
		const probe = "one\ntwo\nthree\rthree-b\nfour\nfive SECRET-UNSEEN\nneedle six\n";
		const crlf = "one\r\ntwo\r\nthree\r\nfour\r\nfive SECRET-UNSEEN\r\nneedle six\r\n";

		async function grepThenPut(
			name: string,
			content: string,
			line: number,
		): Promise<{ shown: string; after: string }> {
			const filePath = path.join(tmpDir, name);
			await fs.writeFile(filePath, content);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const shown = textOutput(
				await new GrepTool(session).execute(`grep-${name}`, { pattern: "needle", path: filePath }),
			);
			await applyEditWithTag({
				session,
				header: extractHeader(shown).header,
				patchBody: `PUT ${line}.=${line}:\n+EDITED\n`,
			});
			return { shown, after: await fs.readFile(filePath, "utf8") };
		}

		it("grep: the line shown as 6 is the line an edit of 6 replaces, and the lone CR stays", async () => {
			const { shown, after } = await grepThenPut("lone-cr-grep.txt", probe, 6);
			expect(shown).toContain("6:needle six");
			expect(after).toBe(probe.replace("needle six", "EDITED"));
		});

		it("grep: a lone CR at the end of the file stays through an edit", async () => {
			const content = "one\nneedle two\nlast\r";
			const { shown, after } = await grepThenPut("lone-cr-eof.txt", content, 2);
			expect(shown).toContain("2:needle two");
			expect(after).toBe("one\nEDITED\nlast\r");
		});

		it("grep: in a CRLF file, the line shown as 6 is the line an edit of 6 replaces (control)", async () => {
			const { shown, after } = await grepThenPut("lone-cr-control.txt", crlf, 6);
			expect(shown).toContain("6:needle six");
			expect(after).toBe(crlf.replace("needle six", "EDITED"));
		});

		it("ast_grep: the line shown as 2 is the line an edit of 2 replaces, and the lone CR stays", async () => {
			const filePath = path.join(tmpDir, "lone-cr-ast.ts");
			const content = "const a = 1;\rconst b = 2;\nfoo(1)\nconst c = 3;\n";
			await fs.writeFile(filePath, content);
			const session = createSession(tmpDir);
			const shown = textOutput(
				await new AstGrepTool(session).execute("ast-lone-cr", { pat: "foo($A)", path: filePath }),
			);
			expect(shown).toContain("2:foo(1)");
			await applyEditWithTag({ session, header: extractHeader(shown).header, patchBody: "PUT 2.=2:\n+EDITED\n" });
			expect(await fs.readFile(filePath, "utf8")).toBe(content.replace("foo(1)", "EDITED"));
		});

		// TypeScript and the native store both normalize a snapshot's text, so they must agree, and a
		// second pass must change neither the text nor its hash.
		for (const [text, normalized] of [
			["a\r\r\nb", "a\nb"],
			["a\rb", "a\rb"],
			["a\r\nb\rc\r\r\n\r", "a\nb\rc\n\r"],
		] as const) {
			it(`normalizes ${JSON.stringify(text)} to ${JSON.stringify(normalized)}, once, twice and natively`, () => {
				const once = normalizeToLF(text);
				expect(once).toBe(normalized);
				expect(normalizeToLF(once)).toBe(once);
				expect(piNatives.hashlineFileHash(once)).toBe(piNatives.hashlineFileHash(text));
				expect(piNatives.hashlineFileHash(normalizeToLF(once))).toBe(piNatives.hashlineFileHash(once));
			});
		}

		// write.ts measures a read projection without normalizing it; its copy-free helpers must give
		// what normalizeToLF would, over random text dense in CR runs, lone CRs and blank lines.
		it("write's lfNormalizedLength and lastContentLine agree with normalizeToLF", () => {
			const alphabet = ["a", "b", " ", "\t", "\r", "\r", "\n"];
			// mulberry32: a seeded generator, so a failure names a string that reproduces.
			let seed = 0x5eed;
			const random = () => {
				seed = (seed + 0x6d2b79f5) | 0;
				let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
			};
			// The last non-blank line of normalized text, as write.ts's notice scan reads it.
			const lastLine = (text: string): string | undefined => {
				let end = text.length;
				while (end > 0) {
					const start = text.lastIndexOf("\n", end - 1) + 1;
					const line = text.slice(start, end);
					if (line.trim().length > 0) return line;
					end = start - 1;
				}
				return undefined;
			};
			for (let run = 0; run < 5_000; run++) {
				const length = Math.floor(random() * 24);
				let text = "";
				for (let index = 0; index < length; index++) text += alphabet[Math.floor(random() * alphabet.length)];
				const normalized = normalizeToLF(text);
				expect({ text, length: lfNormalizedLength(text) }).toEqual({ text, length: normalized.length });
				expect({ text, line: lastContentLine(text) }).toEqual({ text, line: lastLine(normalized) });
			}
		});

		it("read: the line shown as 6 is the line an edit of 6 replaces, and the lone CR stays", async () => {
			const filePath = path.join(tmpDir, "lone-cr-read.txt");
			await fs.writeFile(filePath, probe);
			const session = createSession(tmpDir);
			const shown = textOutput(await new ReadTool(session).execute("read-lone-cr", { path: `${filePath}:6` }));
			expect(shown).toContain("6:needle six");
			// read shows the line before as context, under its own number.
			expect(shown).toContain("5:five SECRET-UNSEEN");
			await applyEditWithTag({ session, header: extractHeader(shown).header, patchBody: "PUT 6.=6:\n+EDITED\n" });
			expect(await fs.readFile(filePath, "utf8")).toBe(probe.replace("needle six", "EDITED"));
		});
	});

	// grep's rows come from its search, its tag from a later read of the file. A file that changes in
	// between must not have the earlier rows recorded as seen against the newer snapshot.
	describe("a file that changes between the search and the tag", () => {
		afterEach(() => {
			vi.restoreAllMocks();
			setSystemTime();
		});

		/** Greps `^needle`, running `change` after each native search returns. */
		async function grepWhileChanging(
			filePath: string,
			change?: () => Promise<void>,
		): Promise<{ session: ToolSession; grepText: string }> {
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			if (change) {
				const realGrep = piNatives.grep;
				vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
					const result = await realGrep(options, ...rest);
					await change();
					return result;
				});
			}
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-race", { pattern: "^needle", path: filePath }),
			);
			return { session, grepText };
		}

		async function editLine2(session: ToolSession, filePath: string): Promise<void> {
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			await new EditTool(session, "hashline").execute("edit-race", {
				input: `[${filePath}#${tag}]\nPUT 2.=2:\n+EDITED\n`,
			});
		}

		it("does not treat a row as seen when its line changed after the search", async () => {
			const filePath = path.join(tmpDir, "race-changed.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { session, grepText } = await grepWhileChanging(filePath, () =>
				fs.writeFile(filePath, "keep\nneedle new\nkeep\n"),
			);
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("treats the row as seen when the file did not change (control)", async () => {
			const filePath = path.join(tmpDir, "race-unchanged.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { session } = await grepWhileChanging(filePath);
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// A file last written before the search start minus the racy window is trusted on its change
		// time alone; one written during the search is checked against its snapshot. The clock is set
		// `byMs` past that window from the latest change time among `paths` instead of waiting it out.
		async function ageAll(paths: readonly string[], byMs: number): Promise<void> {
			const ctimes = await Promise.all(paths.map(async target => (await fs.lstat(target)).ctimeMs));
			setSystemTime(new Date(Math.ceil(Math.max(...ctimes)) + RACY_STAMP_WINDOW_MS + byMs));
		}

		it("checks a file written before the search that changes during it", async () => {
			const filePath = path.join(tmpDir, "race-old-changed.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			// The write during the search is stamped with the moved clock's "now", after the search start.
			const { session } = await grepWhileChanging(filePath, async () => {
				await fs.writeFile(filePath, "keep\nneedle new\nkeep\n");
				await fs.utimes(filePath, new Date(), new Date());
			});
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("trusts a file written before the search without copying its snapshot", async () => {
			const filePath = path.join(tmpDir, "race-old-unchanged.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-old", { pattern: "^needle", path: filePath });
			expect(byHashText).not.toHaveBeenCalled();
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// A second grep of the unchanged file reuses the first tag without reading the file again (the
		// stamp cache); the version that tag's read left still matches the new search's read.
		it("trusts an unchanged file on a repeated grep without copying its snapshot", async () => {
			const filePath = path.join(tmpDir, "race-old-repeated.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			await new GrepTool(session).execute("grep-race-first", { pattern: "^needle", path: filePath });
			const record = vi.spyOn(store, "recordSnapshotFileWithStamp");
			const byHashText = vi.spyOn(store, "byHashText");
			await new GrepTool(session).execute("grep-race-again", { pattern: "^needle", path: filePath });
			expect(record).not.toHaveBeenCalled();
			expect(byHashText).not.toHaveBeenCalled();
		});

		// The same holds for a file found by a directory search, which opens it relative to the
		// listed directory rather than by path.
		it("trusts an unchanged file found by a directory search without copying its snapshot", async () => {
			const dir = path.join(tmpDir, "race-dir-trusted");
			await fs.mkdir(dir);
			const filePath = path.join(dir, "f.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, dir, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-dir-trusted", { pattern: "^needle", path: dir });
			expect(byHashText).not.toHaveBeenCalled();
		});

		// The changes below happen in real time, after a clock set 1 ms past the window: each one's
		// change time is real "now", after the search start, while every file's mtime is old. The
		// pause lets the real clock pass the search start even on a file system with coarse stamps.
		const settle = () => Bun.sleep(50);

		it("checks a file rewritten during the search with its mtime set back", async () => {
			const filePath = path.join(tmpDir, "race-mtime-back.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.writeFile(filePath, "keep\nneedle new\nkeep\n");
				// `touch -d`: the mtime goes back, the ctime cannot.
				await fs.utimes(filePath, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file whose symlink is retargeted during the search", async () => {
			const oldPath = path.join(tmpDir, "race-link-old.txt");
			const newPath = path.join(tmpDir, "race-link-new.txt");
			const linkPath = path.join(tmpDir, "race-link.txt");
			await fs.writeFile(oldPath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(newPath, "keep\nneedle new\nkeep\n");
			await fs.symlink(oldPath, linkPath);
			await ageAll([oldPath, newPath, linkPath, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(linkPath, async () => {
				await settle();
				await fs.symlink(newPath, `${linkPath}.next`);
				await fs.rename(`${linkPath}.next`, linkPath);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, linkPath);
			expect(await fs.readFile(newPath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file whose directory is swapped during the search", async () => {
			const dir = path.join(tmpDir, "race-dir");
			const next = path.join(tmpDir, "race-dir-next");
			await fs.mkdir(dir);
			await fs.mkdir(next);
			await fs.writeFile(path.join(dir, "f.txt"), "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await ageAll([dir, next, path.join(dir, "f.txt"), path.join(next, "f.txt"), tmpDir], 1);
			const filePath = path.join(dir, "f.txt");
			const { session, grepText } = await grepWhileChanging(dir, async () => {
				await settle();
				await fs.rename(dir, `${dir}-old`);
				await fs.rename(next, dir);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file under a directory symlink whose target is swapped during the search", async () => {
			const real = path.join(tmpDir, "race-real");
			const next = path.join(tmpDir, "race-real-next");
			const link = path.join(tmpDir, "race-real-link");
			await fs.mkdir(real);
			await fs.mkdir(next);
			await fs.writeFile(path.join(real, "f.txt"), "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await fs.symlink(real, link);
			await ageAll([real, next, link, path.join(real, "f.txt"), path.join(next, "f.txt"), tmpDir], 1);
			const filePath = path.join(link, "f.txt");
			const { session, grepText } = await grepWhileChanging(link, async () => {
				await settle();
				await fs.rename(real, `${real}-old`);
				await fs.rename(next, real);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// The searched directory is itself a symlink, retargeted: only the link's own ctime moves, since
		// its parent is above the search root and both targets are old.
		it("checks a file under a searched directory symlink retargeted during the search", async () => {
			const real = path.join(tmpDir, "race-root-a");
			const next = path.join(tmpDir, "race-root-b");
			const link = path.join(tmpDir, "race-root-link");
			await fs.mkdir(real);
			await fs.mkdir(next);
			await fs.writeFile(path.join(real, "f.txt"), "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await fs.symlink(real, link);
			await ageAll([real, next, link, path.join(real, "f.txt"), path.join(next, "f.txt"), tmpDir], 1);
			const filePath = path.join(link, "f.txt");
			const { session, grepText } = await grepWhileChanging(link, async () => {
				await settle();
				await fs.symlink(next, `${link}.next`);
				await fs.rename(`${link}.next`, link);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// An explicit file path whose higher ancestor is renamed aside and a replacement put in its
		// place: every directory next to the file is old, only the file it names is another.
		it("checks a file named by an explicit path whose higher ancestor is replaced during the search", async () => {
			const current = path.join(tmpDir, "race-current");
			const next = path.join(tmpDir, "race-current-next");
			await fs.mkdir(path.join(current, "middle"), { recursive: true });
			await fs.mkdir(path.join(next, "middle"), { recursive: true });
			const filePath = path.join(current, "middle", "file.txt");
			const nextFile = path.join(next, "middle", "file.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(nextFile, "keep\nneedle new\nkeep\n");
			await ageAll([current, next, path.dirname(filePath), path.dirname(nextFile), filePath, nextFile, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.rename(current, `${current}-old`);
				await fs.rename(next, current);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// The same inode rewritten in place during the search, with the session's clock ahead of the
		// file system's (one whose clock lags): the write's ctime reads older than the search start,
		// so only the file's own version, taken by the search and by the tag, can tell.
		it("checks a file rewritten in place during the search when its stamps read older than the search", async () => {
			const filePath = path.join(tmpDir, "race-in-place.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { ino } = await fs.stat(filePath);
			await ageAll([filePath, tmpDir], 200);
			const { session, grepText } = await grepWhileChanging(filePath, () =>
				fs.writeFile(filePath, "keep\nneedle new\nkeep\n"),
			);
			expect((await fs.stat(filePath)).ino).toBe(ino);
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// A tag whose read reports no file version (a platform without file identity) is compared,
		// never trusted, even for a file older than the window.
		it("compares a file whose tag's read reports no version", async () => {
			const filePath = path.join(tmpDir, "race-no-version.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			const record = store.recordSnapshotFileWithStamp.bind(store);
			vi.spyOn(store, "recordSnapshotFileWithStamp").mockImplementation(absolutePath => {
				const recorded = record(absolutePath);
				return recorded && { tag: recorded.tag, stamp: undefined };
			});
			const byHashText = vi.spyOn(store, "byHashText");
			await new GrepTool(session).execute("grep-race-no-version", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});

		// No false refusal: a file left unchanged after a write 1 s before the search is inside the
		// window, so its rows are compared, match, and stay editable.
		it("keeps editable a file written 1 s before the search and left unchanged", async () => {
			const filePath = path.join(tmpDir, "race-recent-unchanged.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { ctimeMs } = await fs.stat(filePath);
			setSystemTime(new Date(Math.ceil(ctimeMs) + 1_000));
			const { session } = await grepWhileChanging(filePath);
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		it("checks a file an old file is renamed over during the search", async () => {
			const filePath = path.join(tmpDir, "race-renamed-over.txt");
			const oldFile = path.join(tmpDir, "race-renamed-over.next");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(oldFile, "keep\nneedle new\nkeep\n");
			await ageAll([filePath, oldFile, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.rename(oldFile, filePath);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file named by an explicit path whose own directory is swapped during the search", async () => {
			const dir = path.join(tmpDir, "race-own-dir");
			const next = path.join(tmpDir, "race-own-dir-next");
			await fs.mkdir(dir);
			await fs.mkdir(next);
			const filePath = path.join(dir, "f.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await ageAll([dir, next, filePath, path.join(next, "f.txt"), tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.rename(dir, `${dir}-old`);
				await fs.rename(next, dir);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file whose grandparent is swapped during a directory search above it", async () => {
			const top = path.join(tmpDir, "race-top");
			const grandparent = path.join(top, "gp");
			const next = path.join(top, "gp-next");
			await fs.mkdir(path.join(grandparent, "parent"), { recursive: true });
			await fs.mkdir(path.join(next, "parent"), { recursive: true });
			const filePath = path.join(grandparent, "parent", "f.txt");
			const nextFile = path.join(next, "parent", "f.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(nextFile, "keep\nneedle new\nkeep\n");
			await ageAll(
				[top, grandparent, next, path.dirname(filePath), path.dirname(nextFile), filePath, nextFile, tmpDir],
				1,
			);
			const { session, grepText } = await grepWhileChanging(top, async () => {
				await settle();
				await fs.rename(grandparent, `${grandparent}-old`);
				await fs.rename(next, grandparent);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file under a directory symlink when a directory above its target is swapped", async () => {
			const up = path.join(tmpDir, "race-up");
			const next = path.join(tmpDir, "race-up-next");
			const link = path.join(tmpDir, "race-up-link");
			await fs.mkdir(path.join(up, "real"), { recursive: true });
			await fs.mkdir(path.join(next, "real"), { recursive: true });
			const realFile = path.join(up, "real", "f.txt");
			const nextFile = path.join(next, "real", "f.txt");
			await fs.writeFile(realFile, "keep\nneedle old\nkeep\n");
			await fs.writeFile(nextFile, "keep\nneedle new\nkeep\n");
			await fs.symlink(path.join(up, "real"), link);
			await ageAll([up, next, link, path.dirname(realFile), path.dirname(nextFile), realFile, nextFile, tmpDir], 1);
			const filePath = path.join(link, "f.txt");
			const { session, grepText } = await grepWhileChanging(link, async () => {
				await settle();
				await fs.rename(up, `${up}-old`);
				await fs.rename(next, up);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// A long match row is fetched again at full width by a second native read. Whatever names
		// another file for that read alone, and the first file again for the tag, leaves the search's
		// version and the tag's equal while the row shown came from the other file: the widened row's
		// own read must count. `around` changes the path before the second read and, with `after`,
		// restores it after.
		const WIDE_A = `keep\nneedle ${"a".repeat(1_000)}\nkeep\n`;
		const WIDE_B = `keep\nneedle ${"b".repeat(1_000)}\nkeep\n`;
		async function grepAroundWidening(
			searchPath: string,
			around?: { before(): Promise<void>; after?(): Promise<void> },
			contextBefore = 0,
		) {
			const session = createSession(tmpDir, {
				"grep.contextBefore": contextBefore,
				"grep.contextAfter": 0,
				"grep.maxColumns": 4_096,
			});
			const realGrep = piNatives.grep;
			let calls = 0;
			vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
				if (++calls !== 2 || !around) return realGrep(options, ...rest);
				await around.before();
				try {
					return await realGrep(options, ...rest);
				} finally {
					await around.after?.();
				}
			});
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-widen", { pattern: "^needle", path: searchPath }),
			);
			expect(calls).toBe(2);
			return { session, grepText, byHashText };
		}

		/** A symlink to A, with B beside it, all older than the window. */
		async function linkedPair() {
			const fileA = path.join(tmpDir, "widen-a.txt");
			const fileB = path.join(tmpDir, "widen-b.txt");
			const link = path.join(tmpDir, "widen-link.txt");
			await fs.writeFile(fileA, WIDE_A);
			await fs.writeFile(fileB, WIDE_B);
			await fs.symlink(fileA, link);
			await ageAll([fileA, fileB, link, tmpDir], 200);
			const point = async (target: string) => {
				await fs.symlink(target, `${link}.next`);
				await fs.rename(`${link}.next`, link);
			};
			return { fileA, fileB, link, point };
		}

		it("compares a row the full-width read took from another file than the search did", async () => {
			const { fileA, fileB, link, point } = await linkedPair();
			const { session, grepText } = await grepAroundWidening(link, {
				before: () => point(fileB),
				after: () => point(fileA),
			});
			expect(grepText).toContain("b".repeat(1_000));
			await editLine2(session, link);
			expect(await fs.readFile(fileA, "utf8")).toBe(WIDE_A);
		});

		// The file's own directory is swapped for the second read alone: the file's own ctime never
		// moves, only which file the path names.
		it("compares a row the full-width read took through a directory swapped for that read alone", async () => {
			const root = path.join(tmpDir, "widen-root");
			const dir = path.join(root, "a");
			const next = path.join(tmpDir, "widen-next");
			await fs.mkdir(dir, { recursive: true });
			await fs.mkdir(next);
			const filePath = path.join(dir, "f.txt");
			await fs.writeFile(filePath, WIDE_A);
			await fs.writeFile(path.join(next, "f.txt"), WIDE_B);
			await ageAll([root, dir, next, filePath, path.join(next, "f.txt"), tmpDir], 200);
			const { ctimeMs } = await fs.stat(filePath);
			const { session, grepText } = await grepAroundWidening(root, {
				before: async () => {
					await fs.rename(dir, `${dir}-old`);
					await fs.rename(next, dir);
				},
				after: async () => {
					await fs.rename(dir, next);
					await fs.rename(`${dir}-old`, dir);
				},
			});
			expect((await fs.stat(filePath)).ctimeMs).toBe(ctimeMs);
			expect(grepText).toContain("b".repeat(1_000));
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe(WIDE_A);
		});

		// The directory is swapped before the second read and left swapped, so that read and the tag
		// both read G while the context line above the match came from F's first read. Taking the
		// second read's version for the row would trust that context line under G's version; clearing
		// it leaves line 1 unseen.
		it("does not trust a context line the first read showed when the full-width read saw another file", async () => {
			const dir = path.join(tmpDir, "widen-ctx");
			const next = path.join(tmpDir, "widen-ctx-next");
			await fs.mkdir(dir);
			await fs.mkdir(next);
			const filePath = path.join(dir, "f.txt");
			const gText = `ctx G\nneedle ${"g".repeat(1_000)}\nkeep\n`;
			await fs.writeFile(filePath, `ctx F\nneedle ${"f".repeat(1_000)}\nkeep\n`);
			await fs.writeFile(path.join(next, "f.txt"), gText);
			await ageAll([dir, next, filePath, path.join(next, "f.txt"), tmpDir], 200);
			const { session, grepText } = await grepAroundWidening(
				filePath,
				{
					before: async () => {
						await fs.rename(dir, `${dir}-old`);
						await fs.rename(next, dir);
					},
				},
				1,
			);
			expect(grepText).toContain("ctx F");
			expect(grepText).toContain("g".repeat(1_000));
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			await new EditTool(session, "hashline").execute("edit-widen-ctx", {
				input: `[${filePath}#${tag}]\nPUT 1.=1:\n+EDITED\n`,
			});
			expect(await fs.readFile(filePath, "utf8")).toBe(gText);
		});

		it("keeps trusting a row the full-width read took from the same file version", async () => {
			const { fileA, link, point } = await linkedPair();
			const { session, grepText, byHashText } = await grepAroundWidening(link, {
				before: () => point(fileA),
				after: () => point(fileA),
			});
			expect(grepText).toContain("a".repeat(1_000));
			expect(byHashText).not.toHaveBeenCalled();
			await editLine2(session, link);
			expect(await fs.readFile(fileA, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// Same inode, same size, mtime put back exactly, the session's clock 200 ms ahead: only the
		// ctime tells the search's read from the tag's.
		it("checks a file rewritten in place with its size and mtime restored, by its ctime", async () => {
			const filePath = path.join(tmpDir, "race-ctime-only.txt");
			const mtime = new Date("2025-01-01T00:00:00.000Z");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.utimes(filePath, mtime, mtime);
			await ageAll([filePath, tmpDir], 200);
			const before = await fs.stat(filePath);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await fs.writeFile(filePath, "keep\nneedle new\nkeep\n");
				await fs.utimes(filePath, mtime, mtime);
			});
			const after = await fs.stat(filePath);
			expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("compares a file whose matches carry no version", async () => {
			const filePath = path.join(tmpDir, "race-no-match-version.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const realGrep = piNatives.grep;
			vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
				const result = await realGrep(options, ...rest);
				for (const match of result.matches) delete match.stamp;
				return result;
			});
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-no-match-version", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});

		// The window is judged by the later of mtime and ctime: an old mtime with a ctime 1 s before the
		// search is inside it.
		it("compares a file whose mtime is old but whose ctime is inside the racy window", async () => {
			const filePath = path.join(tmpDir, "race-ctime-window.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.utimes(filePath, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
			const { ctimeMs } = await fs.stat(filePath);
			setSystemTime(new Date(Math.ceil(ctimeMs) + 1_000));
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-ctime-window", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});

		// A file system that reports no real inode or no ctime (FUSE, virtual file systems) gives a
		// file the same version however it changes: such a version never vouches for a row. Both
		// reads report the fake version while the file is rewritten at the same size in between.
		for (const [label, fake] of [
			["inode 0", "99:0:21:5:5"],
			["ctime 0", "99:7:21:0:0"],
		] as const) {
			it(`checks a same-size rewrite on a file system reporting ${label}`, async () => {
				const filePath = path.join(tmpDir, `race-fake-${fake.replaceAll(":", "-")}.txt`);
				await fs.writeFile(filePath, "keep\nneedle OLD\nkeep\n");
				await ageAll([filePath, tmpDir], 200);
				const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
				const store = getEditStore(session);
				const realGrep = piNatives.grep;
				vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
					const result = await realGrep(options, ...rest);
					for (const match of result.matches) match.stamp = fake;
					await fs.writeFile(filePath, "keep\nneedle NEW\nkeep\n");
					return result;
				});
				const record = store.recordSnapshotFileWithStamp.bind(store);
				vi.spyOn(store, "recordSnapshotFileWithStamp").mockImplementation(absolutePath => {
					const recorded = record(absolutePath);
					return recorded && { tag: recorded.tag, stamp: fake };
				});
				const grepText = textOutput(
					await new GrepTool(session).execute("grep-race-fake", { pattern: "^needle", path: filePath }),
				);
				expect(grepText).toContain("needle OLD");
				await editLine2(session, filePath);
				expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle NEW\nkeep\n");
			});
		}

		// The tag's read can land on another file than the stat before it (a directory swapped for
		// that read and swapped back): the stamp cache keeps a tag only for the version that stat
		// saw, so the next grep of the unchanged file reads it again and tags it as it is.
		it("keeps an unchanged file editable after its directory was swapped around the tag's read", async () => {
			const cur = path.join(tmpDir, "cache-cur");
			const other = path.join(tmpDir, "cache-other");
			await fs.mkdir(cur);
			await fs.mkdir(other);
			const filePath = path.join(cur, "target.txt");
			await fs.writeFile(filePath, "keep\nneedle A\nkeep\n");
			await fs.writeFile(path.join(other, "target.txt"), "keep\nneedle B\nkeep\n");
			await ageAll([cur, other, filePath, path.join(other, "target.txt"), tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			const record = store.recordSnapshotFileWithStamp.bind(store);
			let swapped = false;
			vi.spyOn(store, "recordSnapshotFileWithStamp").mockImplementation(absolutePath => {
				if (swapped) return record(absolutePath);
				swapped = true;
				renameSync(cur, `${cur}-a`);
				renameSync(other, cur);
				try {
					return record(absolutePath);
				} finally {
					renameSync(cur, other);
					renameSync(`${cur}-a`, cur);
				}
			});
			await new GrepTool(session).execute("grep-cache-first", { pattern: "^needle", path: filePath });
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-cache-again", { pattern: "^needle", path: filePath }),
			);
			expect(swapped).toBe(true);
			expect(grepText).toContain("needle A");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// The racy window exists: a file last changed less than RACY_STAMP_WINDOW_MS before the search
		// is compared, since a coarse stamp cannot order it against the search's own reads.
		it("compares a file changed just inside the racy window", async () => {
			const filePath = path.join(tmpDir, "race-window.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], -200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-window", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});
	});
});
