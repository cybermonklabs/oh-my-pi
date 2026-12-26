/**
 * Probes for `#setActivePath` on the signed tree: what the mark reads when the stat it
 * takes the size from fails, and when the file behind the name changes between that read and the
 * append descriptor being opened. Each row asserts that its injection really ran, so none can pass
 * because nothing moved.
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RotatingFileSink } from "../src/logger/rotating-file";

let dir = "";
let elsewhere = "";

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-setactive-"));
	elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "probe-setactive-away-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(elsewhere, { recursive: true, force: true });
});

function sinkIn(maxBytes: number): RotatingFileSink {
	return new RotatingFileSink({
		directory: dir,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes,
		maxFiles: 5,
	});
}

function localDayKey(): string {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function linesIn(): string[] {
	return fs
		.readdirSync(dir)
		.sort()
		.flatMap(name => fs.readFileSync(path.join(dir, name), "utf8").split(os.EOL))
		.filter(line => line.length > 0);
}

test("a stat that fails for a reason other than ENOENT reads as an empty file", () => {
	// `#setActivePath` takes the size by NAME and treats every failure as "no file of that name
	// yet". An EIO, an EMFILE or a directory whose permissions changed says nothing of the sort.
	const active = path.join(dir, `omp.${localDayKey()}.1.log`);
	fs.writeFileSync(active, "an-earlier-process-unfinished-line");

	const realStatSync = fs.statSync as unknown as (...args: never[]) => fs.Stats;
	let refused = false;
	const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((...args: unknown[]): fs.Stats => {
		if (args[0] === active && !refused) {
			refused = true;
			throw Object.assign(new Error("EIO: i/o error, stat"), { code: "EIO" });
		}
		return realStatSync(...(args as never[]));
	}) as unknown as typeof fs.statSync);
	let answer: string;
	try {
		answer = sinkIn(1_000_000).write("first", true);
	} finally {
		statSpy.mockRestore();
	}

	expect(refused).toBe(true);
	expect({ answer, lines: linesIn() }).toEqual({
		answer: "written",
		lines: ["an-earlier-process-unfinished-line", "first"],
	});
});

test("a file put behind the name after the mark is read takes the next record", () => {
	// The mark is read from the NAME in `#setActivePath`; the descriptor the records go to is
	// opened later, in `flush`. Between them the name can come to hold another file.
	const active = path.join(dir, `omp.${localDayKey()}.1.log`);
	const sink = sinkIn(1_000_000);

	let swapped = false;
	const realOpenSync = fs.openSync as unknown as (...args: never[]) => number;
	const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((...args: unknown[]): number => {
		// The sink's own append descriptor: numeric flags, not "r".
		if (args[0] === active && typeof args[1] === "number" && !swapped) {
			swapped = true;
			fs.writeFileSync(active, "another-writers-unfinished-line");
		}
		return realOpenSync(...(args as never[]));
	}) as unknown as typeof fs.openSync);
	let answer: string;
	try {
		answer = sink.write("first", true);
	} finally {
		openSpy.mockRestore();
	}

	expect(swapped).toBe(true);
	expect({ answer, lines: linesIn() }).toEqual({
		answer: "written",
		lines: ["another-writers-unfinished-line", "first"],
	});
});
