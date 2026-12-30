import { describe, expect, it } from "bun:test";
import type { NativeChild, NativeNode } from "../src/native/node";
import { editToolRenderer } from "../src/tools/edit";
import { grepToolRenderer } from "../src/tools/grep";
import { readToolRenderer } from "../src/tools/read";
import { writeToolRenderer } from "../src/tools/write";
import { yieldToolRenderer } from "../src/tools/yield";
import { describeCodeCell } from "../src/render/code-cell";
import { theme } from "../src/theme/theme";
import { getNativeBlob } from "../src/native/blobs";
import type { RenderResultOptions } from "../src/tools/renderer";

const done: RenderResultOptions = { expanded: false, isPartial: false };

function isNode(child: NativeChild): child is NativeNode {
	return "k" in child;
}

function collect(children: readonly NativeChild[] | undefined, kind: string): NativeNode[] {
	const out: NativeNode[] = [];
	for (const child of children ?? []) {
		if (!isNode(child)) continue;
		if (child.k === kind) out.push(child);
		out.push(...collect(child.c, kind));
	}
	return out;
}

describe("core tool native views", () => {
	it("describes an edit result as a path-headed tool over a headerless diff", () => {
		const compactDiff = " 4|keep\n-5|old\n+5|new";
		const view = editToolRenderer.describeResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { diff: compactDiff, path: "/tmp/a.ts", firstChangedLine: 5 },
			},
			done,
			{ path: "src/a.ts" },
		);
		expect(view.tool).toMatchObject({ title: "Edit", target: "src/a.ts:5", targetKind: "path", meta: ["+1 −1"] });
		expect(view.head).toBeUndefined();
		const diffs = collect(view.body, "diff");
		expect(diffs).toHaveLength(1);
		const props = diffs[0]!.p as {
			hunks?: { oldStart: number; newStart: number; lines: string[] }[];
			path?: string;
			lang?: string;
		};
		expect(props.path).toBe("/tmp/a.ts");
		expect(props.lang).toBeUndefined();
		expect(props.hunks?.[0]?.oldStart).toBe(4);
		expect(props.hunks?.[0]?.newStart).toBe(4);
		expect(props.hunks?.[0]?.lines.map(line => line[0])).toEqual([" ", "-", "+"]);
		expect(view.tone).toBeUndefined();
	});

	it("describes an image read as an image node backed by a registered blob", () => {
		// 1×1 transparent PNG.
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
		const view = readToolRenderer.describeResult(
			{ content: [{ type: "image", data, mimeType: "image/png" } as { type: string; text?: string }] },
			done,
			{ path: "shots/a.png" },
		);
		const images = collect(view.body, "image");
		expect(images).toHaveLength(1);
		const props = images[0]!.p as { blob: string; alt?: string; w?: number; h?: number };
		expect(getNativeBlob(props.blob)?.mime).toBe("image/png");
		expect(props.alt).toContain("a.png");
		expect([props.w, props.h]).toEqual([1, 1]);
	});

	it("renders and reuses an image node without writing a cache onto the held read result", () => {
		const image = {
			type: "image",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
			mimeType: "image/png",
		};
		const held = new Proxy(image, {
			set() {
				throw new Error("Cannot mutate a held read image");
			},
		});
		const describe = () => readToolRenderer.describeResult({ content: [held] }, done, { path: "shots/a.png" });
		const images = collect(describe().body, "image");
		expect(images).toHaveLength(1);
		expect(collect(describe().body, "image")[0]).toBe(images[0]);
		expect(Reflect.ownKeys(image)).toEqual(["type", "data", "mimeType"]);
	});

	it("reuses a native tool view without attaching a memo to held result content", () => {
		const held = new Proxy([{ type: "text", text: "submission received" }], {
			defineProperty() {
				throw new Error("Cannot define a memo on held tool result content");
			},
		});
		const args = { data: { summary: "result" } };
		const first = yieldToolRenderer.describeResult({ content: held }, done, args);
		expect(first.body?.length).toBeGreaterThan(0);
		expect(yieldToolRenderer.describeResult({ content: held }, done, args)).toBe(first);
	});

	it("keeps grep hit line numbers and marks match lines", () => {
		const display = ["# src/a.ts", " 9│ctx", "*10│hit here", " 11│after", "", "*40│far hit"].join("\n");
		const view = grepToolRenderer.describeResult(
			{
				content: [{ type: "text", text: display }],
				details: { matchCount: 2, fileCount: 1, displayContent: display },
			},
			done,
			{ pattern: "hit" },
		);
		const blocks = collect(view.body, "code").map(
			n => n.p as { start?: number; nums?: number[]; text?: string; marks?: { line: number }[] },
		);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.start).toBeUndefined();
		expect(blocks[0]!.nums).toEqual([9, 10, 11, 40]);
		expect(blocks[0]!.text).toBe("ctx\nhit here\nafter\nfar hit");
		expect((blocks[0]!.marks ?? []).map(m => m.line)).toEqual([10, 40]);
	});

	it("wraps long lines of read, write, and code-cell source as their ANSI renderers do (#15823)", () => {
		const long = `const x = "${"y".repeat(300)}";`;
		const read = readToolRenderer.describeResult({ content: [{ type: "text", text: long }] }, done, { path: "a.ts" });
		const write = writeToolRenderer.describeResult?.({ content: [{ type: "text", text: "ok" }] }, done, {
			path: "a.ts",
			content: long,
		});
		const cell = describeCodeCell({ code: long, language: "ts", codeStartLine: 1 }, theme);
		for (const children of [read.body, write?.body, [cell]]) {
			const blocks = collect(children, "code");
			expect(blocks).toHaveLength(1);
			expect(blocks[0]!.p).toMatchObject({ text: long, wrap: true });
		}
	});
});
