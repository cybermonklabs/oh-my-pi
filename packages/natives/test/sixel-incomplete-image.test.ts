/**
 * `encodeSixel` and `encodeSixelAsync` refuse a JPEG whose image needs scan data the file does not
 * hold, or whose scan data does not decode, and an uncompressed BMP whose pixel data stops short or
 * starts past its end.
 * The decoders fill the gap and return success (a JPEG decodes zero bits in place of the missing
 * data, a BMP leaves the missing rows transparent), so a cut-off file was shown as if it were the
 * picture, with no trace.
 *
 * Fixtures: 64x48 RGB gradients that Pillow 13.0.0 wrote: JPEG (libjpeg-turbo) baseline 4:2:0,
 * progressive, and baseline with a restart marker after every MCU row; a 24-bit bottom-up BMP.
 * `progressive-restart.jpg`: 100x100 grayscale, pixel (7x + 17y) mod 256, that Pillow 13.0.0 wrote
 * progressive, quality 50, with a restart marker every two blocks. `app15-between-scans.jpg` is a
 * 32x8 baseline JPEG assembled marker by marker, one scan per component, with an APP15 segment
 * right after its first scan.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { encodeSixel, encodeSixelAsync } from "@oh-my-pi/pi-natives";

const FIXTURES = path.join(import.meta.dir, "fixtures", "sixel");
const WIDTH = 64;
const HEIGHT = 48;
const BACKGROUND = 0x000000;
const INCOMPLETE = /^Failed to decode image: the JPEG data is incomplete or corrupt: /;
const SHORT_BMP = /^Failed to decode image: the BMP data is incomplete: it holds 4608 of the 9216 pixel bytes/;
const BMP_PAST_END = /^Failed to decode image: the BMP data is incomplete: its pixels start at byte 9270, past its end at byte 9270/;
const BMP_IN_HEADERS = /^Failed to decode image: the BMP data is corrupt: its pixel offset 26 points into its headers, which end at byte 54/;

function fixture(name: string): Uint8Array {
	return new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
}

/** Offset of the first entropy-coded byte of each scan (after each SOS segment). */
function scanData(jpeg: Uint8Array): number[] {
	const starts: number[] = [];
	// Entropy-coded data stuffs every 0xFF data byte as FF 00, so FF DA is always a marker.
	for (let at = 2; at + 3 < jpeg.length; at++) {
		if (jpeg[at] === 0xff && jpeg[at + 1] === 0xda) {
			starts.push(at + 2 + ((jpeg[at + 2]! << 8) | jpeg[at + 3]!));
		}
	}
	if (starts.length === 0) throw new Error("fixture has no scan");
	return starts;
}

/** Offsets of the markers that end scan data: each restart marker, and the marker after each scan. */
function scanEnds(jpeg: Uint8Array): number[] {
	const ends: number[] = [];
	for (const start of scanData(jpeg)) {
		for (let at = start; at + 1 < jpeg.length; at++) {
			const next = jpeg[at + 1]!;
			if (jpeg[at] !== 0xff || next === 0x00 || next === 0xff) continue;
			ends.push(at);
			if (next < 0xd0 || next > 0xd7) break;
		}
	}
	return ends;
}

/** `jpeg` without the bytes from `from` up to `to`. */
function without(jpeg: Uint8Array, from: number, to: number): Uint8Array {
	return new Uint8Array([...jpeg.subarray(0, from), ...jpeg.subarray(to)]);
}

function withEndMarker(bytes: Uint8Array): Uint8Array {
	return new Uint8Array([...bytes, 0xff, 0xd9]);
}

/** `jpeg` without its first APP15 segment. */
function withoutApp15(jpeg: Uint8Array): Uint8Array {
	for (let at = 2; at + 3 < jpeg.length; at++) {
		if (jpeg[at] === 0xff && jpeg[at + 1] === 0xef) {
			return without(jpeg, at, at + 2 + ((jpeg[at + 2]! << 8) | jpeg[at + 3]!));
		}
	}
	throw new Error("fixture has no APP15 segment");
}

function corrupted(jpeg: Uint8Array, from: number, count: number): Uint8Array {
	const bytes = jpeg.slice();
	for (let at = from; at < from + count; at++) bytes[at] = bytes[at] === 0xff ? 0xfe : 0xff;
	return bytes;
}

const baseline = fixture("baseline.jpg");
const progressive = fixture("progressive.jpg");
const restart = fixture("restart.jpg");
const comment = new Uint8Array([0xff, 0xfe, 0x00, 0x06, 0x6e, 0x6f, 0x74, 0x65]);

/** `bytes`, then a comment segment and an end-of-image marker. */
function withCommentAndEndMarker(bytes: Uint8Array): Uint8Array {
	return withEndMarker(new Uint8Array([...bytes, ...comment]));
}

