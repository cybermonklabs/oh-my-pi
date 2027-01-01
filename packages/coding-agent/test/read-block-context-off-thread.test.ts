import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import {
	findBlockContextLines,
	type LineSpan,
	resolveBlockContext,
} from "@oh-my-pi/pi-coding-agent/utils/block-context";
import { ensureGrammar } from "@oh-my-pi/pi-coding-agent/utils/grammars";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

/** TypeScript of about `bytes` bytes: one namespace per block, each with a function, an `if` and a loop. */
function tsSource(bytes: number): string {
	const parts: string[] = [];
	let size = 0;
	for (let i = 0; size < bytes; i++) {
		const block = `export namespace N${i} {\n\texport function f${i}(a: number): number {\n\t\tif (a > ${i}) {\n\t\t\tfor (let j = 0; j < a; j++) {\n\t\t\t\ta += j * ${i};\n\t\t\t}\n\t\t}\n\t\treturn a;\n\t}\n}\n`;
		parts.push(block);
		size += block.length;
	}
	return parts.join("");
}

function visibleLines(spans: readonly LineSpan[]): number[] {
	return spans.flatMap(span =>
		Array.from({ length: span.endLine - span.startLine + 1 }, (_, i) => span.startLine + i),
	);
}

/** Runs `work` while a timer ticks on the JS thread; returns its result and the longest gap between two ticks. */
async function withLongestGap<T>(work: () => Promise<T>): Promise<{ result: T; longestMs: number }> {
	let longestMs = 0;
	let last = performance.now();
	let timer: NodeJS.Timeout | undefined;
	const tick = (): void => {
		const now = performance.now();
		longestMs = Math.max(longestMs, now - last);
		last = now;
		timer = setTimeout(tick, 1);
	};
	timer = setTimeout(tick, 1);
	try {
		const result = await work();
		tick();
		return { result, longestMs };
	} finally {
		clearTimeout(timer);
	}
}

describe("block context for a source the tree cache cannot hold", () => {
	let tmpDir: string;

	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-block-context-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	it("shows a ranged read's enclosing blocks without parsing the file on the JS thread", async () => {
		// Over the tree cache's 2 MiB entry limit: no warm step retains its tree, so a lookup on the JS thread
		// parses all of it every time.
		const text = tsSource(2.5 * (1 << 20));
		const file = path.join(tmpDir, "big.ts");
		await Bun.write(file, text);
		const lines = text.split("\n");
		// The closers of one block: its loop, `if`, function and namespace openers are the off-window boundaries.
		const start = Math.floor(lines.length / 2 / 10) * 10 + 6;
		const spans = [{ startLine: start, endLine: start + 4 }];
		// What a lookup on the JS thread costs here, and the boundary lines it finds, with the grammar loaded as a
		// read loads it.
		await ensureGrammar({ path: file });
		const syncStarted = performance.now();
		const expected = findBlockContextLines(lines, visibleLines(spans), { path: file, text });
		const syncMs = performance.now() - syncStarted;
		expect([...expected.values()]).toEqual([lines[start - 6], lines[start - 5], lines[start - 4], lines[start - 3]]);

		const session = fileToolSession(tmpDir, {
			settings: Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false }),
		});
		const { result, longestMs } = await withLongestGap(() =>
			new ReadTool(session).execute("read", { path: `${file}:${start}+5` }),
		);
		const out = textOutput(result);
		// The selected closers, with the namespace, function, `if` and loop openers shown above them.
		for (const opener of expected.values()) expect(out).toContain(opener);
		// The read never held the JS thread for as long as half the parse.
		expect(longestMs).toBeLessThan(syncMs / 2);
	}, 60_000);

	it("finds the same boundary lines off the JS thread as on it", async () => {
		const text = tsSource(2.5 * (1 << 20));
		const lines = text.split("\n");
		const start = Math.floor(lines.length / 3 / 10) * 10 + 3;
		const spans = [
			{ startLine: start, endLine: start + 1 },
			{ startLine: start + 40, endLine: start + 40 },
		];
		const source = { path: "big.ts", text };
		const context = await resolveBlockContext(lines, spans, source);
		expect(context.size).toBeGreaterThan(0);
		expect([...context]).toEqual([...findBlockContextLines(lines, visibleLines(spans), source)]);
	}, 60_000);

	it("falls back to the bracket scan where no grammar applies or the source does not parse", async () => {
		const plain = ["alpha {", "  beta", "  gamma", "}", "delta"];
		expect([...(await resolveBlockContext(plain, [{ startLine: 2, endLine: 2 }]))]).toEqual([
			...findBlockContextLines(plain, [2]),
		]);
		const broken = ["function f() {", "  if (x) {", "    y(", "  }", "}"];
		const source = { path: "broken.ts", text: broken.join("\n") };
		expect([...(await resolveBlockContext(broken, [{ startLine: 2, endLine: 2 }], source))]).toEqual([
			...findBlockContextLines(broken, [2], source),
		]);
	});

	it("looks nothing up when every line is shown", async () => {
		const lines = ["function f() {", "  return 1;", "}"];
		expect((await resolveBlockContext(lines, [{ startLine: 1, endLine: 3 }], { path: "f.ts" })).size).toBe(0);
	});
});
