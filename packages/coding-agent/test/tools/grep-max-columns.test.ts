import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { formatOutputNotice } from "../../src/tools/output-meta-format";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { GrepTool, MULTI_FILE_PER_FILE_MATCHES, wideningRunEnd } from "../../src/tools/grep";
import { cfgGrepMaxColumns } from "../../src/tools/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import * as piNatives from "@oh-my-pi/pi-natives";
import * as streamingOutput from "../../src/tools/streaming-output";

/** A ustar archive holding one regular file. */
function tarWithOneMember(name: string, content: string): Buffer {
	const data = Buffer.from(content, "utf-8");
	const header = Buffer.alloc(512, 0);
	const octal = (offset: number, length: number, value: number) => {
		header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
	};
	header.write(name, 0, 100, "utf-8");
	octal(100, 8, 0o644);
	octal(108, 8, 0);
	octal(116, 8, 0);
	octal(124, 12, data.length);
	octal(136, 12, 0);
	header.fill(0x20, 148, 156);
	header[156] = "0".charCodeAt(0);
	header.write("ustar", 257, 6, "ascii");
	header.write("00", 263, 2, "ascii");
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
	const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
	return Buffer.concat([header, data, padding, Buffer.alloc(1024, 0)]);
}

/** One JSON record on one line, 2,000 bytes, with the match near its start. */
function record(id: string): string {
	const head = `{"id":"${id}","text":"`;
	const tail = `"}`;
	const line = `${head}${"x".repeat(2000 - head.length - tail.length)}${tail}`;
	expect(Buffer.byteLength(line)).toBe(2000);
	return line;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
}

/**
 * The content of the model line for line `n`: after its gutter (`*n:` or ` n:` with hash
 * lines, `*n|` or ` n|` without) and before the `[col N]` a cut match line ends with.
 */
function lineContent(text: string, n: number): string | undefined {
	const match = new RegExp(`^[* ]${n}[:|](.*?)(?: \\[col \\d+\\])?$`, "m").exec(text);
	return match?.[1];
}