const whole: [string, Uint8Array][] = [
	["baseline", baseline],
	["progressive", progressive],
	["restart markers", restart],
	["baseline with only its end-of-image marker missing", baseline.subarray(0, baseline.length - 2)],
	["baseline with bytes after its end-of-image marker", new Uint8Array([...baseline, ...new Uint8Array(64)])],
	["baseline with a comment before its end-of-image marker", withCommentAndEndMarker(baseline.subarray(0, -2))],
	["progressive with a restart marker every two blocks", fixture("progressive-restart.jpg")],
];

const baselineHalf = Math.floor((scanData(baseline)[0]! + baseline.length) / 2);
const restartMarkers = scanEnds(restart);
const lastScan = scanData(progressive).at(-1)!;

const incomplete: [string, Uint8Array][] = [
	["baseline cut 40 bytes into its scan", baseline.subarray(0, scanData(baseline)[0]! + 40)],
	["baseline cut halfway through its scan", baseline.subarray(0, baselineHalf)],
	[
		"restart markers cut halfway through the scan",
		restart.subarray(0, Math.floor((scanData(restart)[0]! + restart.length) / 2)),
	],
	["progressive cut 30 bytes into its last scan", progressive.subarray(0, scanData(progressive).at(-1)! + 30)],
	["baseline with 30 corrupt bytes in its scan", corrupted(baseline, scanData(baseline)[0]! + 30, 30)],
	// Strict decoding alone takes these: the data stops short in the last row of blocks, or at a marker.
	[
		"baseline without the last 16 bytes of its scan data and its end-of-image marker",
		baseline.subarray(0, baseline.length - 18),
	],
	[
		"baseline cut halfway through its scan and closed with an end-of-image marker",
		withEndMarker(baseline.subarray(0, baselineHalf)),
	],
	[
		"baseline cut halfway through its scan, then a comment and an end-of-image marker",
		withCommentAndEndMarker(baseline.subarray(0, baselineHalf)),
	],
	[
		"restart markers with the second half of an interval taken out before its restart marker",
		without(restart, Math.floor((restartMarkers[0]! + 2 + restartMarkers[1]!) / 2), restartMarkers[1]!),
	],
	// The data after the lost restart marker reads as the rest of the interval before it.
	[
		"restart markers with the end of an interval and its restart marker taken out",
		without(restart, restartMarkers[1]! - 20, restartMarkers[1]! + 2),
	],
	[
		"restart markers with an interval and its restart marker taken out",
		without(restart, restartMarkers[0]! + 2, restartMarkers[1]! + 2),
	],
	[
		"progressive with the second half of its last scan taken out before its end-of-image marker",
		without(progressive, Math.floor((lastScan + progressive.length - 2) / 2), progressive.length - 2),
	],
];

describe("encodeSixel on a JPEG", () => {
	for (const [name, jpeg] of whole) {
		test(`control: ${name} encodes, on the JS thread and off it`, async () => {
			const sequence = encodeSixel(jpeg, WIDTH, HEIGHT, BACKGROUND);
			expect(sequence.startsWith("\x1bP")).toBe(true);
			expect(sequence.endsWith("\x1b\\")).toBe(true);
			expect(await encodeSixelAsync(jpeg, WIDTH, HEIGHT, BACKGROUND)).toBe(sequence);
		});
	}

	test("a baseline JPEG with an APP15 segment right after its first scan encodes as the same image without it", async () => {
		const jpeg = fixture("app15-between-scans.jpg");
		const sequence = encodeSixel(jpeg, 32, 8, BACKGROUND);
		expect(sequence).toBe(encodeSixel(withoutApp15(jpeg), 32, 8, BACKGROUND));
		expect(await encodeSixelAsync(jpeg, 32, 8, BACKGROUND)).toBe(sequence);
	});

	for (const [name, jpeg] of incomplete) {
		test(`${name}: encodeSixel throws instead of encoding past the break`, () => {
			expect(() => encodeSixel(jpeg, WIDTH, HEIGHT, BACKGROUND)).toThrow(INCOMPLETE);
		});

		test(`${name}: encodeSixelAsync rejects instead of encoding past the break`, async () => {
			await expect(encodeSixelAsync(jpeg, WIDTH, HEIGHT, BACKGROUND)).rejects.toThrow(INCOMPLETE);
		});
	}
});

