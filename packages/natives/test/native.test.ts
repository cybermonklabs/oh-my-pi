import { beforeAll, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, watch } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AstMatchStrictness,
	astMatch,
	countTokens,
	Encoding,
	executeShell,
	FileType,
	fuzzyFind,
	type GlobMatch,
	GrepOutputMode,
	getSupportedLanguages,
	glob,
	grep,
	HighlightStream,
	highlightCode,
	htmlToMarkdown,
	listWorkspace,
	macOSCheckSpelling,
	macOSSpellCheckerAvailable,
	matchesKey,
	PowerAssertion,
	PtySession,
	parseKey,
	pdfToMarkdown,
	ReadSkip,
	readFileBeneath,
	Shell,
	summarizeCode,
	supportsLanguage,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../native/index.js";

const addonUrl = new URL("../native/index.js", import.meta.url).href;

describe("macOS spelling", () => {
	it("reports platform capability and uses UTF-16 ranges", async () => {
		const nonsense = "qzxvplmokn";
		if (process.platform !== "darwin") {
			expect(macOSSpellCheckerAvailable()).toBeFalse();
			expect(await macOSCheckSpelling(nonsense)).toEqual([]);
			return;
		}

		expect(macOSSpellCheckerAvailable()).toBeTrue();
		expect(await macOSCheckSpelling(nonsense)).toContainEqual({ start: 0, length: nonsense.length });
	});
	it("returns only word spans, never the whole-string orthography result", async () => {
		if (process.platform !== "darwin") return;
		// With automatic language identification, checkString: also yields an
		// orthography result spanning the entire string; leaking it as a typo
		// range doubled editor text under the undercurl renderer.
		const text = "hello qzxvplmokn world ";
		expect(await macOSCheckSpelling(text)).toEqual([{ start: 6, length: 10 }]);
	});
});

let testDir: string;

async function setupFixtures() {
	testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-test-"));

	await fs.writeFile(
		path.join(testDir, "file1.ts"),
		`export function hello() {
    // TODO: implement
    return "hello";
}
`,
	);

	await fs.writeFile(
		path.join(testDir, "file2.ts"),
		`export function world() {
    // FIXME: fix this
    return "world";
}
`,
	);

	await fs.writeFile(
		path.join(testDir, "readme.md"),
		`# Test README

This is a test file.
`,
	);

	await fs.writeFile(path.join(testDir, "history-search.ts"), "export const historySearch = true;\n");
}

describe("countTokens", () => {
	it("counts native UTF-16 content without its N-API terminator and sums arrays", () => {
		expect(countTokens("hello world", Encoding.O200kBase)).toBe(2);
		expect(countTokens(["hello world", "hello world"], Encoding.O200kBase)).toBe(4);
	});

	it("round-trips every Encoding through the local addon", () => {
		for (const encoding of Object.values(Encoding)) {
			const n = countTokens("hello", encoding);
			expect(typeof n).toBe("number");
			expect(n).toBeGreaterThan(0);
		}
	});
});

async function cleanupFixtures() {
	await fs.rm(testDir, { recursive: true, force: true });
}

function canCreateFifo() {
	return process.platform !== "win32" && Boolean(Bun.which("mkfifo"));
}

