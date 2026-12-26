/**
 * Probe for the `ENOENT` the mark's own open can meet. "A name that holds no file ends
 * nowhere" is true only with nothing bound to that name, which no call site does: the name is
 * opened AFTER the append descriptor, so an ENOENT there means the name was taken away between
 * the two opens and says nothing about the file the descriptor writes — which may be one an
 * earlier process left unfinished.
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RotatingFileSink } from "../src/logger/rotating-file";

let dir = "";
let elsewhere = "";

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-enoent-"));
	elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "probe-enoent-away-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(elsewhere, { recursive: true, force: true });
});

function localDayKey(): string {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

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

const UNFINISHED = "an-earlier-process-unfinished-line";

test("a name taken away between the append open and the mark's open does not read as an empty file", () => {
	const active = path.join(dir, `omp.${localDayKey()}.1.log`);
	// The file the sink's append descriptor will inherit: it ends mid-line.
	fs.writeFileSync(active, UNFINISHED);
	const moved = path.join(elsewhere, "moved.log");

	const sink = new RotatingFileSink({
		directory: dir,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes: 1_000_000,
		maxFiles: 5,
	});

	let taken = false;
	const realOpenSync = fs.openSync as unknown as (...args: never[]) => number;
	const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((...args: unknown[]): number => {
		// The mark's own read open, after the append descriptor exists: the name goes away
		// here, exactly as another process renaming the log would take it away.
		if (isMarkReadOpen(args[0], args[1], active) && !taken) {
			taken = true;
			fs.renameSync(active, moved);
		}
		return realOpenSync(...(args as never[]));
	}) as unknown as typeof fs.openSync);
	let answer: string;
	try {
		answer = sink.write("first", true);
	} finally {
		openSpy.mockRestore();
	}

	// The rename really happened, so the row cannot pass because nothing moved.
	expect(taken).toBe(true);
	// THE ASSERTION THIS ROW RESTS ON. The record went into the descriptor's file, which is the
	// moved one, and it is a line of its own there: the `ENOENT` the mark's open met did not read
	// as "this file is empty". Cut this and nothing below can fail.
	expect(
		fs
			.readFileSync(moved, "utf8")
			.split(os.EOL)
			.filter(line => line.length > 0),
	).toEqual([UNFINISHED, "first"]);
	// What that costs, recorded rather than relied on: the answer is `written` because the record
	// also reached the file the name holds now — the post-append reading saw the mismatch and
	// wrote it again there, which is what `written` claims. Measured to hold on both trees, so it
	// discriminates nothing; the moved-file assertion above is the whole of this row's reach.
	expect({
		answer,
		named: fs
			.readFileSync(active, "utf8")
			.split(os.EOL)
			.filter(line => line.length > 0),
	}).toEqual({ answer: "written", named: ["first"] });
});