describe("encodeSixel on a BMP", () => {
	const bitmap = fixture("bitmap.bmp");
	const half = bitmap.subarray(0, 54 + 4608);

	/** `bmp` with the pixel offset of its file header set to `offset`. */
	function withPixelOffset(bmp: Uint8Array, offset: number): Uint8Array {
		const copy = bmp.slice();
		new DataView(copy.buffer).setUint32(10, offset, true);
		return copy;
	}

	/** `bitmap` with 9216 zero bytes between its headers and its pixels, its header set to match. */
	const gapped = (() => {
		const bytes = new Uint8Array(bitmap.length + 9216);
		bytes.set(bitmap.subarray(0, 54));
		bytes.set(bitmap.subarray(54), 54 + 9216);
		const view = new DataView(bytes.buffer);
		view.setUint32(2, bytes.length, true);
		view.setUint32(10, 54 + 9216, true);
		return bytes;
	})();

	/** A 1x1 24-bit bitmap: its file and info headers, then one pixel and its row padding. */
	const onePixel = (() => {
		const bytes = new Uint8Array(58);
		const view = new DataView(bytes.buffer);
		bytes.set([0x42, 0x4d]);
		view.setUint32(2, bytes.length, true);
		view.setUint32(10, 54, true);
		view.setUint32(14, 40, true);
		view.setInt32(18, 1, true);
		view.setInt32(22, 1, true);
		view.setUint16(26, 1, true);
		view.setUint16(28, 24, true);
		view.setUint32(34, 4, true);
		bytes.set([0x40, 0x80, 0xc0], 54);
		return bytes;
	})();

	test("control: the whole bitmap encodes, on the JS thread and off it", async () => {
		const sequence = encodeSixel(bitmap, WIDTH, HEIGHT, BACKGROUND);
		expect(sequence.startsWith("\x1bP")).toBe(true);
		expect(await encodeSixelAsync(bitmap, WIDTH, HEIGHT, BACKGROUND)).toBe(sequence);
	});

	test("control: a whole bitmap with a gap before its pixels encodes as the bitmap", () => {
		expect(encodeSixel(gapped, WIDTH, HEIGHT, BACKGROUND)).toBe(encodeSixel(bitmap, WIDTH, HEIGHT, BACKGROUND));
	});

	test("control: a whole 1x1 bitmap encodes, on the JS thread and off it", async () => {
		const sequence = encodeSixel(onePixel, 1, 1, BACKGROUND);
		expect(sequence.startsWith("\x1bP")).toBe(true);
		expect(await encodeSixelAsync(onePixel, 1, 1, BACKGROUND)).toBe(sequence);
	});

	test("1x1 bitmap cut to its headers, its pixel offset inside its info header: encodeSixel throws instead of reading header bytes as the pixel", async () => {
		const cut = withPixelOffset(onePixel.subarray(0, 54), 26);
		expect(() => encodeSixel(cut, 1, 1, BACKGROUND)).toThrow(BMP_IN_HEADERS);
		await expect(encodeSixelAsync(cut, 1, 1, BACKGROUND)).rejects.toThrow(BMP_IN_HEADERS);
	});

	test("bitmap whose pixel offset points past its end: encodeSixel throws instead of reading the bytes after its headers", async () => {
		const pastEnd = withPixelOffset(bitmap, bitmap.length);
		expect(() => encodeSixel(pastEnd, WIDTH, HEIGHT, BACKGROUND)).toThrow(BMP_PAST_END);
		await expect(encodeSixelAsync(pastEnd, WIDTH, HEIGHT, BACKGROUND)).rejects.toThrow(BMP_PAST_END);
	});

	test("bitmap with a gap before its pixels, cut before them: encodeSixel throws instead of reading the gap", async () => {
		const cut = gapped.subarray(0, 54 + 9216);
		expect(() => encodeSixel(cut, WIDTH, HEIGHT, BACKGROUND)).toThrow(BMP_PAST_END);
		await expect(encodeSixelAsync(cut, WIDTH, HEIGHT, BACKGROUND)).rejects.toThrow(BMP_PAST_END);
	});

	test("bitmap cut after half its rows: encodeSixel throws instead of leaving rows empty", async () => {
		expect(() => encodeSixel(half, WIDTH, HEIGHT, BACKGROUND)).toThrow(SHORT_BMP);
		await expect(encodeSixelAsync(half, WIDTH, HEIGHT, BACKGROUND)).rejects.toThrow(SHORT_BMP);
	});

	test("bitmap cut after half its rows, its pixel offset 0: encodeSixel throws", async () => {
		// The decoder then reads the pixels right after the headers, so half the rows are missing.
		const cut = withPixelOffset(half, 0);
		expect(() => encodeSixel(cut, WIDTH, HEIGHT, BACKGROUND)).toThrow(SHORT_BMP);
		await expect(encodeSixelAsync(cut, WIDTH, HEIGHT, BACKGROUND)).rejects.toThrow(SHORT_BMP);
	});
});
