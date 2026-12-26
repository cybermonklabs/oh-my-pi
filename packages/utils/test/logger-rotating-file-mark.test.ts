/**
 * Probes for the mid-record mark (`#markFromFileEnd`): every uncertainty must set it.
 *
 * Each row asserts the injected fault really ran, so a probe that silently skipped the call under
 * test cannot pass for the wrong reason.
 */
import { afterEach, beforeEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RotatingFileSink } from "../src/logger/rotating-file";

let dir = "";
let elsewhere = "";

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-mark-"));
	elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "probe-away-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(elsewhere, { recursive: true, force: true });
});

function sinkIn(directory: string, maxBytes: number): RotatingFileSink {
	return new RotatingFileSink({
		directory,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes,
		maxFiles: 5,
	});
}

function filesIn(directory: string): Array<[string, string]> {
	return fs
		.readdirSync(directory)
		.sort()
		.map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")] as [string, string]);
}

function linesIn(directory: string): string[] {
	return filesIn(directory).flatMap(([, text]) => text.split(os.EOL).filter(line => line.length > 0));
}

/** Put a non-empty replacement, ending as `ending` says, under the sink's active pathname. */
function replaceActive(sink: RotatingFileSink, body: string): string {
	const [[name]] = filesIn(dir);
	const active = path.join(dir, name ?? "");
	fs.renameSync(active, path.join(elsewhere, "archived.log"));
	fs.writeFileSync(active, body);
	return active;
}

test("CONTROL: the probe harness sees a glued line when the mark is not set", () => {
	// The instrument, shown failing on purpose: a replacement that ENDS WHOLE owes no separator,
	// so the sink's next record is appended with none. This is the exact shape every row below
	// asserts the ABSENCE of, so a row that passes cannot be passing because the harness is blind.
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");
	replaceActive(sink, `another-writers-whole-line${os.EOL}`);

	expect(sink.write("second", true)).toBe("written");
	expect(linesIn(dir)).toEqual(["another-writers-whole-line", "second"]);
});

test("a short last-byte read sets the mark", () => {
	// `readSync` answering 0 says nothing about how the file ends. Taking it as "ends whole"
	// glues this sink's record onto whatever is there.
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");
	replaceActive(sink, "another-writers-unfinished-line");

	const realReadSync = fs.readSync as unknown as (...args: never[]) => number;
	let shortened = false;
	const readSpy = spyOn(fs, "readSync").mockImplementation(((...args: unknown[]): number => {
		// Only the one-byte last-byte probe; everything else is the real call.
		if (args[4] !== undefined && args[3] === 1) {
			shortened = true;
			return 0;
		}
		return realReadSync(...(args as never[]));
	}) as unknown as typeof fs.readSync);
	try {
		expect(sink.write("second", true)).toBe("written");
	} finally {
		readSpy.mockRestore();
	}

	expect(shortened).toBe(true);
	expect(linesIn(dir)).toEqual(["another-writers-unfinished-line", "second"]);
});

test("a size that cannot be read sets the mark", () => {
	// `#reopenOnPath` measures the replacement through the descriptor it just opened. A reading
	// it could not take says nothing about how that file ends.
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");
	replaceActive(sink, "another-writers-unfinished-line");

	const realFstatSync = fs.fstatSync as unknown as (...args: never[]) => fs.Stats;
	let calls = 0;
	let refused = false;
	const fstatSpy = spyOn(fs, "fstatSync").mockImplementation(((...args: unknown[]): fs.Stats => {
		calls++;
		// WHICH `fstat` THIS ROW IS ABOUT: the size `#reopenOnPath` takes, and no other. On this
		// write, 1 is `#holdsPath`'s reading of the held descriptor, the mismatch that sends the
		// flush to the reopen; 2 is `#openFd`'s check that the descriptor it just opened is a
		// regular file; 3 is the size. Injecting into 2 would test the open's refusal instead,
		// and this row would then pass with the size path broken — which is what it exists to
		// catch, and what a mutation of the size path showed it doing.
		if (calls === 3) {
			refused = true;
			throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" });
		}
		return realFstatSync(...(args as never[]));
	}) as unknown as typeof fs.fstatSync);
	try {
		sink.write("second", true);
	} finally {
		fstatSpy.mockRestore();
	}

	expect(refused).toBe(true);
	expect(linesIn(dir)).toEqual(["another-writers-unfinished-line", "second"]);
});

test("a last byte read from a file the held descriptor is not sets the mark", () => {
	// The size is the held descriptor's; the last byte is read through a fresh open OF THE NAME,
	// and the name can be re-pointed between the two. A byte from another file says nothing
	// about the file this sink will write into.
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");
	replaceActive(sink, "another-writers-unfinished-line");

	// The reader's inode, reported as one the held descriptor does not hold.
	const realFstatSync = fs.fstatSync as unknown as (...args: never[]) => fs.Stats;
	let calls = 0;
	let diverged = false;
	const fstatSpy = spyOn(fs, "fstatSync").mockImplementation(((...args: unknown[]): fs.Stats => {
		calls++;
		const stats = realFstatSync(...(args as never[]));
		// Call 1: the mismatch reading. Call 2: the size in `#reopenOnPath`. Call 3: the reader
		// opened on the NAME inside `#markFromFileEnd`.
		if (calls === 3) {
			diverged = true;
			return Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as fs.Stats, stats, {
				ino: stats.ino + 1,
			});
		}
		return stats;
	}) as unknown as typeof fs.fstatSync);
	try {
		sink.write("second", true);
	} finally {
		fstatSpy.mockRestore();
	}

	expect(diverged).toBe(true);
	expect(linesIn(dir)).toEqual(["another-writers-unfinished-line", "second"]);
});

test("a name chosen for a file another writer left unfinished does not take the next record", () => {
	// `#setActivePath` chooses a name and reads how the file behind it ends. This sink never
	// wrote to that file: an earlier process of the same pid-suffixed name, or another writer,
	// did, and whoever did decided how it ends.
	fs.writeFileSync(path.join(dir, `omp.${localDayKey()}.1.log`), "an-earlier-process-unfinished-line");
	const sink = sinkIn(dir, 1_000_000);

	expect(sink.write("first", true)).toBe("written");
	expect(linesIn(dir)).toEqual(["an-earlier-process-unfinished-line", "first"]);
});

/** The day key the sink builds its filename from, as `localDay` does. */
function localDayKey(): string {
	const now = new Date();
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}