async function createFifo(fifoPath: string) {
	const process = Bun.spawn(["mkfifo", fifoPath], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const exitCode = await process.exited;
	if (exitCode === 0) {
		return;
	}

	throw new Error(await new Response(process.stderr).text());
}

function textPdf(text: string): Uint8Array {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	let document = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (const [index, object] of objects.entries()) {
		offsets.push(document.length);
		document += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	const xrefOffset = document.length;
	document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) {
		document += `${offset.toString().padStart(10, "0")} 00000 n \n`;
	}
	document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(document);
}

describe("pi-natives", () => {
	beforeAll(async () => {
		await setupFixtures();
		return async () => {
			await cleanupFixtures();
		};
	});

	describe("summarize", () => {
		it("summarizes TypeScript function bodies", () => {
			const result = summarizeCode({
				path: "fixture.ts",
				code: "export function greet(name: string): string {\n\tconst clean = name.trim();\n\tconst label = clean || 'world';\n\treturn label.toUpperCase();\n}\n",
			});

			expect(result.parsed).toBe(true);
			expect(result.elided).toBe(true);
			expect(result.segments.map(segment => segment.kind)).toEqual(["kept", "elided", "kept"]);
			expect(result.segments[0].text).toBe("export function greet(name: string): string {");
			expect(result.segments[1].startLine).toBe(2);
			expect(result.segments[1].endLine).toBe(4);
			expect(result.segments[2].text).toBe("}");
		});

		it("summarizes Rust and Python bodies while preserving boundary lines", () => {
			const rust = summarizeCode({
				path: "fixture.rs",
				code: 'impl Greeter {\n\tfn greet(&self) -> String {\n\t\tlet name = "world";\n\t\tlet label = name.to_uppercase();\n\t\tformat!("hello {label}")\n\t}\n}\n',
			});
			const python = summarizeCode({
				path: "fixture.py",
				code: "class Greeter:\n    def greet(self, name: str) -> str:\n        clean = name.strip()\n        label = clean or 'world'\n        return f'hello {label}'\n",
			});

			expect(rust.elided).toBe(true);
			expect(rust.segments.map(segment => segment.text ?? "...").join("\n")).toContain("impl Greeter {\n...\n}");
			expect(python.elided).toBe(true);
			expect(python.segments[0].text).toContain("def greet");
			expect(python.segments.at(-1)?.text).toContain("return");
		});

		it("summarizes multiline literals and block comments", () => {
			const result = summarizeCode({
				path: "fixture.ts",
				code: "/*\n * line 1\n * line 2\n * line 3\n * line 4\n */\nexport const config = {\n\ta: 1,\n\tb: 2,\n\tc: 3,\n};\n",
			});

			expect(result.elided).toBe(true);
			expect(result.segments.filter(segment => segment.kind === "elided")).toHaveLength(2);
			expect(result.segments.map(segment => segment.text ?? "...").join("\n")).toContain("...\n */");
			expect(result.segments.map(segment => segment.text ?? "...").join("\n")).toContain(
				"export const config = {\n...\n};",
			);
		});

		it("falls back for unsupported or empty input", () => {
			const unsupported = summarizeCode({ path: "fixture.txt", code: "plain text\nwith lines\n" });
			const empty = summarizeCode({ path: "fixture.ts", code: "" });

			expect(unsupported.parsed).toBe(false);
			expect(unsupported.segments).toHaveLength(1);
			expect(unsupported.segments[0].text).toBe("plain text\nwith lines\n");
			expect(empty.parsed).toBe(false);
			expect(empty.segments).toHaveLength(0);
		});

		it("respects minBodyLines", () => {
			const code = "function small() {\n\treturn 1;\n}\n";
			expect(summarizeCode({ path: "fixture.ts", code }).elided).toBe(false);
			expect(summarizeCode({ path: "fixture.ts", code, minBodyLines: 3 }).elided).toBe(true);
		});
	});

	describe("highlight aliases", () => {
		it("recognizes Emacs Lisp aliases", () => {
			expect(supportsLanguage("emacs-lisp")).toBe(true);
			expect(supportsLanguage("elisp")).toBe(true);
		});

		it("highlights Julia via the vendored syntax", () => {
			// Julia is not in syntect's defaults; its syntax is vendored and folded
			// into the set. Assert it is actually present, not merely aliased — an
			// alias alone would let supportsLanguage report true while highlightCode
			// returns the source unchanged.
			expect(getSupportedLanguages()).toContain("Julia");
			expect(supportsLanguage("julia")).toBe(true);
			expect(supportsLanguage("jl")).toBe(true);

			const colors = {
				comment: "<c>",
				keyword: "<k>",
				function: "<f>",
				variable: "<v>",
				string: "<s>",
				number: "<n>",
				type: "<t>",
				operator: "<o>",
				punctuation: "<p>",
			};
			const out = highlightCode("function f(x)\n  return x + 1  # add\nend\n", "julia", colors);
			// Real highlighting wraps tokens in the supplied color sentinels.
			expect(out).toContain("<k>function");
			expect(out).toContain("<n>1");
			expect(out).toContain("<c> add");
		});

		it("highlights Zig via the vendored syntax", () => {
			expect(getSupportedLanguages()).toContain("Zig");
			expect(supportsLanguage("zig")).toBe(true);
			expect(supportsLanguage("zon")).toBe(true);

			const out = highlightCode('const std = @import("std");\n// greet\n', "zig", {
				comment: "<c>",
				keyword: "<k>",
				function: "<f>",
				variable: "<v>",
				string: "<s>",
				number: "<n>",
				type: "<t>",
				operator: "<o>",
				punctuation: "<p>",
			});
			expect(out).toContain("<k>const");
			expect(out).toContain('<s>"std"');
			expect(out).toContain("<c>// greet");
		});
	});

	describe("HighlightStream", () => {
		const colors = {
			comment: "<c>",
			keyword: "<k>",
			function: "<f>",
			variable: "<v>",
			string: "<s>",
			number: "<n>",
			type: "<t>",
			operator: "<o>",
			punctuation: "<p>",
		};

		it("chunked pushes are byte-identical to one-shot highlighting across multi-line state", () => {
			// The streaming Markdown renderer commits chunk-highlighted rows to
			// native scrollback and later repaints the block via highlightCode;
			// any divergence shows as a visible seam. The docstring spans the
			// chunk boundary, so this fails if parser state is not carried.
			const code = 'def f():\n    """doc\n    string"""\n    return 1\n';
			const whole = highlightCode(code, "python", colors);

			const stream = new HighlightStream("python", colors);
			expect(stream.supported).toBe(true);
			const chunked =
				stream.push("def f():\n") + stream.push('    """doc\n    string"""\n') + stream.push("    return 1\n");
			expect(chunked).toBe(whole);
		});

		it("echoes input unchanged for an unresolved language", () => {
			const stream = new HighlightStream("no-such-lang", colors);
			expect(stream.supported).toBe(false);
			expect(stream.push("plain text\n")).toBe("plain text\n");
		});
	});

	describe("keys", () => {
		it("matches Ghostty's super+alt Backspace Kitty wire", () => {
			const ghosttyOptionBackspace = "\x1b[127;11u";

			expect(matchesKey(ghosttyOptionBackspace, "super+alt+backspace", true)).toBe(true);
			expect(matchesKey(ghosttyOptionBackspace, "alt+super+backspace", true)).toBe(true);
			expect(matchesKey(ghosttyOptionBackspace, "alt+backspace", true)).toBe(false);
			expect(parseKey(ghosttyOptionBackspace, true)).toBe("alt+super+backspace");
		});
	});

	describe("grep", () => {
		it("completes concurrent provider searches without starving pooled filesystem reads", async () => {
			const script = `
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { grep, glob } from ${JSON.stringify(addonUrl)};

const root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-provider-pool-"));
try {
	const fixture = path.join(root, "SKILL.md");
	const temp = path.join(root, "result.md.tmp");
	const artifact = path.join(root, "result.md");
	await fs.writeFile(fixture, "# Heading\\nbody\\n");
	const filesystem = {
		nativeLocalPaths: true,
		handler: async (_error, request) => {
			await fs.stat(fixture);
			return { local: request.path === "skill://stall" ? root : fixture };
		},
	};
	const results = await Promise.all(Array.from({ length: 8 }, () =>
		grep({ pattern: "^# ", path: "skill://stall/SKILL.md", filesystem, timeoutMs: 2_000 })
	));
	if (results.some(result => result.totalMatches !== 1)) throw new Error("provider grep missed heading");
	const listings = await Promise.all(Array.from({ length: 8 }, () =>
		glob({ pattern: "*.md", path: "skill://stall", filesystem, timeoutMs: 2_000 })
	));
	if (listings.some(result => result.totalMatches !== 1)) throw new Error("provider glob missed file");
	await Bun.write(temp, "published");
	const readback = await Bun.file(temp).slice(0, 1).arrayBuffer();
	if (readback.byteLength !== 1) throw new Error("artifact verification read failed");
	await fs.rename(temp, artifact);
	const controller = new AbortController();
	const entered = Promise.withResolvers();
	const stalledFilesystem = {
		nativeLocalPaths: true,
		handler: async () => {
			entered.resolve();
			await Promise.withResolvers().promise;
			return { local: fixture };
		},
	};
	const cancelled = grep({
		pattern: "^# ",
		path: "skill://pending/SKILL.md",
		filesystem: stalledFilesystem,
		signal: controller.signal,
	});
	await entered.promise;
	controller.abort();
	try {
		await cancelled;
		throw new Error("cancelled search fulfilled");
	} catch (error) {
		if (error.name !== "AbortError") throw error;
	}
	// Exercise the native deadline against a provider Promise that cannot settle.
	try {
		await grep({ pattern: "^# ", path: "skill://pending/SKILL.md", filesystem: stalledFilesystem, timeoutMs: 50 });
		throw new Error("timed-out search fulfilled");
	} catch (error) {
		if (!String(error).includes("Aborted: Timeout")) throw error;
	}
	if (await fs.readFile(artifact, "utf8") !== "published") throw new Error("artifact not published");
	console.log("ok");
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
`;
			const child = Bun.spawn([process.execPath, "--eval", script], {
				env: { ...process.env, UV_THREADPOOL_SIZE: "4" },
				stdout: "pipe",
				stderr: "pipe",
			});
			// A stuck native callback never reaches a JS timeout; kill the subprocess on regression.
			const timer = setTimeout(() => child.kill("SIGKILL"), 6_000);
			try {
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode }).toEqual({
					stdout: "ok",
					stderr: "",
					exitCode: 0,
				});
			} finally {
				clearTimeout(timer);
				if (child.exitCode === null) child.kill("SIGKILL");
			}
		}, 10_000);

		// Delivery of a finished walk past its deadline: settle_walk_delivers_a_finished_walk_past_its_deadline in crates/pi-natives/src/task.rs.

		it("discards a completed result when an AbortSignal fires before settlement", async () => {
			const controller = new AbortController();
			const pending = grep({
				pattern: "TODO",
				path: testDir,
				timeoutMs: 5_000,
				signal: controller.signal,
			});
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
			controller.abort();

			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		});

		it("should find patterns in files", async () => {
			const result = await grep({
				pattern: "TODO",
				path: testDir,
			});

			expect(result.totalMatches).toBe(1);
			expect(result.matches.length).toBe(1);
			expect(result.matches[0].line).toContain("TODO");
		});

		it("should handle literal function-call text with parentheses", async () => {
			const result = await grep({
				pattern: "hello(",
				path: testDir,
			});

			expect(result.totalMatches).toBe(1);
			expect(result.matches).toHaveLength(1);
			expect(result.matches[0].line).toContain("hello()");
		});

		it("should respect glob patterns", async () => {
			const result = await grep({
				pattern: "test",
				path: testDir,
				glob: "*.md",
				ignoreCase: true,
			});

			expect(result.totalMatches).toBe(2); // "Test" in title + "test" in body
		});

		it("counts files instead of line matches in filesWithMatches mode", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-files-"));
			try {
				await fs.writeFile(path.join(scopedDir, "one.ts"), "return 1;\nreturn 2;\n");
				await fs.writeFile(path.join(scopedDir, "two.ts"), "return 3;\n");

				const result = await grep({
					pattern: "return",
					path: scopedDir,
					mode: GrepOutputMode.FilesWithMatches,
				});

				expect(result.totalMatches).toBe(2);
				expect(result.filesWithMatches).toBe(2);
				expect(result.matches.map(match => path.basename(match.path)).sort()).toEqual(["one.ts", "two.ts"]);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("caps matches at maxCountPerFile when the path is a single file", async () => {
			// Regression: the cap reached only the directory walks, so naming one
			// explicit file dropped it and a hot file returned the whole global
			// budget.
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-cap-"));
			try {
				const hot = path.join(scopedDir, "hot.txt");
				await fs.writeFile(hot, Array.from({ length: 50 }, (_, i) => `needle ${i}`).join("\n"));

				const result = await grep({
					pattern: "needle",
					path: hot,
					mode: GrepOutputMode.Content,
					maxCount: 40,
					maxCountPerFile: 5,
				});

				expect(result.matches).toHaveLength(5);
				expect(result.limitReached).toBe(true);
				expect(result.filesWithMatches).toBe(1);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("streams matches through onMatches in bounded batches instead of returning them", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-stream-"));
			try {
				const dense = "alpha beta\n".repeat(5_000);
				for (let i = 0; i < 8; i++) await Bun.write(path.join(scopedDir, `dense-${i}.txt`), dense);
				await Bun.write(path.join(scopedDir, "quiet.txt"), "nothing here\n");

				const batchSizes: number[] = [];
				const perFile = new Map<string, number>();
				const result = await grep({
					pattern: "beta",
					path: scopedDir,
					onMatches: matches => {
						batchSizes.push(matches.length);
						for (const match of matches) perFile.set(match.path, (perFile.get(match.path) ?? 0) + 1);
					},
				});

				// Every batch has run by the time the promise settles.
				expect(result).toMatchObject({ totalMatches: 40_000, filesWithMatches: 8, filesSearched: 9 });
				expect(result.matches).toEqual([]);
				expect(Math.max(...batchSizes)).toBeLessThanOrEqual(1_024);
				expect(Object.fromEntries(perFile)).toEqual(
					Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`dense-${i}.txt`, 5_000])),
				);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("rejects the search with the error an onMatches callback throws", async () => {
			const failure = new Error("consumer failed");
			await expect(
				grep({
					pattern: "TODO",
					path: testDir,
					onMatches: () => {
						throw failure;
					},
				}),
			).rejects.toBe(failure);
		});

		it("should treat unknown grep type filter as a strict extension filter", async () => {
			const result = await grep({
				pattern: "return",
				path: testDir,
				type: "definitelynotatype",
			});

			expect(result.totalMatches).toBe(0);
			expect(result.filesWithMatches).toBe(0);
		});

		it("should respect .gitignore by default and allow opting out", async () => {
			const scopedDir = path.join(testDir, "grep-gitignore-case");
			await fs.mkdir(scopedDir, { recursive: true });
			await fs.mkdir(path.join(scopedDir, ".git"), { recursive: true });
			await fs.writeFile(path.join(scopedDir, ".gitignore"), "ignored.ts\n");
			await fs.writeFile(path.join(scopedDir, "ignored.ts"), 'export const ignoredToken = "IGNORE_ME_TOKEN";\n');

			const defaultResult = await grep({
				pattern: "IGNORE_ME_TOKEN",
				path: scopedDir,
			});

			expect(defaultResult.totalMatches).toBe(0);
			expect(defaultResult.filesWithMatches).toBe(0);

			const includeIgnoredResult = await grep({
				pattern: "IGNORE_ME_TOKEN",
				path: scopedDir,
				gitignore: false,
			});

			expect(includeIgnoredResult.totalMatches).toBe(1);
			expect(includeIgnoredResult.matches.some(match => match.path.endsWith("ignored.ts"))).toBe(true);
		});

		it("should keep hidden filtering when gitignore is disabled", async () => {
			const scopedDir = path.join(testDir, "grep-hidden-gitignore-case");
			await fs.mkdir(scopedDir, { recursive: true });
			await fs.mkdir(path.join(scopedDir, ".git"), { recursive: true });
			await fs.writeFile(path.join(scopedDir, ".gitignore"), ".hidden-ignored.ts\n");
			await fs.writeFile(
				path.join(scopedDir, ".hidden-ignored.ts"),
				'export const hiddenIgnoredToken = "HIDDEN_IGNORE_TOKEN";\n',
			);

			const hiddenExcluded = await grep({
				pattern: "HIDDEN_IGNORE_TOKEN",
				path: scopedDir,
				gitignore: false,
				hidden: false,
			});

			expect(hiddenExcluded.totalMatches).toBe(0);

			const hiddenIncluded = await grep({
				pattern: "HIDDEN_IGNORE_TOKEN",
				path: scopedDir,
				gitignore: false,
				hidden: true,
			});

			expect(hiddenIncluded.totalMatches).toBe(1);
			expect(hiddenIncluded.matches.some(match => match.path.endsWith(".hidden-ignored.ts"))).toBe(true);
		});

		it("should skip FIFOs when searching a directory", async () => {
			if (!canCreateFifo()) {
				return;
			}

			const scopedDir = path.join(testDir, "grep-fifo-directory-case");
			const filePath = path.join(scopedDir, "match.txt");
			const fifoPath = path.join(scopedDir, "ignored.fifo");
			await fs.mkdir(scopedDir, { recursive: true });

			try {
				await fs.writeFile(filePath, "FIFO_TOKEN in regular file\n");
				await createFifo(fifoPath);

				const outcome = await Promise.race([
					grep({
						pattern: "FIFO_TOKEN",
						path: scopedDir,
						gitignore: false,
					}).then(result => ({ kind: "done" as const, result })),
					Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.totalMatches).toBe(1);
				expect(outcome.result.matches).toHaveLength(1);
				expect(outcome.result.matches[0].path.endsWith("match.txt")).toBe(true);
				expect(outcome.result.matches.some(match => match.path.endsWith("ignored.fifo"))).toBe(false);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("should return no matches for a FIFO path", async () => {
			if (!canCreateFifo()) {
				return;
			}

			const scopedDir = path.join(testDir, "grep-fifo-direct-path-case");
			const fifoPath = path.join(scopedDir, "direct.fifo");
			await fs.mkdir(scopedDir, { recursive: true });

			try {
				await createFifo(fifoPath);

				const outcome = await Promise.race([
					grep({
						pattern: "FIFO_TOKEN",
						path: fifoPath,
						gitignore: false,
					}).then(result => ({ kind: "done" as const, result })),
					Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.totalMatches).toBe(0);
				expect(outcome.result.filesWithMatches).toBe(0);
				expect(outcome.result.matches).toHaveLength(0);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});
	});
	describe("fuzzyFind", () => {
		it("should match abbreviated fuzzy queries across separators", async () => {
			const result = await fuzzyFind({
				query: "histsr",
				path: testDir,
				hidden: true,
				gitignore: true,
				maxResults: 20,
			});

			expect(result.matches.some(match => match.path === "history-search.ts")).toBe(true);
		});
	});

	describe("find", () => {
		it("should find files matching pattern", async () => {
			const result = await glob({
				pattern: "*.ts",
				path: testDir,
			});

			expect(result.totalMatches).toBe(3);
			expect(result.matches.every((m: GlobMatch) => m.path.endsWith(".ts"))).toBe(true);
		});

		it("should filter by file type", async () => {
			const result = await glob({
				pattern: "*",
				path: testDir,
				fileType: FileType.File,
			});

			expect(result.totalMatches).toBe(4);
		});

		it("should avoid scan work when maxResults is zero", async () => {
			const result = await glob({
				pattern: "**/*",
				path: testDir,
				maxResults: 0,
			});

			expect(result.totalMatches).toBe(0);
			expect(result.matches).toHaveLength(0);
		});

		it("should stream sorted callbacks for entries admitted to the bounded top-n heap", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-glob-limit-"));
			try {
				const fileCount = 40;
				const maxResults = 5;
				const baseMs = Date.now() - fileCount * 2_000;
				for (let i = 0; i < fileCount; i++) {
					const filePath = path.join(scopedDir, `file-${String(i).padStart(2, "0")}.txt`);
					await fs.writeFile(filePath, `${i}\n`);
					const mtime = new Date(baseMs + i * 1_000);
					await fs.utimes(filePath, mtime, mtime);
				}

				const streamed: GlobMatch[] = [];
				const result = await glob(
					{
						pattern: "**/*",
						path: scopedDir,
						hidden: true,
						gitignore: false,
						sortByMtime: true,
						maxResults,
					},
					(error, match) => {
						if (error) throw error;
						if (match?.path) streamed.push(match);
					},
				);

				await Bun.sleep(10);
				expect(result.matches).toHaveLength(maxResults);
				expect(streamed.length).toBeGreaterThan(0);
				expect(streamed.length).toBeLessThanOrEqual(fileCount);

				const latestByPath = new Map<string, number>();
				for (const match of streamed) {
					const previous = latestByPath.get(match.path) ?? -Infinity;
					latestByPath.set(match.path, Math.max(previous, match.mtime ?? 0));
				}
				const reconstructed = [...latestByPath.entries()]
					.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
					.slice(0, maxResults)
					.map(([entryPath]) => entryPath)
					.sort();
				expect(reconstructed).toEqual(result.matches.map(match => match.path).sort());
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});
	});

	describe("readFileBeneath", () => {
		it("reads a glob match below the walked root and follows only the links the listing showed", async () => {
			if (process.platform === "win32") return;
			const base = await fs.mkdtemp(path.join(os.tmpdir(), "natives-read-beneath-"));
			try {
				const root = path.join(base, "root");
				await fs.mkdir(path.join(root, "sub"), { recursive: true });
				await fs.mkdir(path.join(base, "outside"), { recursive: true });
				await fs.writeFile(path.join(root, "AGENTS.md"), "rules\n");
				await fs.writeFile(path.join(root, "sub", "plain.txt"), "plain\n");
				await fs.writeFile(path.join(root, "blob.bin"), new Uint8Array([0x61, 0x00, 0x62]));
				await fs.writeFile(path.join(base, "outside", "plain.txt"), "outside\n");
				await fs.symlink("AGENTS.md", path.join(root, "CLAUDE.md"));

				const { matches } = await glob({ pattern: "**/*", path: root, fileType: FileType.File, hidden: true });
				const byPath = new Map(matches.map(match => [match.path, match]));
				expect(byPath.get("CLAUDE.md")?.symlink).toBe(true);
				expect(byPath.get("AGENTS.md")?.symlink).toBeUndefined();

				const read = async (match: GlobMatch, options: { maxBytes?: number; binaryProbeBytes?: number } = {}) =>
					readFileBeneath({ root, path: match.path, followSymlink: match.symlink, ...options });
				const utf8 = new TextDecoder();
				expect(utf8.decode((await read(byPath.get("CLAUDE.md")!)).content)).toBe("rules\n");
				expect(utf8.decode((await read(byPath.get("sub/plain.txt")!)).content)).toBe("plain\n");
				expect(await read(byPath.get("AGENTS.md")!, { maxBytes: 3 })).toEqual({ size: 6, skip: ReadSkip.Large });
				expect(await read(byPath.get("blob.bin")!, { binaryProbeBytes: 8 })).toEqual({
					size: 3,
					skip: ReadSkip.Binary,
				});

				// Swapped after the listing: the file for a link, and its directory for one.
				await fs.rm(path.join(root, "AGENTS.md"));
				await fs.symlink(path.join(base, "outside", "plain.txt"), path.join(root, "AGENTS.md"));
				await fs.rename(path.join(root, "sub"), path.join(root, "sub.moved"));
				await fs.symlink(path.join(base, "outside"), path.join(root, "sub"));
				await expect(read(byPath.get("AGENTS.md")!)).rejects.toThrow(/symbolic links|os error 40/);
				await expect(read(byPath.get("sub/plain.txt")!)).rejects.toThrow(/symbolic links|Not a directory/);
				await expect(read({ ...byPath.get("sub/plain.txt")!, symlink: true })).rejects.toThrow(
					/symbolic links|Not a directory/,
				);
			} finally {
				await fs.rm(base, { recursive: true, force: true });
			}
		});
	});

	describe("listWorkspace", () => {
		it("returns tree entries and gitignored AGENTS.md files outside ignored directories", async () => {
			const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-workspace-"));
			try {
				await fs.writeFile(path.join(workspaceDir, ".gitignore"), "ignored.txt\nsrc/AGENTS.md\nignored-dir/\n");
				await fs.writeFile(path.join(workspaceDir, "kept.ts"), "export const kept = true;\n");
				await fs.writeFile(path.join(workspaceDir, "ignored.txt"), "ignored\n");
				await fs.mkdir(path.join(workspaceDir, "src"), { recursive: true });
				await fs.writeFile(path.join(workspaceDir, "src", "AGENTS.md"), "src rules\n");
				await fs.writeFile(path.join(workspaceDir, "src", "main.ts"), "export const main = true;\n");
				await fs.mkdir(path.join(workspaceDir, "ignored-dir"), { recursive: true });
				await fs.writeFile(path.join(workspaceDir, "ignored-dir", "AGENTS.md"), "ignored rules\n");

				const result = await listWorkspace({
					path: workspaceDir,
					maxDepth: 3,
					gitignore: true,
					hidden: false,
					collectAgentsMd: true,
				});
				const entryPaths = result.entries.map(entry => entry.path);

				expect(result.truncated).toBe(false);
				expect(entryPaths).toContain("kept.ts");
				expect(entryPaths).toContain("src");
				expect(entryPaths).toContain("src/AGENTS.md");
				expect(entryPaths).toContain("src/main.ts");
				expect(entryPaths).not.toContain("ignored.txt");
				expect(entryPaths).not.toContain("ignored-dir");
				expect(entryPaths).not.toContain("ignored-dir/AGENTS.md");
				expect(result.agentsMdFiles).toEqual(["src/AGENTS.md"]);
			} finally {
				await fs.rm(workspaceDir, { recursive: true, force: true });
			}
		});
	});

	describe("text tab width", () => {
		it("uses default tab width and supports explicit overrides", () => {
			expect(visibleWidth("a\tb", 3)).toBe(5);
			expect(visibleWidth("a\tb", 4)).toBe(6);
			expect(visibleWidth("a\tb", 2)).toBe(4);
		});

		it("applies explicit tab width in truncate and wrap", () => {
			expect(truncateToWidth("\tfoo", 6, undefined, false, 4)).toBe("\tf…");
			expect(wrapTextWithAnsi("\tfoo", 4, 4)).toEqual(["\t", "foo"]);
		});
	});

	describe("pty", () => {
		it("passes executable arguments without shell quoting", async () => {
			const scriptPath = path.join(testDir, "pty-argv.ts");
			const expected = ["argument with spaces", 'quote"inside', "backslash\\end"];
			await Bun.write(scriptPath, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n');
			const session = new PtySession();
			let output = "";
			let callbackError: Error | null = null;
			const result = await session.startArgv(
				{
					application: process.execPath,
					args: [scriptPath, ...expected],
					cwd: testDir,
					timeoutMs: 5_000,
					cols: 80,
					rows: 24,
				},
				(error, chunk) => {
					callbackError = error;
					output += chunk;
				},
			);

			expect(callbackError).toBeNull();
			expect(result.exitCode).toBe(0);
			expect(result.timedOut).toBeFalse();
			// ConPTY interleaves terminal negotiation with the child's own bytes
			// (`ESC[6n`, SGR reset, an OSC 0 title set, cursor show), so strip the
			// escape sequences before parsing the payload. The OSC body match is
			// non-greedy: `[^\u0007]` also matches ESC, so a greedy run would eat
			// past an ST (`ESC \`) terminator to the last one in the buffer,
			// over-stripping everything between two ST-terminated OSCs.
			const payload = output
				.replace(/\u001b\][^\u0007]*?(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
				.trim();
			expect(JSON.parse(payload)).toEqual(expected);
		});

		it("reports the child PID as soon as the PTY process starts", async () => {
			const session = new PtySession();
			const started = Promise.withResolvers<{ error: Error | null; pid: number }>();
			const run = session.startArgv(
				{
					application: process.execPath,
					args: ["-e", "process.stdin.resume()"],
					cwd: testDir,
					timeoutMs: 5_000,
					cols: 80,
					rows: 24,
				},
				undefined,
				(error, pid) => started.resolve({ error, pid }),
			);

			const spawned = await started.promise;
			let alive = false;
			try {
				process.kill(spawned.pid, 0);
				alive = true;
			} catch {}
			expect(spawned.error).toBeNull();
			expect(spawned.pid).toBeGreaterThan(0);
			expect(alive).toBeTrue();
			session.kill();
			expect((await run).cancelled).toBeTrue();
		});

		// A program whose `#!` interpreter is missing cannot start. The spawn says so, with the OS's reason, and the
		// child writes nothing: it does not abort as a forked copy of this process that prints this process's crash
		// report and dumps its core.
		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"rejects a program whose #! interpreter is missing with the exec error",
			async () => {
				if (process.platform === "win32") {
					return;
				}
				const scriptPath = path.join(testDir, "pty-missing-interpreter");
				await Bun.write(scriptPath, "#!/nonexistent/interpreter\n");
				await fs.chmod(scriptPath, 0o700);
				const session = new PtySession();
				let output = "";
				const outcome = await session
					.startArgv(
						{ application: scriptPath, args: [], cwd: testDir, timeoutMs: 5_000, cols: 80, rows: 24 },
						(_error, chunk) => {
							output += chunk;
						},
					)
					.then(
						result => ({ result }),
						(error: Error) => ({ error: error.message }),
					);

				expect(outcome).toEqual({ error: expect.stringContaining("No such file or directory") });
				expect(output).toBe("");
			},
		);

		// A descriptor this process holds without close-on-exec never reaches a PTY child, whatever its number: 192
		// stays open above RLIMIT_NOFILE lowered to 128. The fixture refuses, with a seccomp filter, the syscalls of
		// the ways before the one each case reads, and starts two children in one process. Where no descriptor list
		// can be read, the child marks each number below the hard limit; a descriptor at or above a hard limit
		// lowered after it was opened stays open, and the spawn warns of it once per process, and again for a later
		// spawn under a lower hard limit: also when the child's report of the way it marked never arrives, and not
		// before a write of the warning succeeds. `result` is what both children saw, or `<first> then <second>`
		// where they differ; each warning is prefixed with the spawn marker before it (`spawn 1: `, `spawn 2: `). No
		// PTY call waits for stderr: one thread writes the warning, waiting in write(2) on a blocking stderr and for up
		// to 5 s on a nonblocking one that takes nothing; a write that fails is written again at the next spawn, or at
		// once when a spawn came while it waited.
		const countedWarning = /^pi-natives: warning: .* below the hard RLIMIT_NOFILE, \d+;/;
		const openings = {
			counted:
				"a PTY child could not list its open descriptors \\(no close_range, no descriptor directory\\), so before " +
				"the program started it closed only those",
			"no-report":
				"a PTY child sent no report of how it closed its inherited descriptors, so before the program started it " +
				"may have closed only those",
			unread:
				"this process could not read a PTY child's report of how it closed its inherited descriptors \\(.+\\), so " +
				"before the program started the child may have closed only those",
		};
		type Cause = { cause?: keyof typeof openings };
		// The warning a PTY result (`descriptorWarning`) and the omp log file carry.
		const resultText = (limit: number, { cause = "counted" }: Cause = {}) =>
			`pi-natives: warning: ${openings[cause]} below the hard RLIMIT_NOFILE, ${limit}; ` +
			`any descriptor this process holds at or above ${limit} without close-on-exec may stay open in the ` +
			"program\\.";
		// The stderr line.
		const warningText = (limit: number, cause: Cause = {}) =>
			`${resultText(limit, cause)} This warning is shown once per process, and again for a later spawn under a ` +
			"lower hard limit\\.";
		// A warning line on this process's stderr after the marker of spawn `spawn` (a pattern: "1", "2", "[12]").
		const warns = (spawn: string, limit: number, cause: Cause = {}) =>
			expect.stringMatching(new RegExp(`^spawn ${spawn}: ${warningText(limit, cause)}$`));
		// A warning line on a pipe the fixture read.
		const pipeWarns = (limit: number) => expect.stringMatching(new RegExp(`^${warningText(limit)}$`));
		// A PTY result's or a log record's warning.
		const resultWarns = (limit: number) => expect.stringMatching(new RegExp(`^${resultText(limit)}$`));
		// A PTY result's warning that also says the omp log file the fixture named could not take it.
		const unloggedWarns = (limit: number) =>
			expect.stringMatching(
				new RegExp(
					`^${resultText(limit)} This warning is not in omp's log file: \\S+/\\.omp/logs/omp\\.[\\d-]+\\.\\d+\\.log: ` +
						"Not a directory \\(os error 20\\)\\.$",
				),
			);
		const inheritedDescriptors = async (
			mode: string,
			env: Record<string, string> = {},
		): Promise<{ result: string; warnings: string[]; extra?: Record<string, unknown> }> => {
			const fixture = path.join(import.meta.dir, "fixtures", "pty-inherited-fds.ts");
			// The fixture names an omp log file under $HOME for the addon's warning records: a home of its own keeps
			// them out of the developer's logs and lets the fixture read them.
			const home = mkdtempSync(path.join(os.tmpdir(), "pty-inherited-fds-"));
			const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, ...env };
			for (const name of ["XDG_STATE_HOME", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete childEnv[name];
			const child = Bun.spawn([process.execPath, fixture, mode], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				env: childEnv,
			});
			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				child.stdout.text(),
				child.stderr.text(),
			]).finally(() => rmSync(home, { recursive: true, force: true }));
			expect(code, `${mode}\n${stderr}\n${stdout}`).toBe(0);
			const line = /^RESULTS:(.*)$/m.exec(stdout)?.[1];
			const { first, second, ...extra } = line
				? (JSON.parse(line) as { first: string; second: string } & Record<string, unknown>)
				: { first: undefined, second: undefined };
			const warnings: string[] = [];
			let spawn = "before any spawn";
			for (const text of stderr.split("\n")) {
				const marker = /^SPAWN:(\d)$/.exec(text);
				if (marker) spawn = `spawn ${marker[1]}`;
				else if (countedWarning.test(text)) warnings.push(`${spawn}: ${text}`);
			}
			return {
				result: !line ? `no result line: ${stdout}` : first === second ? first! : `${first} then ${second}`,
				warnings,
				...(Object.keys(extra).length > 0 ? { extra } : {}),
			};
		};

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"keeps inherited descriptors above the descriptor limit from a PTY child (close_range)",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				expect(await inheritedDescriptors("fast")).toEqual({ result: "FD_RESULT:", warnings: [] });
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"keeps inherited descriptors above the descriptor limit from a PTY child where close_range is refused (/proc/self/fd)",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				expect(await inheritedDescriptors("list")).toEqual({ result: "FD_RESULT:", warnings: [] });
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"keeps inherited descriptors above the soft limit from a PTY child where no descriptor list can be read (counted to the hard limit)",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				const { result, warnings } = await inheritedDescriptors("count");
				expect(result).toBe("FD_RESULT:");
				expect(warnings).toEqual([warns("1", 256)]);
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"warns once per process that a descriptor above a lowered hard limit stays open in a PTY child where no descriptor list can be read",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The stated limit: 48 is below the hard limit and closed, 192 is above it and stays open in both
				// children, and the process says so once.
				const { result, warnings } = await inheritedDescriptors("lowered");
				expect(result).toBe("FD_RESULT:192,");
				expect(warnings).toEqual([warns("1", 128)]);
			},
		);

		for (const [mode, fault, cause] of [
			["report-write-error", "the child's write of its report fails", "no-report"],
			["report-read-error", "this process's read of the report fails", "unread"],
		] as const) {
			// Needs this PR's rust; PR CI loads the published natives leaf.
			it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
				`warns once that a descriptor above a lowered hard limit may stay open when ${fault}`,
				async () => {
					if (process.platform !== "linux") {
						return;
					}
					// A report this process did not read counts as a fallback that may have left one open.
					expect(await inheritedDescriptors(mode)).toEqual({
						result: "FD_RESULT:192,",
						warnings: [warns("1", 128, { cause })],
					});
				},
			);
		}

		for (const [mode, stderr] of [
			["stderr-unwritable", "open read-only"],
			["stderr-broken-pipe", "a pipe whose reader is gone"],
		]) {
			// Needs this PR's rust; PR CI loads the published natives leaf.
			it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
				`writes the warning on the second spawn when stderr was ${stderr} during the first`,
				async () => {
					if (process.platform !== "linux") {
						return;
					}
					// A failed write keeps the warning, and the second spawn asks for it again: it is written once, on
					// the restored stderr.
					expect(await inheritedDescriptors(mode)).toEqual({
						result: "FD_RESULT:192,",
						warnings: [warns("[12]", 128)],
					});
				},
			);
		}

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"warns again, naming the lower limit, when a later counted spawn has a lower hard limit",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The first child counts to 256 and leaves nothing open; the second counts to 128 and leaves 192.
				expect(await inheritedDescriptors("lower-again")).toEqual({
					result: "FD_RESULT: then FD_RESULT:192,",
					warnings: [warns("1", 256), warns("2", 128)],
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"returns each PTY call in time, one during the stall too, while the warning waits for a full stderr pipe",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The first call's warning waits for the full pipe; stderr is restored and a second call runs while
				// it still waits. Neither call waits for the pipe, which gets the warning once drained; the restored
				// stderr gets none.
				expect(await inheritedDescriptors("stderr-full")).toEqual({
					result: "FD_RESULT:192,",
					warnings: [],
					extra: { pipeLines: [pipeWarns(128)], firstInTime: true, secondInTime: true },
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"writes a warning the last PTY call queued once its full stderr pipe drains, exactly once",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// Both calls find the pipe full and return; no later spawn comes. After the drain the pipe gets the
				// warning once.
				expect(await inheritedDescriptors("stderr-drained")).toEqual({
					result: "FD_RESULT:192,",
					warnings: [],
					extra: { pipeLines: [pipeWarns(128)], firstInTime: true, secondInTime: true },
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"reports the descriptor warning in the PTY result and the omp log when the stderr reader closes and no later PTY starts",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// From the round-5 review's probe: the only call returns while stderr is full, the pipe's reader
				// closes (EPIPE), and no later spawn comes. stderr never gets the warning; the result and the log do.
				expect(await inheritedDescriptors("closed-reader")).toEqual({
					result: "FD_RESULT:192, then no second spawn",
					warnings: [],
					extra: {
						firstInTime: true,
						broken: true,
						resultWarnings: [resultWarns(128)],
						logged: [resultWarns(128)],
					},
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"writes the warning a closed stderr reader lost on the restored stderr at the next PTY spawn",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The review's control: as above, then stderr is restored and a second spawn asks for the warning
				// again. Each result and the log carry it; stderr gets it once.
				expect(await inheritedDescriptors("closed-reader-recovered")).toEqual({
					result: "FD_RESULT:192,",
					warnings: [warns("2", 128)],
					extra: {
						firstInTime: true,
						broken: true,
						resultWarnings: [resultWarns(128), resultWarns(128)],
						logged: [resultWarns(128), resultWarns(128)],
					},
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"returns each PTY call in time when another writer fills stderr just before the warning's write",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// From the round-5 review's probe: stderr has no pwritev2 (EOPNOTSUPP, as a terminal) and another
				// writer fills its pipe after it was found writable, so the warning's write waits. Neither call nor a
				// second one during that wait does; the drained pipe gets the warning once. The control fills nothing.
				const tmp = mkdtempSync(path.join(os.tmpdir(), "stderr-write-shim-"));
				try {
					const shim = path.join(tmp, "stderr-write-shim.so");
					const source = path.join(import.meta.dir, "fixtures", "stderr-write-shim.c");
					const build = Bun.spawnSync([
						"cc",
						"-shared",
						"-fPIC",
						"-Wall",
						"-Wextra",
						"-Werror",
						"-o",
						shim,
						source,
						"-ldl",
					]);
					expect({ exit: build.exitCode, stderr: build.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
					const env = { LD_PRELOAD: shim, PTY_STDERR_SHIM: shim };
					for (const [mode, filled] of [
						["competing-writer-control", false],
						["competing-writer", true],
					] as const) {
						expect(await inheritedDescriptors(mode, env)).toEqual({
							result: "FD_RESULT:192,",
							warnings: [],
							extra: { firstInTime: true, secondInTime: true, hits: 1, filled, pipeLines: [pipeWarns(128)] },
						});
					}
				} finally {
					rmSync(tmp, { recursive: true, force: true });
				}
			},
		);

		// From the round-5 review's regular-file probe: stderr is a regular file opened as omp's stderr guard opens
		// the log (O_APPEND|O_NONBLOCK), and a seccomp plant answers pwritev2 RWF_NOWAIT on it with EAGAIN, as btrfs
		// and xfs can; the controls plant EOPNOTSUPP, as ext4 and tmpfs answer, or nothing. A plain write takes the
		// file, so the warning must reach it, once.
		for (const [mode, title] of [
			[
				"eopnotsupp",
				"control: writes the warning once to a regular-file stderr whose RWF_NOWAIT write is not supported",
			],
			["real", "control: writes the warning once to a regular-file stderr, nothing planted"],
			["eagain", "writes the warning once to a regular-file stderr whose RWF_NOWAIT write answers EAGAIN"],
		] as const) {
			// Needs this PR's rust; PR CI loads the published natives leaf.
			it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(title, async () => {
				if (process.platform !== "linux") {
					return;
				}
				const fixture = path.join(import.meta.dir, "fixtures", "pty-regular-stderr.ts");
				const dir = mkdtempSync(path.join(os.tmpdir(), "pty-regular-stderr-"));
				try {
					const env: Record<string, string | undefined> = { ...process.env, HOME: dir };
					for (const name of ["XDG_STATE_HOME", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete env[name];
					const child = Bun.spawn([process.execPath, fixture, mode, dir], {
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
						env,
					});
					const [code, stdout, stderr] = await Promise.all([
						child.exited,
						child.stdout.text(),
						child.stderr.text(),
					]);
					expect(code, `${mode}\n${stderr}\n${stdout}`).toBe(0);
					const results = JSON.parse(/^RESULTS:(.*)$/m.exec(stdout)?.[1] ?? "{}") as Record<string, unknown>;
					expect({ first: results.first, warnings: results.warningInFileAfter3s }).toEqual({
						first: "FD_RESULT:192,",
						warnings: 1,
					});
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			});
		}

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"fails the PTY spawn when an inherited descriptor cannot be marked close-on-exec",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				const { result, warnings } = await inheritedDescriptors("mark-error");
				expect(result).toMatch(/^SPAWN_ERROR:.*Operation not permitted/);
				expect(warnings).toEqual([]);
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"writes the warning to a full stderr pipe left nonblocking once it is read",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// From the round-6 review's probe: the write finds the pipe full (EAGAIN) and waits for room, so the
				// pipe gets the warning once it is read, with no later spawn. The call does not wait.
				expect(await inheritedDescriptors("stderr-nonblocking")).toEqual({
					result: "FD_RESULT:192, then no second spawn",
					warnings: [],
					extra: { nonblocking: true, firstInTime: true, pipeLines: [pipeWarns(128)] },
				});
			},
			20_000,
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"leaves the warning for the next spawn when a nonblocking stderr takes nothing for 5 s",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The wait for a nonblocking stderr is bounded: after 6.5 s the warning is no longer being written, so
				// the pipe gets nothing when it is read, and the next spawn's ask writes it once.
				expect(await inheritedDescriptors("stderr-nonblocking-bound")).toEqual({
					result: "FD_RESULT:192,",
					warnings: [],
					extra: { nonblocking: true, firstInTime: true, afterWait: [], afterSecond: [pipeWarns(128)] },
				});
			},
			30_000,
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"writes the warning to the restored stderr at once when a spawn came while its write waited on a pipe that then closes",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// From the round-6 reviews' probes: the first call's warning waits on a full blocking pipe; stderr is
				// restored and a second spawn asks for it while it waits; then the pipe's reader closes (EPIPE). That
				// ask stands, so the restored stderr gets the warning without a third spawn.
				expect(await inheritedDescriptors("restored-then-closed")).toEqual({
					result: "FD_RESULT:192,",
					warnings: [warns("2", 128)],
					extra: { firstInTime: true, resultWarnings: [resultWarns(128), resultWarns(128)] },
				});
			},
			20_000,
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"says in the PTY result that the warning is not in omp's log file when that file cannot be written",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The named log file's directory is a regular file: each result says the log lacks the warning and
				// why; stderr still gets it once.
				expect(await inheritedDescriptors("log-unwritable")).toEqual({
					result: "FD_RESULT:192,",
					warnings: [warns("1", 128)],
					extra: { resultWarnings: [unloggedWarns(128), unloggedWarns(128)], logged: [] },
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"fails a PTY call whose writer cannot be made before its child starts, with no warning",
			async () => {
				if (process.platform !== "linux") {
					return;
				}
				// The writer's dup is refused (EMFILE). The call fails before the spawn: no child runs, so no warning
				// is logged, returned or written for a call that returns this error.
				expect(await inheritedDescriptors("setup-error")).toEqual({
					result: expect.stringMatching(/^SPAWN_ERROR:Failed to create PTY writer: dup of fd \d+ failed/),
					warnings: [],
					extra: { childRan: false, resultWarnings: [], logged: [] },
				});
			},
		);

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"keeps a fast PTY child blocked while onChunk is stalled and still delivers every byte",
			async () => {
				if (process.platform === "win32") {
					return;
				}

				const blockBytes = 64 * 1024;
				const blocks = 80;
				const scriptPath = path.join(testDir, "pty-slow-consumer.ts");
				await Bun.write(
					scriptPath,
					`const block = Buffer.alloc(${blockBytes}, 0x78);\n` +
						`for (let i = 0; i < ${blocks}; i++) process.stdout.write(block);\n` +
						`process.stdout.write("END\\n");\n`,
				);

				const session = new PtySession();
				let pid = 0;
				let stalled = false;
				let aliveDuringStall = false;
				let output = "";
				const result = await session.startArgv(
					{
						application: process.execPath,
						args: [scriptPath],
						cwd: testDir,
						timeoutMs: 30_000,
						cols: 400,
						rows: 24,
					},
					(_error, chunk) => {
						output += chunk;
						if (stalled || !output.includes("x")) {
							return;
						}
						stalled = true;
						const until = Date.now() + 400;
						while (Date.now() < until) {}
						if (pid > 0) {
							try {
								process.kill(pid, 0);
								aliveDuringStall = true;
							} catch {}
						}
					},
					(_error, childPid) => {
						pid = childPid;
					},
				);

				expect(result.timedOut).toBe(false);
				expect(result.cancelled).toBe(false);
				expect(result.exitCode).toBe(0);
				expect(aliveDuringStall).toBe(true);
				expect(output.split("x").length - 1).toBe(blockBytes * blocks);
				expect(output.includes("END")).toBe(true);
			},
		);

		it("should time out detached background workloads without hanging", async () => {
			if (process.platform === "win32" || !Bun.which("bash")) {
				return;
			}

			const session = new PtySession();
			const started = Date.now();
			try {
				const outcome = await Promise.race([
					session
						.start(
							{
								command: 'bash -lc "set -m; sleep 30 & disown; sleep 30"',
								cwd: testDir,
								timeoutMs: 150,
								cols: 120,
								rows: 40,
							},
							undefined,
						)
						.then(result => ({ kind: "done" as const, result })),
					Bun.sleep(4000).then(() => ({ kind: "hang" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.timedOut).toBe(true);
				expect(Date.now() - started).toBeLessThan(4000);
			} finally {
				try {
					session.kill();
				} catch {}
			}
		});
	});

	describe("shell", () => {
		it("should time out background workloads without leaving delayed writers behind", async () => {
			if (process.platform === "win32") {
				return;
			}

			const markerPath = path.join(testDir, "shell-timeout-marker.txt");
			const markerEscaped = markerPath.replace(/'/g, "'\\''");
			await fs.rm(markerPath, { force: true });

			const result = await executeShell({
				command: `{ sleep 0.15; echo done > '${markerEscaped}'; } & sleep 10`,
				cwd: testDir,
				timeoutMs: 50,
			});

			expect(result.timedOut).toBe(true);

			await Bun.sleep(500);
			expect(await Bun.file(markerPath).exists()).toBe(false);
		});

		it("should SIGKILL workloads that ignore SIGTERM on timeout", async () => {
			if (process.platform === "win32") {
				return;
			}

			const markerPath = path.join(testDir, "shell-timeout-sigkill-marker.txt");
			const markerEscaped = markerPath.replace(/'/g, "'\\''");
			await fs.rm(markerPath, { force: true });

			const result = await executeShell({
				command: `trap '' TERM; sleep 0.3; echo done > '${markerEscaped}'`,
				cwd: testDir,
				timeoutMs: 50,
			});

			expect(result.timedOut).toBe(true);

			await Bun.sleep(600);
			expect(await Bun.file(markerPath).exists()).toBe(false);
		});

		// The in-process shell (the agent's bash tool) ends a run, never this
		// process, on a signal its shell dies of; the process-shell entry
		// (`omp bash`, `runShellMain`) dies of it, as bash's process does.
		it("ends the run, not the process, when the in-process shell dies of a signal", async () => {
			if (process.platform === "win32") {
				return;
			}
			for (const [command, exitCode, output] of [
				["kill -TERM $$; echo after", 143, ""],
				["kill -INT $$; echo after", 130, ""],
				["trap 'echo x' EXIT; kill -INT $$; echo after", 130, "x\n"],
			] as const) {
				let out = "";
				const result = await executeShell({ command, cwd: testDir }, (error, chunk) => {
					if (!error) out += chunk;
				});
				expect({ command, exitCode: result.exitCode, out }).toEqual({ command, exitCode, out: output });
			}
			const shell = new Shell();
			const died = await shell.run({ command: "kill -TERM $$; echo after", cwd: testDir });
			expect(died.exitCode).toBe(143);
			let out = "";
			const next = await shell.run({ command: "echo alive", cwd: testDir }, (error, chunk) => {
				if (!error) out += chunk;
			});
			expect({ exitCode: next.exitCode, out }).toEqual({ exitCode: 0, out: "alive\n" });
		});

		it("ends the process-shell entry's process by the signal its shell died of", async () => {
			if (process.platform === "win32") {
				return;
			}
			const script = path.join(testDir, "run-shell-main.mjs");
			await fs.writeFile(
				script,
				`import { runShellMain } from ${JSON.stringify(addonUrl)};\nprocess.exit(runShellMain(["bash", "-c", process.argv[2]]));\n`,
			);
			for (const [command, signalCode, exitCode] of [
				["kill -TERM $$; echo after", "SIGTERM", null],
				["kill -INT $$; echo after", "SIGINT", null],
				["trap 'echo x' EXIT; kill -INT $$", "SIGINT", null],
				["exit 3", undefined, 3],
			] as const) {
				const child = Bun.spawnSync([process.execPath, script, command], { stdout: "pipe", stderr: "pipe" });
				type End = { command: string; signalCode: string | undefined; exitCode: number | null };
				const ended: End = { command, signalCode: child.signalCode ?? undefined, exitCode: child.exitCode };
				const expected: End = { command, signalCode, exitCode };
				expect(ended).toEqual(expected);
			}
		});

		// `omp bash` (runShellMain on the runtime's main thread) dies of an `INT`
		// to its process group that it acts on, as bash 5.2.21 does: after a
		// command that died of it, in shell code, and after its EXIT trap. Each
		// command makes `$F`, and goes on only once the test has sent the signal.
		it("dies of the INT to its process group that it acts on, as bash", async () => {
			if (process.platform !== "linux") {
				return;
			}
			const script = path.join(testDir, "run-shell-main-int.mjs");
			await fs.writeFile(
				script,
				`import { runShellMain } from ${JSON.stringify(addonUrl)};\nprocess.exit(runShellMain(["bash", "-c", process.argv[2]]));\n`,
			);
			const sent = 'until [ -e "$F.sent" ]; do /bin/sleep 0.01; done';
			const rows = [
				[`/bin/sh -c ': > "$F"; ${sent}; exec /bin/sleep 3'; echo after`, ""],
				[': > "$F"; while :; do :; done', ""],
				[`trap 'echo x' EXIT; /bin/sh -c ': > "$F"; ${sent}; exec /bin/sleep 3'; echo after`, "x\n"],
			] as const;
			const run = async (argv: string[], command: string) => {
				const dir = await fs.mkdtemp(path.join(testDir, "int-"));
				const started = path.join(dir, "started");
				const appeared = Promise.withResolvers<void>();
				const watcher = watch(dir, () => {
					if (existsSync(started)) appeared.resolve();
				});
				const child = spawn(argv[0], [...argv.slice(1), command], {
					detached: true,
					env: { ...process.env, F: started },
					stdio: ["ignore", "pipe", "ignore"],
				});
				let out = "";
				child.stdout.on("data", chunk => {
					out += chunk;
				});
				const ended = Promise.withResolvers<[number | null, string | null]>();
				child.on("close", (code, signal) => ended.resolve([code, signal]));
				if (existsSync(started)) appeared.resolve();
				await appeared.promise;
				watcher.close();
				process.kill(-(child.pid as number), "SIGINT");
				await fs.writeFile(`${started}.sent`, "");
				const [exitCode, signalCode] = await ended.promise;
				return { out, exitCode, signalCode };
			};
			type Ended = { command: string; out: string; exitCode: number | null; signalCode: string | null };
			for (const [command, out] of rows) {
				const expected: Ended = { command, out, exitCode: null, signalCode: "SIGINT" };
				const ours: Ended = { command, ...(await run([process.execPath, script], command)) };
				const theirs: Ended = { command, ...(await run(["/bin/bash", "-c"], command)) };
				expect(ours).toEqual(expected);
				expect(theirs).toEqual(expected);
			}
		});
	});

	describe("pdfToMarkdown", () => {
		it("isolates blocking conversion from later JavaScript buffer mutation", async () => {
			const input = textPdf("Copied PDF bytes");
			const conversion = pdfToMarkdown(input);
			input.fill(0);

			const result = await conversion;

			expect(result.pageCount).toBe(1);
			expect(result.markdown).toContain("Copied PDF bytes");
		});
	});
	describe("htmlToMarkdown", () => {
		it("should convert basic HTML to markdown", async () => {
			const html = "<h1>Hello World</h1><p>This is a paragraph.</p>";
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("# Hello World");
			expect(markdown).toContain("This is a paragraph.");
		});

		it("should handle links", async () => {
			const html = '<p>Visit <a href="https://example.com">Example</a> for more info.</p>';
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("[Example](https://example.com)");
		});

		it("should handle lists", async () => {
			const html = "<ul><li>Item 1</li><li>Item 2</li><li>Item 3</li></ul>";
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("- Item 1");
			expect(markdown).toContain("- Item 2");
			expect(markdown).toContain("- Item 3");
		});

		it("should handle code blocks", async () => {
			const html = "<pre><code>const x = 42;</code></pre>";
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("const x = 42;");
		});

		it("should skip images when option is set", async () => {
			const html = '<p>Text with <img src="image.jpg" alt="pic"> image</p>';
			const withImages = await htmlToMarkdown(html);
			const withoutImages = await htmlToMarkdown(html, { skipImages: true });

			expect(withImages).toContain("pic");
			expect(withoutImages).not.toContain("pic");
		});

		it("should clean content when option is set", async () => {
			const html = "<nav>Navigation</nav><main><p>Main content</p></main><footer>Footer</footer>";
			const cleaned = await htmlToMarkdown(html, { cleanContent: true });

			expect(cleaned).toContain("Main content");
			// Navigation/footer may or may not be removed depending on preprocessing
		});

		it("keeps collapsed sections only with hiddenContent reachable, never template content", async () => {
			const html = `<main>
<h2>Product information</h2>
<button aria-expanded="false">Item details</button>
<div style="display:none"><p>Country of Origin: India</p></div>
<template><p>Template-only claim</p></template>
</main>`;

			const dropped = await htmlToMarkdown(html);
			const reachable = await htmlToMarkdown(html, { hiddenContent: "reachable" });

			expect(dropped).toContain("Product information");
			expect(dropped).not.toContain("Country of Origin: India");
			expect(reachable).toContain("Country of Origin: India");
			expect(reachable).not.toContain("Template-only claim");
		});

		it("rejects an unknown hiddenContent value", async () => {
			expect(() => htmlToMarkdown("<p>text</p>", { hiddenContent: "visible" })).toThrow(/hiddenContent/);
		});

		it("should reject depth-truncated HTML", async () => {
			const html = `${"<div>".repeat(90)}<p>deep-content</p>${"</div>".repeat(90)}`;

			await expect(htmlToMarkdown(html, { cleanContent: true })).rejects.toThrow(
				/Conversion error: .*effective depth limit of 64/,
			);
		});

		it("should survive pathologically deep HTML", async () => {
			const script = `
import { htmlToMarkdown } from ${JSON.stringify(addonUrl)};

const cases = [
	{
		label: "balanced-div",
		input: "<div>".repeat(5_000) + "leaf" + "</div>".repeat(5_000),
	},
	{
		label: "malformed-table",
		input: "<table><tr>" + "<td>leaf".repeat(20_000),
	},
];

for (const { label, input } of cases) {
	console.error("case=" + label + ":start");
	const pending = htmlToMarkdown(input, { cleanContent: true });
	if (pending === null || typeof pending.then !== "function") {
		throw new TypeError("htmlToMarkdown did not return a Promise for " + label);
	}

	let rejected = false;
	let value;
	try {
		value = await pending;
	} catch {
		rejected = true;
	}
	if (!rejected && typeof value !== "string") {
		throw new TypeError("htmlToMarkdown fulfilled with a non-string for " + label);
	}
	console.error("case=" + label + ":done");
}

console.log("ok");
`;
			const child = Bun.spawn([process.execPath, "--eval", script], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const pid = child.pid;
			let watchdogFired = false;
			// A real deadline is required because the child may hang inside native code and never emit an event.
			const timer = setTimeout(() => {
				if (child.exitCode === null) {
					watchdogFired = true;
					child.kill("SIGKILL");
				}
			}, 25_000);
			const exited = child.exited.finally(() => clearTimeout(timer));
			let stdout = "";
			let stderr = "";
			let exitCode: number | null = null;

			try {
				[stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					exited,
				]);
			} finally {
				clearTimeout(timer);
			}

			if (watchdogFired || exitCode !== 0 || stdout.trim() !== "ok") {
				throw new Error(
					`deep HTML child failed: pid=${pid}, exitCode=${exitCode}, signalCode=${child.signalCode}, watchdogFired=${watchdogFired}, stderr=${stderr}`,
				);
			}
		}, 30_000);
	});

	describe("PowerAssertion", () => {
		it("should create a stoppable power assertion handle, or surface a descriptive bus/service failure where the host cannot provide one", () => {
			let assertion: PowerAssertion | undefined;
			try {
				assertion = PowerAssertion.start({ reason: "pi-natives test" });
			} catch (error) {
				// A host with no bus must fail in the documented bus/service vocabulary,
				// so a wrong export or a no-op stub fails on any other message.
				const message = error instanceof Error ? error.message : String(error);
				expect(message).toMatch(/(system|session) bus|login1|screensaver|inhibit/i);
				return;
			}
			assertion?.stop();
			assertion?.stop();
		});

		it.skipIf(process.platform !== "linux" || !Bun.which("systemd-inhibit"))(
			"registers a login1 inhibitor for the handle's lifetime",
			() => {
				const reason = `pi-natives ${crypto.randomUUID()}`;
				const held = (): boolean =>
					Bun.spawnSync(["systemd-inhibit", "--list", "--no-pager"]).stdout.toString().includes(reason);
				let assertion: PowerAssertion;
				try {
					assertion = PowerAssertion.start({ reason, idle: true });
				} catch {
					return; // No system bus here; the failure vocabulary is covered above.
				}
				try {
					expect(held()).toBe(true);
				} finally {
					assertion.stop();
				}
				expect(held()).toBe(false);
			},
		);
	});

	describe("astMatch", () => {
		it("matches a pattern against an in-memory source string", async () => {
			const result = await astMatch({
				source: 'function greet() {\n\tconsole.log("hi");\n}',
				lang: "ts",
				patterns: ["console.log($MSG)"],
				strictness: AstMatchStrictness.Smart,
				includeMeta: true,
			});
			expect(result.totalMatches).toBe(1);
			expect(result.matches[0]?.text).toBe('console.log("hi")');
			expect(result.matches[0]?.metaVariables?.MSG).toBe('"hi"');
		});

		it("enforces metavariable equality within a pattern", async () => {
			const same = await astMatch({
				source: "if (x) clearTimeout(x);",
				lang: "ts",
				patterns: ["if ($X) clearTimeout($X)"],
			});
			const diff = await astMatch({
				source: "if (x) clearTimeout(y);",
				lang: "ts",
				patterns: ["if ($X) clearTimeout($X)"],
			});
			expect(same.totalMatches).toBe(1);
			expect(diff.totalMatches).toBe(0);
		});

		it("reports parse errors for incomplete source without throwing", async () => {
			const result = await astMatch({ source: "console.log(", lang: "ts", patterns: ["console.log($A)"] });
			expect(result.totalMatches).toBe(0);
			expect(result.parseErrors?.length).toBeGreaterThan(0);
		});

		it("rejects an empty language", async () => {
			await expect(astMatch({ source: "const a = 1;", lang: "  ", patterns: ["const $A = $B"] })).rejects.toThrow();
		});
	});
});