describe("grep.maxColumns", () => {
	let cwd: string;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-grep-max-columns-"));
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
	});

	function newTool(overrides: Record<string, unknown> = {}): GrepTool {
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0, ...overrides }),
		};
		return new GrepTool(session);
	}

	it("returns a 2,000-byte line whole, with no cut notice, at 0", async () => {
		const line = record("needle");
		await Bun.write(path.join(cwd, "records.jsonl"), `${line}\n`);

		const result = await newTool({ "grep.maxColumns": 0 }).execute("whole", {
			pattern: '"id":"needle"',
			path: "records.jsonl",
		});

		expect(lineContent(textOf(result), 1)).toBe(line);
		expect(result.details?.linesTruncated).toBeUndefined();
		expect(result.details?.truncated).toBe(false);
		expect(result.details?.meta?.limits?.columnTruncated).toBeUndefined();
		expect(formatOutputNotice(result.details?.meta)).not.toContain("Some lines truncated");
	});

	it("cuts the same line at 512 bytes and says so when unset", async () => {
		const line = record("needle");
		await Bun.write(path.join(cwd, "records.jsonl"), `${line}\n`);

		const result = await newTool().execute("cut", { pattern: '"id":"needle"', path: "records.jsonl" });

		const shown = lineContent(textOf(result), 1);
		expect(shown).toBeDefined();
		expect(shown).not.toBe(line);
		expect(shown!.endsWith("...")).toBe(true);
		expect(Buffer.byteLength(shown!)).toBeLessThanOrEqual(512);
		expect(result.details?.linesTruncated).toBe(true);
		expect(result.details?.truncated).toBe(true);
		expect(result.details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 512, unit: "bytes" });
		expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to 512 bytes");
	});

	it("cuts at the number it is set to", async () => {
		const line = record("needle");
		await Bun.write(path.join(cwd, "records.jsonl"), `${line}\n`);

		const result = await newTool({ "grep.maxColumns": 100 }).execute("cut-100", {
			pattern: '"id":"needle"',
			path: "records.jsonl",
		});

		const shown = lineContent(textOf(result), 1);
		expect(Buffer.byteLength(shown!)).toBeLessThanOrEqual(100);
		expect(result.details?.linesTruncated).toBe(true);
		expect(result.details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 100, unit: "bytes" });
		expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to 100 bytes");
	});

	// Context lines keep the default 512-byte cut, or the setting when it is lower, so a long
	// neighbour cannot take the room the match itself needs.
	for (const [label, overrides, cap] of [
		["at 0", { "grep.maxColumns": 0 }, 512],
		["when unset", {}, 512],
		["at 100", { "grep.maxColumns": 100 }, 100],
	] as const) {
		it(`cuts a long context line at ${cap} bytes ${label}`, async () => {
			const context = record("context");
			await Bun.write(path.join(cwd, "records.jsonl"), `${context}\nneedle\n`);

			const result = await newTool({ ...overrides, "grep.contextBefore": 1 }).execute("ctx-cut", {
				pattern: "^needle$",
				path: "records.jsonl",
			});
			const shown = lineContent(textOf(result), 1);
			expect(shown!.endsWith("...")).toBe(true);
			expect(Buffer.byteLength(shown!)).toBeLessThanOrEqual(cap);
		});
	}

	// The grouped result shows root files before subdirectories whatever order the paths came in,
	// so the room for full-width rows goes to the file shown first; the second order is the control.
	for (const order of ["a/nested.txt;root.txt", "root.txt;a/nested.txt"]) {
		it(`at 0, gives the full-width room to the file the result shows first, for ${order}`, async () => {
			const big = (id: string): string => `{"id":"${id}","text":"${"x".repeat(30_000)}"}`;
			const root = big("needle-root");
			await Bun.write(path.join(cwd, "root.txt"), `${root}\n`);
			await Bun.write(path.join(cwd, "a", "nested.txt"), `${big("needle-a1")}\n${big("needle-a2")}\n`);

			const result = await newTool({ "grep.maxColumns": 0 }).execute("render-order", {
				pattern: '"id":"needle-',
				path: order,
			});

			const text = textOf(result);
			expect(text.indexOf("root.txt")).toBeLessThan(text.indexOf("nested.txt"));
			expect(text).toContain(root);
		});
	}

	it("at 0, widens a root file's rows first when a subdirectory sorts before it", async () => {
		const body = (file: string): string =>
			Array.from({ length: 21 }, (_, index) => record(`needle-${file}-${index}`)).join("\n");
		await Bun.write(path.join(cwd, "z.jsonl"), `${body("z")}\n`);
		await Bun.write(path.join(cwd, "a", "b.jsonl"), `${body("b")}\n`);
		await Bun.write(path.join(cwd, "a", "c.jsonl"), `${body("c")}\n`);

		const result = await newTool({ "grep.maxColumns": 0 }).execute("subdir-first", {
			pattern: '"id":"needle-',
			path: ".",
		});

		const text = textOf(result);
		expect(text.indexOf("z.jsonl")).toBeLessThan(text.indexOf("b.jsonl"));
		expect(text).toContain(record("needle-z-0"));
		expect(text).toContain(record(`needle-z-${MULTI_FILE_PER_FILE_MATCHES - 1}`));
	});

	it("at 0, shows a root file's long row whole before long rows in a subdirectory, or names its cut", async () => {
		await Bun.write(
			path.join(cwd, "a", "x.jsonl"),
			`${Array.from({ length: 5 }, (_, index) => `{"id":"needle-x${index}","text":"${"x".repeat(20_000)}"}`).join("\n")}\n`,
		);
		const line = `{"id":"needle-b","text":"${"y".repeat(2_003)}"}`;
		expect(Buffer.byteLength(line)).toBe(2_030);
		await Bun.write(path.join(cwd, "b.jsonl"), `${line}\n`);

		const result = await newTool({ "grep.maxColumns": 0 }).execute("root-row", {
			pattern: '"id":"needle-',
			path: ".",
		});

		const text = textOf(result);
		const shown = lineContent(text, 1);
		expect(shown === line || formatOutputNotice(result.details?.meta).includes("Some lines truncated to ")).toBe(
			true,
		);
		expect(shown).toBe(line);
	});

	it("at 0, raises no column notice when every row shown is whole", async () => {
		const lines = Array.from({ length: 60 }, (_, index) => record(`needle-${index}`));
		await Bun.write(path.join(cwd, "records.jsonl"), `${lines.join("\n")}\n`);

		const result = await newTool({ "grep.maxColumns": 0 }).execute("whole-rows", {
			pattern: '"id":"needle-',
			path: "records.jsonl",
		});

		const text = textOf(result);
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(lineContent(text, 1)).toBe(lines[0]);
		expect(lineContent(text, 20)).toBe(lines[19]);
		expect(result.details?.linesTruncated).toBeUndefined();
		expect(formatOutputNotice(result.details?.meta)).not.toContain("Some lines truncated");
	});

	it("at 0, ends a row widened whole without the `[col N]` a cut row names its match with", async () => {
		const line = `${"x".repeat(1_500)}needle${"y".repeat(494)}`;
		expect(Buffer.byteLength(line)).toBe(2_000);
		await Bun.write(path.join(cwd, "records.txt"), `${line}\n`);

		const result = await newTool({ "grep.maxColumns": 0 }).execute("no-col", {
			pattern: "needle",
			path: "records.txt",
		});

		const text = textOf(result);
		expect(text).toContain(line);
		expect(text).not.toContain("[col ");
	});

	it("at 0, widens a row from an archive member", async () => {
		const line = record("needle");
		await Bun.write(path.join(cwd, "bundle.tar"), tarWithOneMember("records.jsonl", `${line}\n`));

		const result = await newTool({ "grep.maxColumns": 0 }).execute("archive", {
			pattern: '"id":"needle"',
			path: "bundle.tar:records.jsonl",
		});

		expect(lineContent(textOf(result), 1)).toBe(line);
	});

	// A notebook's rows come from its cell projection (the cell's source is line 2), so a cut row is
	// fetched again from that projection; unset, the row keeps its cut (control).
	for (const [label, overrides, whole] of [
		["at 0", { "grep.maxColumns": 0 }, true],
		["when unset", {}, false],
	] as const) {
		it(`${whole ? "widens" : "keeps cut"} a row of a notebook's cell projection ${label}`, async () => {
			const line = `needle ${"x".repeat(1_993)}`;
			const notebook = {
				cells: [{ cell_type: "code", metadata: {}, source: [`${line}\n`], execution_count: null, outputs: [] }],
				metadata: {},
				nbformat: 4,
				nbformat_minor: 5,
			};
			await Bun.write(path.join(cwd, "records.ipynb"), JSON.stringify(notebook));

			const result = await newTool(overrides).execute("notebook", { pattern: "needle", path: "records.ipynb" });

			const shown = lineContent(textOf(result), 2);
			expect(shown).toBeDefined();
			expect(shown === line).toBe(whole);
			expect(result.details?.linesTruncated).toBe(whole ? undefined : true);
		});
	}

	describe("under a session's spill threshold", () => {
		async function grepWithSpill(
			thresholdKb: number,
			overrides: Record<string, unknown>,
			params: { pattern: string; path: string },
		) {
			const settings = Settings.isolated({
				"grep.contextBefore": 0,
				"grep.contextAfter": 0,
				"tools.artifactSpillThreshold": thresholdKb,
				...overrides,
			});
			const session: ToolSession = {
				cwd,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			};
			const manager = SessionManager.create(cwd, cwd);
			try {
				const context = { sessionManager: manager, settings } as unknown as AgentToolContext;
				return await new GrepTool(session).execute("spill", params, undefined, undefined, context);
			} finally {
				await manager.close();
			}
		}

		// The room a result leaves for one line never drops below the default 512 bytes, so a 1 KB
		// threshold still shows a long row cut, instead of a row too long for the result to hold.
		for (const maxColumns of [0, 512]) {
			it(`still shows a 2,000-byte row, cut to 512 bytes, under a 1 KB threshold at ${maxColumns}`, async () => {
				await Bun.write(path.join(cwd, "records.jsonl"), `${record("needle")}\n`);

				const result = await grepWithSpill(
					1,
					{ "grep.maxColumns": maxColumns },
					{
						pattern: '"id":"needle"',
						path: "records.jsonl",
					},
				);

				const shown = lineContent(textOf(result), 1);
				expect(shown).toContain('"id":"needle"');
				expect(Buffer.byteLength(shown!)).toBeLessThanOrEqual(512);
			});
		}

		it("at 0, cuts a line too long for a 10 KB threshold to the room it leaves, instead of dropping it", async () => {
			await Bun.write(path.join(cwd, "records.jsonl"), `{"id":"needle","text":"${"x".repeat(20_000)}"}\n`);

			const result = await grepWithSpill(
				10,
				{ "grep.maxColumns": 0 },
				{
					pattern: '"id":"needle"',
					path: "records.jsonl",
				},
			);

			expect(lineContent(textOf(result), 1)).toContain('"id":"needle"');
			expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to 6144 bytes");
		});

		// The byte cap never gets a budget below 0: not under a negative threshold, and not when the
		// closing notes alone pass a tiny one.
		for (const [label, thresholdKb, lineCount] of [
			["a negative threshold", -1, 1],
			["a threshold smaller than the closing notes", 0.05, 201],
		] as const) {
			it(`never hands the byte cap a negative budget under ${label}`, async () => {
				const lines = Array.from({ length: lineCount }, (_, index) => `needle ${index}`);
				await Bun.write(path.join(cwd, "records.txt"), `${lines.join("\n")}\n`);
				const truncateHead = vi.spyOn(streamingOutput, "truncateHead");
				try {
					await grepWithSpill(thresholdKb, {}, { pattern: "needle", path: "records.txt" });
					expect(truncateHead).toHaveBeenCalled();
					for (const [, options] of truncateHead.mock.calls) {
						expect(options?.maxBytes ?? 0).toBeGreaterThanOrEqual(0);
					}
				} finally {
					truncateHead.mockRestore();
				}
			});
		}
	});

	// A file that changes between the first fetch and the full-width one keeps the first fetch's cut
	// rows; a timeout of the second fetch fails the grep as a timeout of the first does.
	describe("when the full-width fetch fails", () => {
		const realGrep = piNatives.grep;
		afterEach(() => {
			vi.restoreAllMocks();
		});

		/** Runs `onWiden` in place of the full-width fetch of `file` (the one call with an `offset`). */
		function failWidening(file: string, onWiden: () => Promise<never> | never): void {
			vi.spyOn(piNatives, "grep").mockImplementation((options, ...rest) =>
				options.offset !== undefined && options.path === path.join(cwd, file)
					? Promise.resolve().then(onWiden)
					: realGrep(options, ...rest),
			);
		}

		it("at 0, keeps the cut rows of a file deleted before its full-width fetch and widens the rest", async () => {
			await Bun.write(path.join(cwd, "gone.jsonl"), `${record("needle-gone")}\n`);
			await Bun.write(path.join(cwd, "kept.jsonl"), `${record("needle-kept")}\n`);
			failWidening("gone.jsonl", async () => {
				await fs.rm(path.join(cwd, "gone.jsonl"));
				return realGrep({ pattern: "x", path: path.join(cwd, "gone.jsonl") }) as Promise<never>;
			});

			const result = await newTool({ "grep.maxColumns": 0 }).execute("deleted", {
				pattern: '"id":"needle-',
				path: ".",
			});

			const text = textOf(result);
			expect(text).toContain(record("needle-kept"));
			expect(text).not.toContain(record("needle-gone"));
			expect(text).toContain('{"id":"needle-gone"');
			// Its row was cut at the fetch width, so the notice names that width, not grep.maxColumns.
			expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to 512 bytes");
		});

		it("at 0, reports a timeout of the full-width fetch as grep's timeout", async () => {
			await Bun.write(path.join(cwd, "records.jsonl"), `${record("needle")}\n`);
			failWidening("records.jsonl", () => {
				throw new Error("Aborted: Timeout");
			});

			await expect(
				newTool({ "grep.maxColumns": 0 }).execute("timeout", { pattern: '"id":"needle"', path: "records.jsonl" }),
			).rejects.toThrow("Grep timed out after 30s");
		});

		it("at 0, passes on a cancel of the full-width fetch", async () => {
			await Bun.write(path.join(cwd, "records.jsonl"), `${record("needle")}\n`);
			failWidening("records.jsonl", () => {
				throw new Error("Aborted: Signal");
			});

			await expect(
				newTool({ "grep.maxColumns": 0 }).execute("cancel", { pattern: '"id":"needle"', path: "records.jsonl" }),
			).rejects.toThrow("Aborted: Signal");
		});
	});

	// Below zero or a fraction would turn the cut off silently once floored to 0; such a value is refused.
	for (const value of [-1, 0.5, 10.5]) {
		it(`refuses grep.maxColumns ${value}`, () => {
			expect(() => Settings.isolated({ "grep.maxColumns": value })).toThrow(
				"grep.maxColumns must be a non-negative integer",
			);
		});
	}
	for (const value of [0, 512, 2 ** 32 + 1]) {
		it(`accepts grep.maxColumns ${value}`, () => {
			expect(cfgGrepMaxColumns.get(Settings.isolated({ "grep.maxColumns": value }))).toBe(value);
		});
	}

	it("at 0, keeps a long match row its long neighbours would otherwise push out", async () => {
		const big = (id: string): string => `{"id":"${id}","text":"${"x".repeat(30_000)}"}`;
		const lines = [big("before"), big("needle"), big("after")];
		await Bun.write(path.join(cwd, "records.jsonl"), `${lines.join("\n")}\n`);

		const result = await newTool({ "grep.maxColumns": 0, "grep.contextBefore": 1, "grep.contextAfter": 3 }).execute(
			"neighbours",
			{ pattern: '"id":"needle"', path: "records.jsonl" },
		);

		const text = textOf(result);
		expect(lineContent(text, 2)).toBe(lines[1]);
		expect(Buffer.byteLength(lineContent(text, 1)!)).toBeLessThanOrEqual(512);
	});

	it("at 0, windows a line the 50 KiB result cannot hold and says so, instead of dropping it", async () => {
		const head = `{"id":"needle","text":"`;
		const line = `${head}${"x".repeat(60_000)}"}`;
		await Bun.write(path.join(cwd, "records.jsonl"), `${line}\n`);

		const result = await newTool({ "grep.maxColumns": 0 }).execute("oversized", {
			pattern: '"id":"needle"',
			path: "records.jsonl",
		});

		const shown = lineContent(textOf(result), 1);
		expect(shown).toBeDefined();
		expect(shown).toContain('"id":"needle"');
		expect(Buffer.byteLength(shown!)).toBeLessThan(50 * 1024);
		expect(Buffer.byteLength(shown!)).toBeGreaterThan(40 * 1024);
		expect(result.details?.linesTruncated).toBe(true);
		expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to ");
	});

	it("bounds a value past native grep's 32-bit field instead of wrapping it", async () => {
		const line = record("needle");
		await Bun.write(path.join(cwd, "records.jsonl"), `${line}\n`);

		const result = await newTool({ "grep.maxColumns": 2 ** 32 + 1 }).execute("huge", {
			pattern: '"id":"needle"',
			path: "records.jsonl",
		});

		expect(lineContent(textOf(result), 1)).toBe(line);
		expect(result.details?.linesTruncated).toBeUndefined();
	});

	for (const [label, overrides] of [
		["at 0", { "grep.maxColumns": 0 }],
		["when unset", {}],
	] as const) {
		it(`keeps the 50 KiB byte cap a counted cut ${label}`, async () => {
			// Each match carries two context rows, so the 50 matches grep keeps in one file pass the
			// 50 KB cap even when every row is cut to 512 bytes.
			const lines = Array.from({ length: 150 }, (_, index) => [
				record(`needle-${index}`),
				record(`other-${index}-a`),
				record(`other-${index}-b`),
			]).flat();
			await Bun.write(path.join(cwd, "records.jsonl"), `${lines.join("\n")}\n`);

			const result = await newTool({ ...overrides, "grep.contextAfter": 2 }).execute("byte-cap", {
				pattern: '"id":"needle-',
				path: "records.jsonl",
			});

			expect(result.details?.truncated).toBe(true);
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.meta?.truncation).toBeDefined();
			expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(50 * 1024);
			expect(textOf(result)).not.toContain('"id":"needle-149"');
		});
	}

	// grep cannot read on from a line of its own output, so its byte-cap notice names the cap and no
	// `:N` selector: `:27` would read line 27 of no file.
	for (const [label, params] of [
		["one file", { path: "records.jsonl" }],
		["a directory", { path: "." }],
	] as const) {
		it(`names no \`:N\` continuation when its byte cap cuts a grep of ${label}`, async () => {
			// Each match carries two context rows, so the 50 matches grep keeps in one file pass the
			// 50 KB cap when cut to 512 bytes.
			const lines = Array.from({ length: 150 }, (_, index) => [
				record(`needle-${index}`),
				record(`other-${index}-a`),
				record(`other-${index}-b`),
			]).flat();
			await Bun.write(path.join(cwd, "records.jsonl"), `${lines.join("\n")}\n`);
			// Ten files of 10 shown matches of three 512-byte rows each pass the 50 KB cap in a directory grep too.
			for (let file = 0; file < 9; file++)
				await Bun.write(path.join(cwd, `more-${file}.jsonl`), `${lines.join("\n")}\n`);

			const result = await newTool({ "grep.contextAfter": 2 }).execute("no-continuation", {
				pattern: '"id":"needle-',
				...params,
			});

			expect(result.details?.truncation?.truncated).toBe(true);
			const notice = formatOutputNotice(result.details?.meta);
			expect(notice).toMatch(/Showing lines 1-\d+ of \d+ \([^)]* limit\)/);
			expect(notice).not.toContain("to continue");
		});
	}

	/** One grep of `searchPath` under `cwd` in a fresh process at `maxColumns`, with the default contexts. */
	async function probeMemory(
		maxColumns: number,
		searchPath = ".",
	): Promise<{ riseKb: number; textBytes: number; displayBytes: number }> {
		const probe = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "../fixtures/grep-memory-probe.ts"),
				cwd,
				String(maxColumns),
				searchPath,
			],
			{
				cwd: path.join(import.meta.dir, "../../../.."),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(probe.stdout).text(),
			new Response(probe.stderr).text(),
			probe.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	}

	it(
		"at 0, holds memory and the display to what the 50 KiB result shows, not to the cap",
		async () => {
			// 100 files of 21 matching 20 KB records: far more full-width text than any one result shows.
			const body = Array.from(
				{ length: 21 },
				(_, index) => `{"kind":"needle","n":${index},"text":"${"x".repeat(20_000)}"}`,
			).join("\n");
			for (let file = 0; file < 100; file++) {
				await Bun.write(path.join(cwd, `r${String(file).padStart(3, "0")}.jsonl`), `${body}\n`);
			}

			const atDefault = await probeMemory(512);
			const atZero = await probeMemory(0);

			expect(atZero.textBytes).toBeLessThanOrEqual(50 * 1024);
			// The rows fetched again at full width add about one result's worth to the display.
			expect(atZero.displayBytes).toBeLessThan(atDefault.displayBytes + 128 * 1024);
			expect(atZero.riseKb).toBeLessThan(atDefault.riseKb + 50 * 1024);
		},
		{ timeout: 120_000 },
	);

	// 3,000 matching 20 KB records. A range of three near the end; a selector of the first and last
	// line only; and two ranges in one path. Between the far-apart lines lie thousands of long lines
	// the result never shows.
	for (const [label, selector] of [
		["a line range far into a file", "records.jsonl:2900-2902"],
		["a selector of lines far apart", "records.jsonl:1,3000"],
		["several ranges in one path", "records.jsonl:1-2,2900-2902"],
	] as const) {
		it(
			`at 0, holds memory for ${label} to what it shows`,
			async () => {
				const body = Array.from(
					{ length: 3000 },
					(_, index) => `{"kind":"needle","n":${index},"text":"${"x".repeat(20_000)}"}`,
				).join("\n");
				await Bun.write(path.join(cwd, "records.jsonl"), `${body}\n`);

				const atDefault = await probeMemory(512, selector);
				const atZero = await probeMemory(0, selector);

				// The rows came back at full width, so the full-width fetch ran.
				expect(atZero.textBytes).toBeGreaterThan(30 * 1024);
				expect(atZero.riseKb).toBeLessThan(atDefault.riseKb + 25 * 1024);
			},
			{ timeout: 120_000 },
		);
	}
});

describe("wideningRunEnd", () => {
	// Each cut row is longer than the fetch width, so a run of more rows than the result can still
	// take reads long lines it never uses: the run stops at the room left.
	it("stops a run of adjacent cut rows at the rows the result can still take", () => {
		const ordinals = [0, 1, 2, 3, 4, 5];
		const cuts = [true, true, true, true, true, true];
		expect(wideningRunEnd(ordinals, cuts, 0, 3)).toBe(3);
		expect(wideningRunEnd(ordinals, cuts, 3, 3)).toBe(6);
	});

	it("ends a run before a long line between two cut rows, and runs on across a short one", () => {
		expect(wideningRunEnd([0, 2], [true, true, true], 0, 10)).toBe(1);
		expect(wideningRunEnd([0, 2], [true, false, true], 0, 10)).toBe(2);
	});
});
