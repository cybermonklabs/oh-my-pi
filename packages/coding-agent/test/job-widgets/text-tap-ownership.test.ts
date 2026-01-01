/**
 * What a tap keeps must be the characters it was given, not the string they were cut from.
 *
 * Every row here hands a tap a window cut from one flat 4 Mi string that nothing else holds, so the heap
 * reading after the window is kept answers one question: did the window keep its source alive? The fixture is
 * built with {@link ownCharacters} rather than by concatenation on purpose — JavaScriptCore holds the tail of
 * a concatenated string separately, which releases the source whatever the tap does and leaves the row blind.
 */
import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import { ownCharacters, TextTap } from "@oh-my-pi/pi-coding-agent/job-widgets/text-tap";
import { appendToolResult } from "@oh-my-pi/pi-coding-agent/task/widget-inputs";

const WINDOW = 32 * 1024;
const SOURCE = 4 * 1024 * 1024;
const TAPS = 5;
const TOOL_TAIL = 64 * 1024;

/** Heap held after a full collection, in bytes of string data. */
function used(): number {
	for (let i = 0; i < 6; ++i) Bun.gc(true);
	return heapStats().extraMemorySize;
}

/** A flat string of `length` characters, marked with `mark` at both ends, that views cannot share with. */
function flatSource(mark: number, length: number, tailLength: number): string {
	return ownCharacters(String(mark).padEnd(length - tailLength, "x") + String(mark).padEnd(tailLength, "y"));
}

function keepShortWindows(mode: "append" | "tool result"): TextTap[] {
	return Array.from({ length: TAPS }, (_, index) => {
		const window = flatSource(index, SOURCE, WINDOW).slice(-WINDOW);
		const tap = new TextTap("tools", "tools");
		if (mode === "append") tap.append(window);
		else appendToolResult(tap, { tool: "read", text: window, isError: false });
		return tap;
	});
}

function checkShortWindows(mode: "append" | "tool result"): void {
	const before = used();
	const taps = keepShortWindows(mode);
	const retained = used() - before;
	for (const [index, tap] of taps.entries()) {
		const chunk = tap.read(0);
		expect(chunk.text.length).toBeGreaterThanOrEqual(WINDOW);
		expect(chunk.text).toContain(`${index}yyyy`);
	}
	// A reading that saw less than the windows themselves saw nothing: the rows below would pass on any code.
	expect(retained, `UNKNOWN: the heap reading missed the ${TAPS} windows (${retained} B)`).toBeGreaterThan(
		(TAPS * WINDOW) / 2,
	);
	console.log(`tap ownership: ${mode} retained ${retained} B for ${TAPS} windows of ${WINDOW} characters`);
	expect(retained).toBeLessThan(TAPS * WINDOW * 3);
}

test("a tap handed a window of a large string keeps the window, not the string", () => {
	checkShortWindows("append");
});

test("a tool result whose text is a window of a large string keeps the window, not the string", () => {
	checkShortWindows("tool result");
});

test("a tool result far below the length that is cut down keeps only its own characters", () => {
	const short = 1000;
	const line = "\n» bash run 0\n\n".length;
	const hold = () =>
		Array.from({ length: TAPS }, (_, index) => {
			const tap = new TextTap("tools", "tools");
			const text = flatSource(index, SOURCE, short).slice(-short);
			appendToolResult(tap, { tool: "bash", intent: `run ${index}`, text, isError: false });
			return tap;
		});
	const before = used();
	const taps = hold();
	const retained = used() - before;
	expect(taps.map(tap => tap.read(0).text.length)).toEqual(Array(TAPS).fill(short + line));
	// The reading is too small to tell from noise on its own, so the same reading has to see the sources
	// themselves: a heap reading blind to 4 Mi strings would report any code as clean here.
	const sources = Array.from({ length: TAPS }, (_, index) => flatSource(index, SOURCE, short));
	const visible = used() - before - retained;
	expect(sources.length, `UNKNOWN: the heap reading missed ${TAPS} sources of ${SOURCE} characters`).toBe(TAPS);
	expect(visible, `UNKNOWN: the heap reading missed ${TAPS} sources of ${SOURCE} characters`).toBeGreaterThan(
		TAPS * SOURCE,
	);
	console.log(`tap ownership: ${TAPS} results of ${short} characters retained ${retained} B`);
	expect(retained).toBeLessThan(SOURCE / 4);
});

test("a read keeps only the window it returned once the tap is gone", () => {
	const hold = () =>
		Array.from({ length: TAPS }, (_, index) => {
			const tap = new TextTap("tools", "tools", SOURCE);
			tap.append(flatSource(index, SOURCE, WINDOW));
			return tap.read(SOURCE - WINDOW);
		});
	const before = used();
	const chunks = hold();
	const retained = used() - before;
	expect(chunks.map(chunk => chunk.text.length)).toEqual(Array(TAPS).fill(WINDOW));
	expect(retained, `UNKNOWN: the heap reading missed the returned windows (${retained} B)`).toBeGreaterThan(
		(TAPS * WINDOW) / 2,
	);
	console.log(`tap ownership: reads retained ${retained} B for ${TAPS} windows of ${WINDOW} characters`);
	expect(retained).toBeLessThan(TAPS * WINDOW * 3);
});

test("a long tool result releases the output it was cut from before any trim", () => {
	const hold = () =>
		Array.from({ length: TAPS }, (_, index) => {
			const tap = new TextTap("tools", "tools");
			appendToolResult(tap, { tool: "read", text: flatSource(index, SOURCE, TOOL_TAIL), isError: false });
			return tap;
		});
	const before = used();
	const taps = hold();
	const retained = used() - before;
	expect(taps.map(tap => tap.read(0).end)).toEqual(Array(TAPS).fill(TOOL_TAIL + "\n» read\n\n".length));
	expect(retained, `UNKNOWN: the heap reading missed the kept tails (${retained} B)`).toBeGreaterThan(
		(TAPS * TOOL_TAIL) / 2,
	);
	console.log(`tap ownership: tool tails retained ${retained} B for ${TAPS} tails of ${TOOL_TAIL} characters`);
	expect(retained).toBeLessThan(TAPS * TOOL_TAIL * 3);
});

test("owned characters hold every code unit, lone surrogates and separators included", () => {
	const original = "\ud800\u2028\udc00\u2029\u00e9\u4e2d\ud83d\ude00";
	const units = (text: string) => Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));
	expect(units(ownCharacters(original))).toEqual([0xd800, 0x2028, 0xdc00, 0x2029, 0xe9, 0x4e2d, 0xd83d, 0xde00]);
	// The idiom this replaced: a UTF-8 round trip turns the lone surrogates into U+FFFD.
	expect(units(Buffer.from(original, "utf8").toString("utf8"))).not.toEqual(units(original));
	const tap = new TextTap("tools", "tools", 64);
	tap.append(`${"x".repeat(256)}${original}`);
	expect(units(tap.read(tap.read(0).end - original.length).text)).toEqual(units(original));
});
