/**
 * Probe for the dev/ino binding in `#markFromFileEnd`: the size is the HELD
 * descriptor's and the last byte is read through a fresh open OF THE NAME, so the two can be
 * different files. The row below makes them different on purpose, and the file this sink will
 * actually write into is the one that ends mid-line.
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RotatingFileSink } from "../src/logger/rotating-file";

let dir = "";
let elsewhere = "";

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-bind-"));
	elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "probe-bind-away-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(elsewhere, { recursive: true, force: true });
});

/**
 * Whether an `openSync` call is the mark's own READ open of `active`. The sink carries
 * `O_NONBLOCK` on both of its opens, so the flags arrive as a number rather than as `"r"`; a
 * read open is the one with neither write bit set.
 */
function isMarkReadOpen(target: unknown, flags: unknown, active: string): boolean {
	if (target !== active) return false;
	if (flags === "r") return true;
	return typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;
}

const UNFINISHED = "b-unfinished";

test("the name re-pointed between the size and the last byte sets the mark", () => {
	const sink = new RotatingFileSink({
		directory: dir,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes: 1_000_000,
		maxFiles: 5,
	});
	expect(sink.write("first", true)).toBe("written");
	const [name] = fs.readdirSync(dir).sort();
	const active = path.join(dir, name ?? "");
	const held = path.join(elsewhere, "b.log");

	// B, the file the name holds when this sink reopens on it and the one it writes into: it
	// ends MID-LINE.
	fs.renameSync(active, path.join(elsewhere, "a.log"));
	fs.writeFileSync(active, UNFINISHED);

	// C, the file the name holds by the time the last byte is read. It is LONGER than B and
	// carries a line terminator at exactly B's last offset, so the byte read there says "owes no
	// separator" about a file this sink is not writing into. Only the dev/ino binding can tell.
	const whole = `0123456789a${os.EOL}more-text${os.EOL}`;
	expect(whole.slice(UNFINISHED.length - 1, UNFINISHED.length)).toBe(os.EOL);
	expect(whole.length).toBeGreaterThan(UNFINISHED.length);

	let swapped = false;
	const realOpenSync = fs.openSync as unknown as (...args: never[]) => number;
	const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((...args: unknown[]): number => {
		if (isMarkReadOpen(args[0], args[1], active) && !swapped) {
			swapped = true;
			fs.renameSync(active, held);
			fs.writeFileSync(active, whole);
		}
		return realOpenSync(...(args as never[]));
	}) as unknown as typeof fs.openSync);
	try {
		sink.write("second", true);
	} finally {
		openSpy.mockRestore();
	}

	// The swap really happened, so the row cannot pass because nothing moved.
	expect({ swapped, c: fs.readFileSync(active, "utf8") }).toEqual({ swapped: true, c: whole });
	// B is where the record went, and it is not glued to the line B ended in.
	expect(
		fs
			.readFileSync(held, "utf8")
			.split(os.EOL)
			.filter(line => line.length > 0),
	).toEqual([UNFINISHED, "second"]);
});
