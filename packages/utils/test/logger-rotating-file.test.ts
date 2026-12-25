/**
 * What {@link RotatingFileSink} answers about a record, against the file a reader will open.
 *
 * `written` says the whole record was appended to the descriptor the active pathname named
 * around the write, and no more than that: a caller that needs to know a reader will find the
 * record reads it back (`logger.activeLogPath()`). What these rows hold the sink to is the part
 * it can be held to — that it does not report a record whole when it wrote half of one, that it
 * keeps the next record out of a broken line, that it counts the bytes it writes into a file it
 * reopened, and that it writes nothing twice when it cannot tell which file a name holds.
 *
 * The cases: a record left half in the file, where the repair that keeps the next record on a
 * line of its own must survive a recovery write that takes nothing; a file replaced under the
 * active pathname, where the bytes this sink wrote before the replacement are the ones its size
 * count must keep, and where another writer's unfinished last line is one this sink must not
 * write into; and a name whose file this sink cannot identify, which it may not answer for
 * twice.
 *
 * The first row asserts that each write it injects really ran, because a probe that silently
 * skips the call under test passes for the wrong reason; the rows that move a file under the
 * sink inject no write and read the files themselves instead.
 */
import { afterEach, beforeEach, expect, type Mock, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localDay } from "../src/dirs";
import { RotatingFileSink } from "../src/logger/rotating-file";

let dir = "";
let elsewhere = "";
let writeSpy: Mock<typeof fs.writeSync>;
let realWriteSync: (...args: never[]) => number;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rotating-file-"));
	elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rotating-away-"));
	realWriteSync = fs.writeSync as unknown as (...args: never[]) => number;
	writeSpy = spyOn(fs, "writeSync");
});

