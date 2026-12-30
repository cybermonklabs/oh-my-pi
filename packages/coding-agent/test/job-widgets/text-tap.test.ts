import { heapStats } from "bun:jsc";
import { describe, expect, it } from "bun:test";
import { TextTap } from "@oh-my-pi/pi-coding-agent/job-widgets/text-tap";

/** Window of the taps built here: small, so a tap that keeps only its window is far below what it was handed. */
const CAPACITY = 64 * 1024;
/** Characters handed to each tap in one append: 64 windows of them. */
const HANDED = 4 * 1024 * 1024;
const TAPS = 4;

/** Heap bytes the process holds in string text, read once the collector has nothing left to take. */
function settledStringBytes(): number {
	for (let i = 0; i < 6; i++) Bun.gc(true);
	return heapStats().extraMemorySize;
}

/** `TAPS` taps, each handed {@link HANDED} characters it must trim down to its window. */
function fillTaps(): TextTap[] {
	const taps: TextTap[] = [];
	for (let tap = 0; tap < TAPS; tap++) {
		const sink = new TextTap("tools", "tool calls", CAPACITY);
		// One append the tap has to cut: the text it was handed stays reachable only through the tap.
		sink.append(`${tap}:`.padEnd(HANDED, "x"));
		taps.push(sink);
	}
	return taps;
}

describe("TextTap", () => {
	it("keeps its window, not the text it was handed", () => {
		const before = settledStringBytes();
		const taps = fillTaps();
		const held = settledStringBytes() - before;

		// The reading sees the windows themselves: without this a reading of nothing — a collector that took
		// the taps, a build whose heapStats reports no string text — would pass as a tap that holds nothing.
		expect(taps.length).toBe(TAPS);
		expect(held).toBeGreaterThan((TAPS * CAPACITY) / 2);
		// Two capacities per tap leaves room for the trim batch and the test's own strings; the text the taps
		// were handed is 64 capacities each.
		expect(held).toBeLessThan(TAPS * CAPACITY * 2);
	});

	it("gives back the characters it was given, lone surrogates and all", () => {
		const lone = String.fromCharCode(0xd83d);
		const source = `${"x".repeat(200)}${lone}é中😀${"y".repeat(10)}`;
		const tap = new TextTap("tools", "tool calls", 64);
		for (let at = 0; at < source.length; at += 16) tap.append(source.slice(at, at + 16));

		const whole = tap.read(0);
		expect(whole.text).toBe(source.slice(whole.start));
		// A strict subview of the window: the read copies it, and the copy must keep every character.
		const tail = tap.read(whole.start + 3);
		expect(tail.start).toBe(whole.start + 3);
		expect(tail.text).toBe(source.slice(whole.start + 3));
		expect(tail.text.includes(lone)).toBe(true);
	});

	it("forget() drops the retained text and goes on counting offsets", () => {
		const tap = new TextTap("tools", "tool calls", 1024);
		tap.append("abcdef");
		expect(tap.read(0)).toEqual({ start: 0, end: 6, text: "abcdef", open: true });

		tap.forget();
		expect(tap.read(0)).toEqual({ start: 6, end: 6, text: "", open: true });

		tap.append("ghi");
		expect(tap.read(0)).toEqual({ start: 6, end: 9, text: "ghi", open: true });

		tap.close();
		tap.forget();
		expect(tap.read(0)).toEqual({ start: 9, end: 9, text: "", open: false });
	});

	it("forget() lets go of the window's bytes", () => {
		const before = settledStringBytes();
		const taps = fillTaps();
		const withWindows = settledStringBytes() - before;
		for (const tap of taps) {
			tap.close();
			tap.forget();
		}
		const forgotten = settledStringBytes() - before;

		// Control for the same reading: the windows were visible before the forget, so the drop below is a
		// measurement of the forget and not of an instrument that reads nothing.
		expect(withWindows).toBeGreaterThan((TAPS * CAPACITY) / 2);
		expect(forgotten).toBeLessThan((TAPS * CAPACITY) / 4);
		expect(taps.length).toBe(TAPS);
	});
});
