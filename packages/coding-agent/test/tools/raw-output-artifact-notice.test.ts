import { describe, expect, it } from "bun:test";
import { stripRawOutputNotice } from "../../src/ui/tools/run";

describe("stripRawOutputNotice", () => {
	it.each(["7", "0mjlwa3k2-q7z0x4m1p9b2c"])("strips the raw-output footer of artifact %s and keeps its id", id => {
		expect(stripRawOutputNotice(`line one\nline two\n[raw output: local://${id}.log:raw]`)).toEqual({
			text: "line one\nline two",
			artifactId: id,
		});
	});

	it.each(["7a", "000000000-q7z0x4m1p9b2c", "", "0MJLWA3K2-Q7Z0X4M1P9B2C", "transcription"])(
		"keeps a footer whose id %p is no artifact id",
		id => {
			const text = `output\n[raw output: local://${id}.log:raw]`;
			expect(stripRawOutputNotice(text)).toEqual({ text });
		},
	);
});