afterEach(() => {
	writeSpy.mockRestore();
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

/** The files this sink made, oldest name first, with their text. */
function filesIn(directory: string): Array<[string, string]> {
	return fs
		.readdirSync(directory)
		.sort()
		.map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")]);
}

/** Every line of every file, blank lines dropped: what a reader of this log parses. */
function linesIn(directory: string): string[] {
	return filesIn(directory).flatMap(([, text]) => text.split(os.EOL).filter(line => line.length > 0));
}

test("keeps the repair owed when a recovery write takes nothing", () => {
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");

	// Twelve bytes of the next record land and the call throws: the file ends mid-record.
	let halved = false;
	writeSpy.mockImplementationOnce(((fd: number, data: Buffer) => {
		halved = true;
		realWriteSync(...([fd, data.subarray(0, 12)] as never[]));
		throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
	}) as unknown as typeof fs.writeSync);
	expect(() => sink.write("second-record-that-is-cut", true)).toThrow();

	// The first recovery write takes nothing at all: it repaired nothing, so the file still ends
	// mid-record and the record after it is still owed its own line.
	let refused = false;
	writeSpy.mockImplementationOnce((() => {
		refused = true;
		return 0;
	}) as unknown as typeof fs.writeSync);
	expect(sink.write("third", true)).toBe("failed");

	// The next recovery write completes.
	expect(sink.write("fourth", true)).toBe("written");

	// Both injected calls really ran: a row that skipped one would pass without testing anything.
	expect({ halved, refused }).toEqual({ halved: true, refused: true });
	// `fourth` is a line of its own, not a tail on the broken one.
	expect(linesIn(dir)).toContain("fourth");
});

test("counts the bytes it writes into a file it reopened under the active name", () => {
	// Eleven bytes a record, with eleven to spare: the file rotates on the write after the one
	// that passes the limit.
	const sink = sinkIn(dir, 15);
	expect(sink.write("0123456789", true)).toBe("written");
	const [[name]] = filesIn(dir);
	const active = path.join(dir, name ?? "");

	// Another process takes that name away and leaves a fresh file there.
	fs.renameSync(active, path.join(elsewhere, "archived.log"));
	fs.writeFileSync(active, "");

	// This write reopens on the name: its bytes are in the replacement and must be counted there.
	expect(sink.write("abcdefghij", true)).toBe("written");
	expect(sink.write("klmnopqrst", true)).toBe("written");
	expect(sink.write("uvwxyzabcd", true)).toBe("written");

	// 33 bytes went into a file limited to 15, so the sink rotated instead of growing it.
	expect(filesIn(dir).length).toBeGreaterThan(1);
	expect(linesIn(dir)).toEqual(["abcdefghij", "klmnopqrst", "uvwxyzabcd"]);
});

test("writes nothing twice when it cannot tell which file the name holds", () => {
	// A `stat` can fail for reasons that say nothing about which file the name holds — no
	// descriptors left, an I/O fault, a directory whose permissions changed. Reading that as "a
	// different file" makes the sink write a record it already wrote again, into the very file a
	// reader opens: one death, two lines, and a count of lost runs that is wrong in the other
	// direction. Nothing here renames anything.
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");

	const realStatSync = fs.statSync as unknown as (...args: unknown[]) => fs.Stats;
	let refusedStat = false;
	const statSpy = spyOn(fs, "statSync").mockImplementation(((...args: unknown[]) => {
		if (!refusedStat) {
			refusedStat = true;
			throw Object.assign(new Error("EMFILE: too many open files, stat"), { code: "EMFILE" });
		}
		return realStatSync(...args);
	}) as unknown as typeof fs.statSync);
	try {
		// The record is in the file the name holds, but nothing here could establish that.
		expect(sink.write("second", true)).toBe("unknown");
	} finally {
		statSpy.mockRestore();
	}

	expect(refusedStat).toBe(true);
	expect(linesIn(dir)).toEqual(["first", "second"]);
});

test("starts a line of its own in a file another writer left unfinished", () => {
	// Reopening on a name puts this sink in a file somebody else wrote, and whoever wrote it
	// decided how it ends. A last line left unfinished there takes this sink's next record into
	// itself, and the two are then one line that parses as neither.
	const sink = sinkIn(dir, 1_000_000);
	expect(sink.write("first", true)).toBe("written");
	const [[name]] = filesIn(dir);
	const active = path.join(dir, name ?? "");

	// The replacement is not empty, and does not end in a line terminator.
	fs.renameSync(active, path.join(elsewhere, "archived.log"));
	fs.writeFileSync(active, "another-writers-unfinished-line");

	expect(sink.write("second", true)).toBe("written");
	expect(linesIn(dir)).toEqual(["another-writers-unfinished-line", "second"]);
});

test("starts a line of its own in a file its first append inherits unfinished", () => {
	// The first append is where a file another writer left behind is inherited, and nothing this
	// sink read before opening it describes that file: the name can hold something else by then.
	const sink = sinkIn(dir, 1_000_000);
	const active = path.join(dir, `omp.${localDay(new Date())}.1.log`);
	fs.writeFileSync(active, "existing-prefix");

	expect(sink.write("new-record", true)).toBe("written");
	expect(linesIn(dir)).toEqual(["existing-prefix", "new-record"]);
});

test("starts a line of its own when the size it read before opening could not be taken", () => {
	// A `stat` that fails says nothing about the file, least of all that it is empty; taken as
	// empty, the first append writes into whatever last line is there.
	const sink = sinkIn(dir, 1_000_000);
	const active = path.join(dir, `omp.${localDay(new Date())}.1.log`);
	fs.writeFileSync(active, "existing-prefix");

	const realStatSync = fs.statSync as unknown as (...args: unknown[]) => fs.Stats;
	let refusedStat = false;
	const statSpy = spyOn(fs, "statSync").mockImplementation(((...args: unknown[]) => {
		if (!refusedStat) {
			refusedStat = true;
			throw Object.assign(new Error("EIO: i/o error, stat"), { code: "EIO" });
		}
		return realStatSync(...args);
	}) as unknown as typeof fs.statSync);
	try {
		expect(sink.write("new-record", true)).toBe("written");
	} finally {
		statSpy.mockRestore();
	}

	expect(refusedStat).toBe(true);
	expect(linesIn(dir)).toEqual(["existing-prefix", "new-record"]);
});
