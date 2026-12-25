/**
 * Which lines `grep` and `ast_grep` record as seen for `edit`: only rows a result shows whole, after
 * the column cut, the 50 KB result cap, the spill threshold and the judging of context lines, and
 * at the line numbers the tools show, a file holding a lone CR included.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { RACY_STAMP_WINDOW_MS } from "@oh-my-pi/pi-coding-agent/tools/racy-stamp";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ARTIFACT_ID_PATTERN, removeWithRetries, spillUrlIds } from "@oh-my-pi/pi-utils";
import { applyEditWithTag, createSession, extractHeader, textOutput } from "./helpers/hashline-snapshot";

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

	// A file name holding a line feed puts two physical lines in its header row, and the 50 KB cap
	// keeps whole physical lines: the next file's rows are judged by the lines the cap kept.
	it.skipIf(process.platform === "win32")(
		"does not treat a line the 50 KB cap left out as seen after a file name holding a line feed",
		async () => {
			const first = `note: ${"abcdefghij".repeat(3000)} FIRST-LINE-END`;
			const second = `note: ${"abcdefghij".repeat(3000)} END-OF-LINE-TAIL`;
			await fs.writeFile(path.join(tmpDir, "a\nb.txt"), "note: short\n");
			const filePath = path.join(tmpDir, "z.txt");
			await fs.writeFile(filePath, `${first}\n${second}\n`);
			const session = createSession(tmpDir, {
				"grep.maxColumns": 0,
				"grep.contextBefore": 0,
				"grep.contextAfter": 0,
			});
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-lf-name", { pattern: "note:", path: tmpDir }),
			);
			expect(grepText).toContain("FIRST-LINE-END");
			expect(grepText).not.toContain("END-OF-LINE-TAIL");
			for (const line of [2, 1]) {
				const tag = getEditStore(session).headHash(filePath);
				expect(tag).not.toBeNull();
				await new EditTool(session, "hashline").execute(`edit-lf-name-${line}`, {
					input: `[${filePath}#${tag}]\nPUT ${line}.=${line}:\n+EDITED ${line}\n`,
				});
			}
			expect(await fs.readFile(filePath, "utf8")).toBe(`EDITED 1\n${second}\n`);
		},
	);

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
			// Each match stays under 512 bytes (413 at most), so no column cut marks it. Two context rows of 484
			// bytes before each match carry the 50 matches grep keeps in one file past the 50 KB cap, which
			// keeps blocks 0-35, so block 45 (line 183) is one grep fetched whole and the cap alone left out.
			const lines = Array.from({ length: 150 }, (_, index) => [
				`sep ${"s".repeat(480)}`,
				`sep ${"t".repeat(480)}`,
				`BEGIN-${index} ${"q".repeat(400)}`,
				"END",
			]).flat();
			const { grepText, filePath } = await grepThenEdit(
				`grep-blocks-${label.length}.txt`,
				lines,
				pattern === "^BEGIN" ? "^BEGIN-" : "BEGIN-\\d+ .*\\nEND",
				{ "grep.contextBefore": 2, "grep.contextAfter": 0 },
				[183],
			);
			expect(grepText).not.toContain("BEGIN-45 ");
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

	// The trim runs over the whole snapshot line, so it must be linear: a regex anchored at the end
	// restarts at each position of an inner white-space run and took 3.7 s for 80,000 spaces. Native
	// grep cuts the line, so line 1 stays unseen.
	it("judges a context line with a long inner white-space run in well under a second", async () => {
		const line = `x${" ".repeat(80_000)}y`;
		const started = performance.now();
		const { grepText, filePath } = await grepThenEdit(
			"grep-inner-run.txt",
			[line, "needle"],
			"^needle$",
			{ "grep.contextBefore": 1, "grep.contextAfter": 0 },
			[1],
		);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(grepText).toContain("2:needle");
		expect(await fs.readFile(filePath, "utf8")).toBe(`${line}\nneedle\n`);
	});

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

	// A continuation line of a match that spans lines is a row under its own line number, so text
	// such as `7: value` in it must not count as a displayed line 7; the line after it is the control.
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
			for (const spillId of spillUrlIds(textOutput(result))) {
				const id = String(spillId);
				const artifactPath = await manager.getArtifactPath(id);
				artifacts.set(id, artifactPath ? await fs.readFile(artifactPath, "utf8") : null);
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
		const artifact = new RegExp(`Read local://(${ARTIFACT_ID_PATTERN})\\.log for full output`).exec(text);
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
		const note = "\n\nResult limit reached; narrow path or use skip=50 for the next page.";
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
			expect(textOutput(result)).not.toContain("needle 40 ");
			const tag = getEditStore(session).headHash(filePath);
			await new EditTool(session, "hashline").execute("edit-grep-spill", {
				input: `[${filePath}#${tag}]\nPUT 41.=41:\n+EDITED 41\n`,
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
});
