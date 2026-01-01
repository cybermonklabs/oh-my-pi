/**
 * A long-running process keeps logging past the size bound, and a reader who
 * opens the file the process names can still follow it there.
 *
 * The sink rotates `omp.<day>.<pid>.log` into `.log.1`, `.log.2`, … at
 * `maxBytes`. Before these tests nothing marked the handover: the part a reader
 * opens simply stopped mid-stream, which reads as a process that went silent.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localDay } from "../src/dirs";
import * as logger from "../src/logger";
import { RotatingFileSink } from "../src/logger/rotating-file";

/** The sink's own bound (logger.ts makeFileTransport). */
const FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Padding per record, so crossing the real bound takes thousands of records, not millions. */
const RECORD_PADDING = "p".repeat(4_000);
const RECORDS_PAST_BOUND = Math.ceil((FILE_MAX_BYTES * 1.2) / RECORD_PADDING.length);

interface LogRecord {
	message?: unknown;
	index?: unknown;
	logRotation?: unknown;
	previousFile?: unknown;
	nextFile?: unknown;
	removedFiles?: unknown;
	removedCount?: unknown;
}

function logLines(filePath: string): string[] {
	return fs
		.readFileSync(filePath, "utf8")
		.split(os.EOL)
		.filter(line => line.length > 0);
}

function parseRecord(line: string): LogRecord | undefined {
	try {
		return JSON.parse(line) as LogRecord;
	} catch {
		return undefined;
	}
}

/**
 * Records of one part. A line the sink did not write — the stderr guard points
 * fd 2 at the active part, so a native write can land in it — is skipped, the
 * way any reader of this file has to.
 */
function readRecords(filePath: string): LogRecord[] {
	const records: LogRecord[] = [];
	for (const line of logLines(filePath)) {
		const record = parseRecord(line);
		if (record) records.push(record);
	}
	return records;
}

/**
 * The part's closing record, found by scanning its lines backwards: a write
 * that bypassed the sink can be the file's last line, and a reader that only
 * reads that line would stop at a part that names its successor.
 */
function closingRecord(filePath: string): LogRecord | undefined {
	const lines = logLines(filePath);
	for (let index = lines.length - 1; index >= 0; index--) {
		const record = parseRecord(lines[index]!);
		if (record?.logRotation === "closing") return record;
	}
	return undefined;
}

/** Part index of a log file name: `omp.<day>.<pid>.log` is 0, `.log.<n>` is n. */
function partIndex(name: string): number {
	const match = /\.log(?:\.(\d+))?$/.exec(name);
	return match?.[1] ? Number(match[1]) : 0;
}

function partsInOrder(directory: string): string[] {
	return fs
		.readdirSync(directory)
		.filter(name => /\.log(?:\.\d+)?$/.test(name))
		.sort((a, b) => partIndex(a) - partIndex(b));
}

let boundDir: string;
let firstPart: string;

beforeAll(() => {
	boundDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-rotation-"));
	firstPart = `omp.${localDay(new Date())}.${process.pid}.log`;
	logger.setTransports({ console: false, file: boundDir });
	for (let index = 0; index < RECORDS_PAST_BOUND; index++) {
		logger.debug("rotation-marker", { index, padding: RECORD_PADDING });
	}
	logger.flush();
	logger.setTransports({ console: false, file: false });
});

afterAll(() => {
	fs.rmSync(boundDir, { recursive: true, force: true });
});

describe("a log that passes its size bound", () => {
	test("rotates instead of stopping", () => {
		const parts = partsInOrder(boundDir);
		expect(parts[0]).toBe(firstPart);
		expect(parts.length).toBeGreaterThan(1);
		expect(fs.statSync(path.join(boundDir, parts[0]!)).size).toBeGreaterThan(FILE_MAX_BYTES);
	});

	test("the part that fills ends by naming the part that continues it", () => {
		const parts = partsInOrder(boundDir);
		const records = readRecords(path.join(boundDir, parts[0]!));
		const closing = closingRecord(path.join(boundDir, parts[0]!));
		expect(closing).toBeDefined();
		// The sink writes it last; a reader still has to scan, since a write that
		// bypasses the sink can land after it.
		expect(records.at(-1)).toEqual(closing!);
		expect(closing?.nextFile).toBe(parts[1]);
		expect(String(closing?.message)).toContain(String(parts[1]));
	});

	test("the new part begins by naming the part it continues from", () => {
		const parts = partsInOrder(boundDir);
		const records = readRecords(path.join(boundDir, parts[1]!));
		const first = records[0];
		expect(first?.logRotation).toBe("opening");
		expect(first?.previousFile).toBe(parts[0]);
		expect(String(first?.message)).toContain(String(parts[0]));
	});

	test("following the log from the part a reader opens reaches every later line", () => {
		const seen = new Set<number>();
		let name: string | undefined = firstPart;
		const visited = new Set<string>();
		while (name && !visited.has(name)) {
			visited.add(name);
			const records = readRecords(path.join(boundDir, name));
			for (const record of records) {
				if (record.message === "rotation-marker" && typeof record.index === "number") seen.add(record.index);
			}
			const closing = closingRecord(path.join(boundDir, name));
			name = typeof closing?.nextFile === "string" ? closing.nextFile : undefined;
		}
		expect(visited.size).toBeGreaterThan(1);
		expect(seen.size).toBe(RECORDS_PAST_BOUND);
	});

	test("a line written past the sink, after the closing record, does not hide it", () => {
		// The stderr guard points fd 2 at the active part, so a native write can
		// land in a part after the sink left it. A reader must still find the
		// pointer; requiring it to be the file's last line would lose the rest.
		const strayDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-stray-"));
		try {
			logger.setTransports({ console: false, file: strayDir });
			for (let index = 0; index < RECORDS_PAST_BOUND; index++) {
				logger.debug("stray-marker", { index, padding: RECORD_PADDING });
			}
			logger.flush();
			logger.setTransports({ console: false, file: false });
			const parts = partsInOrder(strayDir);
			expect(parts.length).toBeGreaterThan(1);
			fs.appendFileSync(path.join(strayDir, parts[0]!), `assertion failed: some native library said so${os.EOL}`);

			const closing = closingRecord(path.join(strayDir, parts[0]!));
			expect(closing?.nextFile).toBe(parts[1]);
		} finally {
			logger.setTransports({ console: false, file: false });
			fs.rmSync(strayDir, { recursive: true, force: true });
		}
	});
});

describe("a short-lived process", () => {
	let shortDir: string;

	afterEach(() => {
		logger.setTransports({ console: false, file: false });
		fs.rmSync(shortDir, { recursive: true, force: true });
	});

	test("writes one part whose shape is unchanged: no rotation record, its own first line first", () => {
		shortDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-short-"));
		logger.setTransports({ console: false, file: shortDir });
		for (let index = 0; index < 10; index++) logger.debug("short-marker", { index });
		logger.flush();

		const parts = partsInOrder(shortDir);
		expect(parts).toEqual([`omp.${localDay(new Date())}.${process.pid}.log`]);
		const records = readRecords(path.join(shortDir, parts[0]!));
		expect(records).toHaveLength(10);
		expect(records[0]?.message).toBe("short-marker");
		expect(records[0]?.index).toBe(0);
		for (const record of records) expect(record.logRotation).toBeUndefined();
	});
});

describe("a process killed at a rotation", () => {
	let crashDir: string;

	afterEach(() => {
		fs.rmSync(crashDir, { recursive: true, force: true });
	});

	test("never leaves a part naming a successor that was never created", () => {
		// A SIGKILL takes the buffered records with it. Whatever reached disk,
		// a pointer a reader can follow must point at a file that exists: the
		// successor is created before the part being left names it.
		crashDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-crash-"));
		const sink = new RotatingFileSink({
			directory: crashDir,
			filenamePrefix: "omp",
			filenameSuffix: "4245",
			maxBytes: 1_000,
			maxFiles: 5,
			// Nothing after this point is written unless the sink writes it: the
			// kill is simulated by never flushing or closing.
			batch: { intervalMs: 600_000, maxBytes: 1_024 * 1_024 },
			continuationRecord: continuation =>
				JSON.stringify({
					logRotation: continuation.kind,
					previousFile: continuation.previous,
					nextFile: continuation.next,
				}),
		});
		for (let index = 0; index < 12; index++) sink.write(`${JSON.stringify({ index })}`.padEnd(300, "x"));

		const parts = partsInOrder(crashDir);
		expect(parts.length).toBeGreaterThan(1);
		let named = 0;
		for (const name of parts) {
			for (const record of readRecords(path.join(crashDir, name))) {
				if (record.logRotation !== "closing" || typeof record.nextFile !== "string") continue;
				named++;
				expect(fs.existsSync(path.join(crashDir, record.nextFile))).toBe(true);
			}
		}
		expect(named).toBeGreaterThan(0);
	});
});

describe("retention that removes parts of a run", () => {
	let sweepDir: string;

	afterEach(() => {
		logger.setTransports({ console: false, file: false });
		fs.rmSync(sweepDir, { recursive: true, force: true });
	});

	test("tells every part it keeps which parts are gone", async () => {
		// The sweep keeps one part per process-day, so a run that rolled at local
		// midnight and again on size loses the part both survivors point at.
		sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-sweep-"));
		// Far above any live PID on this host, so the fixture is a completed run.
		const deadPid = 9_000_017;
		const today = localDay(new Date());
		const yesterday = localDay(new Date(Date.now() - 24 * 60 * 60 * 1_000));
		const name = (day: string, index: number): string => `omp.${day}.${deadPid}.log${index === 0 ? "" : `.${index}`}`;
		const chain: Array<[string, string]> = [
			[name(yesterday, 0), JSON.stringify({ logRotation: "closing", nextFile: name(today, 0) })],
			[name(today, 0), JSON.stringify({ logRotation: "closing", nextFile: name(today, 1) })],
			[name(today, 1), JSON.stringify({ logRotation: "opening", previousFile: name(today, 0) })],
		];
		for (const [fileName, record] of chain) {
			fs.writeFileSync(path.join(sweepDir, fileName), `${record}${os.EOL}`);
		}
		// Newest last, so the sweep keeps today's rolled part and drops today's first.
		for (const [offset, [fileName]] of chain.entries()) {
			const when = new Date(Date.now() - (chain.length - offset) * 60_000);
			fs.utimesSync(path.join(sweepDir, fileName), when, when);
		}

		logger.setTransports({ console: false, file: sweepDir });
		// Building the file transport schedules the stale sweep on a setImmediate;
		// the emit below builds it, so draining the queue runs the sweep — no wall wait.
		logger.debug("sweep trigger");
		logger.flush();
		for (let tick = 0; tick < 2; tick++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}

		const survivors = fs.readdirSync(sweepDir).filter(file => file.includes(`.${deadPid}.log`));
		expect(survivors.length).toBeGreaterThan(0);
		const removed = chain.map(([fileName]) => fileName).filter(fileName => !survivors.includes(fileName));
		expect(removed.length).toBeGreaterThan(0);
		for (const fileName of survivors) {
			const records = readRecords(path.join(sweepDir, fileName));
			const gap = records.find(record => record.logRotation === "pruned");
			expect(gap, `${fileName} says nothing about the removed parts`).toBeDefined();
			expect(gap?.removedFiles).toEqual(removed);
		}
	});

	test("names only the parts it removed itself, not those a peer sweep took", async () => {
		// One sweep runs per process start and nothing locks the directory, so a
		// peer can remove a part between this sweep's listing and its own call.
		sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-peer-"));
		const deadPid = 9_000_019;
		const today = localDay(new Date());
		const names = [0, 1, 2].map(index => `omp.${today}.${deadPid}.log${index === 0 ? "" : `.${index}`}`);
		for (const [offset, fileName] of names.entries()) {
			fs.writeFileSync(path.join(sweepDir, fileName), `{"index":${offset}}${os.EOL}`);
			const when = new Date(Date.now() - (names.length - offset) * 60_000);
			fs.utimesSync(path.join(sweepDir, fileName), when, when);
		}
		const peerTaken = path.join(sweepDir, names[0]!);
		const realRm = fs.rmSync;
		// The peer's removal lands first and the sweep's own call then meets a
		// path that is already gone. The call itself decides what it learns:
		// without `force` it throws, with `force` it returns as if it had done
		// the work — so this spy delegates with the caller's own options instead
		// of throwing for it, and a guard that stops telling them apart fails.
		const rmSpy = spyOn(fs, "rmSync").mockImplementation(((target: fs.PathLike, options?: fs.RmOptions) => {
			if (String(target) === peerTaken && fs.existsSync(peerTaken)) realRm(peerTaken, { force: true });
			return realRm(target, options);
		}) as typeof fs.rmSync);
		try {
			logger.setTransports({ console: false, file: sweepDir });
			logger.debug("peer sweep trigger");
			logger.flush();
			for (let tick = 0; tick < 2; tick++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
		} finally {
			rmSpy.mockRestore();
		}

		const survivors = fs.readdirSync(sweepDir).filter(file => file.includes(`.${deadPid}.log`));
		for (const fileName of survivors) {
			const gap = readRecords(path.join(sweepDir, fileName)).find(record => record.logRotation === "pruned");
			expect(gap?.removedFiles).not.toContain(names[0]);
		}
	});

	test("leaves the modification time of the parts it keeps where the run left it", async () => {
		// A debug bundle orders a day's parts by mtime; a retention note is not
		// activity, and must not sort a finished run ahead of a live one.
		sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-mtime-"));
		const deadPid = 9_000_021;
		const today = localDay(new Date());
		const names = [0, 1].map(index => `omp.${today}.${deadPid}.log${index === 0 ? "" : `.${index}`}`);
		for (const [offset, fileName] of names.entries()) {
			fs.writeFileSync(path.join(sweepDir, fileName), `{"index":${offset}}${os.EOL}`);
			const when = new Date(Date.now() - (names.length - offset) * 3_600_000);
			fs.utimesSync(path.join(sweepDir, fileName), when, when);
		}
		const kept = path.join(sweepDir, names[1]!);
		const before = fs.statSync(kept).mtimeMs;

		logger.setTransports({ console: false, file: sweepDir });
		logger.debug("mtime sweep trigger");
		logger.flush();
		for (let tick = 0; tick < 2; tick++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}

		expect(readRecords(kept).some(record => record.logRotation === "pruned")).toBe(true);
		expect(fs.statSync(kept).mtimeMs).toBe(before);
	});

	test("caps the names one gap record carries and still counts them all", async () => {
		// Several days past the window, times several parts a day, is a long list
		// for one record; the count stays exact.
		sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-cap-"));
		const deadPid = 9_000_023;
		const today = localDay(new Date());
		const parts = 14;
		for (let index = 0; index < parts; index++) {
			const fileName = `omp.${today}.${deadPid}.log${index === 0 ? "" : `.${index}`}`;
			fs.writeFileSync(path.join(sweepDir, fileName), `{"index":${index}}${os.EOL}`);
			const when = new Date(Date.now() - (parts - index) * 60_000);
			fs.utimesSync(path.join(sweepDir, fileName), when, when);
		}

		logger.setTransports({ console: false, file: sweepDir });
		logger.debug("cap sweep trigger");
		logger.flush();
		for (let tick = 0; tick < 2; tick++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}

		const survivors = fs.readdirSync(sweepDir).filter(file => file.includes(`.${deadPid}.log`));
		expect(survivors).toHaveLength(1);
		const gap = readRecords(path.join(sweepDir, survivors[0]!)).find(record => record.logRotation === "pruned");
		expect(gap?.removedCount).toBe(parts - 1);
		expect(Array.isArray(gap?.removedFiles) ? gap.removedFiles.length : 0).toBe(10);
		expect(String(gap?.message)).toContain("and 3 more");
	});

	test("does not bring back a kept part a reader removed while it swept", async () => {
		// The sweep keeps the newest part and then writes its note. On the path
		// that statted the file and then appended, a reader unlinking it between
		// the two calls got it back holding the note and nothing else.
		sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-vanish-"));
		const deadPid = 9_000_025;
		const today = localDay(new Date());
		const names = [0, 1].map(index => `omp.${today}.${deadPid}.log${index === 0 ? "" : `.${index}`}`);
		for (const [offset, fileName] of names.entries()) {
			fs.writeFileSync(path.join(sweepDir, fileName), `{"index":${offset}}${os.EOL}`);
			const when = new Date(Date.now() - (names.length - offset) * 60_000);
			fs.utimesSync(path.join(sweepDir, fileName), when, when);
		}
		const kept = path.join(sweepDir, names[1]!);
		// The sweep stats the kept part once to rank it, then writes its note. On
		// the old code the note's `fs.statSync(path)` is a SECOND stat, and a
		// reader unlinking the file right after it lets `appendFileSync` recreate
		// it. The new code opens the part once (no second stat) and writes
		// through that descriptor, so the unlink after the open stays.
		let keptStats = 0;
		const realStat = fs.statSync;
		const statSpy = spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike) => {
			const result = realStat(target);
			// Spare the ranking stat; strike on the note's stat.
			if (String(target) === kept && ++keptStats >= 2) fs.rmSync(kept, { force: true });
			return result;
		}) as typeof fs.statSync);
		const realOpen = fs.openSync;
		const openSpy = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: number) => {
			const fd = realOpen(target, flags);
			if (String(target) === kept) fs.rmSync(kept, { force: true });
			return fd;
		}) as typeof fs.openSync);
		try {
			logger.setTransports({ console: false, file: sweepDir });
			logger.debug("vanishing sweep trigger");
			logger.flush();
			for (let tick = 0; tick < 2; tick++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
		} finally {
			statSpy.mockRestore();
			openSpy.mockRestore();
		}

		expect(fs.existsSync(kept)).toBe(false);
	});
});

describe("a sink pruning its own parts", () => {
	let ownDir: string;

	afterEach(() => {
		fs.rmSync(ownDir, { recursive: true, force: true });
	});

	function prunedSink(directory: string, maxFiles: number): RotatingFileSink {
		return new RotatingFileSink({
			directory,
			filenamePrefix: "omp",
			filenameSuffix: "4246",
			maxBytes: 500,
			maxFiles,
			continuationRecord: continuation =>
				JSON.stringify({
					logRotation: continuation.kind,
					previousFile: continuation.previous,
					nextFile: continuation.next,
				}),
			retentionRecord: removed => JSON.stringify({ logRotation: "pruned", removedFiles: [...removed] }),
		});
	}

	test("tells the oldest part it keeps which earlier parts it deleted", () => {
		ownDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-own-prune-"));
		const sink = prunedSink(ownDir, 2);
		for (let index = 0; index < 20; index++) sink.write(`${index}`.padEnd(200, "x"));
		sink.close();

		const parts = partsInOrder(ownDir);
		expect(parts).toHaveLength(2);
		const oldest = readRecords(path.join(ownDir, parts[0]!));
		const gap = oldest.find(record => record.logRotation === "pruned");
		expect(gap, "the oldest part left says nothing about the parts the sink deleted").toBeDefined();
		// Its own backward pointer names a part this sink removed, and the note names it.
		const opening = oldest.find(record => record.logRotation === "opening");
		expect(gap?.removedFiles).toContain(opening?.previousFile);
	});

	test("leaves the modification time of the part it notes where the run left it", () => {
		// A running process prunes its own parts, and a debug bundle orders a
		// day's parts by modification time: a note about retention must not move
		// the part it is written into ahead of parts written after it.
		ownDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-own-mtime-"));
		const sink = prunedSink(ownDir, 3);
		let index = 0;
		const record = (): void => {
			sink.write(`${index++}`.padEnd(200, "x"));
		};
		while (partsInOrder(ownDir).length < 3) record();
		// The part the next prune writes its note into, given a time of its own.
		const noted = path.join(ownDir, partsInOrder(ownDir)[1]!);
		const stamp = new Date(Date.now() - 3_600_000);
		fs.utimesSync(noted, stamp, stamp);
		const pinned = fs.statSync(noted).mtimeMs;
		while (!fs.existsSync(path.join(ownDir, `omp.${localDay(new Date())}.4246.log.3`))) record();
		sink.close();

		expect(readRecords(noted).some(entry => entry.logRotation === "pruned")).toBe(true);
		expect(fs.statSync(noted).mtimeMs).toBe(pinned);
	});

	test("does not bring back a part removed while it was being left", () => {
		// `onRotate` runs as the successor opens, one step before the part being
		// left is named: an operator deleting it there must see it stay deleted.
		ownDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-deleted-"));
		let left: string | undefined;
		const sink = new RotatingFileSink({
			directory: ownDir,
			filenamePrefix: "omp",
			filenameSuffix: "4247",
			maxBytes: 500,
			maxFiles: 5,
			continuationRecord: continuation => JSON.stringify({ logRotation: continuation.kind }),
			onRotate: opened => {
				const parts = partsInOrder(ownDir).filter(name => path.join(ownDir, name) !== opened);
				const first = parts[0];
				if (!first || left) return;
				left = first;
				fs.rmSync(path.join(ownDir, first));
			},
		});
		for (let index = 0; index < 8; index++) sink.write(`${index}`.padEnd(200, "x"));
		sink.close();

		expect(left).toBeDefined();
		expect(fs.existsSync(path.join(ownDir, left!))).toBe(false);
	});

	test("writes a whole closing record when the filesystem takes one byte at a time", () => {
		ownDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-short-write-"));
		const realWrite = fs.writeSync.bind(fs);
		const writeSpy = spyOn(fs, "writeSync").mockImplementation(((fd: number, buf: Buffer, off?: number) =>
			realWrite(fd, buf, off ?? 0, 1)) as typeof fs.writeSync);
		try {
			const sink = prunedSink(ownDir, 5);
			for (let index = 0; index < 8; index++) sink.write(`${index}`.padEnd(200, "x"));
			sink.close();
		} finally {
			writeSpy.mockRestore();
		}

		const parts = partsInOrder(ownDir);
		expect(parts.length).toBeGreaterThan(1);
		// A truncated closing record is unparsable, and a scanner would skip it.
		const closing = closingRecord(path.join(ownDir, parts[0]!));
		expect(closing?.logRotation).toBe("closing");
	});

	test("keeping one part leaves that part, with no note and no file brought back", () => {
		// With `maxFiles: 1` the part the note would go into is the one being
		// opened, which does not exist yet; the chain it would describe is one
		// file long. Nothing is written, and nothing is created to hold it.
		ownDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-one-part-"));
		const sink = prunedSink(ownDir, 1);
		for (let index = 0; index < 20; index++) sink.write(`${index}`.padEnd(200, "x"));
		sink.close();

		const parts = partsInOrder(ownDir);
		expect(parts).toHaveLength(1);
		expect(fs.readdirSync(ownDir)).toEqual(parts);
		const records = readRecords(path.join(ownDir, parts[0]!));
		expect(records.some(record => record.logRotation === "pruned")).toBe(false);
		// The part still opens by naming the one it continues from, which is gone.
		expect(records[0]?.logRotation).toBe("opening");
	});
});

describe("RotatingFileSink retention and shared files", () => {
	let sinkDir: string;

	afterEach(() => {
		fs.rmSync(sinkDir, { recursive: true, force: true });
	});

	test("keeps maxFiles parts and deletes the oldest", () => {
		sinkDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-retention-"));
		const sink = new RotatingFileSink({
			directory: sinkDir,
			filenamePrefix: "omp",
			filenameSuffix: "4242",
			maxBytes: 500,
			maxFiles: 3,
			batch: { intervalMs: 60_000, maxBytes: 64 * 1024 },
		});
		for (let index = 0; index < 40; index++) sink.write(`${index}`.padEnd(200, "x"));
		sink.close();

		const parts = partsInOrder(sinkDir);
		expect(parts).toHaveLength(3);
		// The newest three parts survive; every earlier part is gone from disk.
		const newest = partIndex(parts.at(-1)!);
		expect(parts.map(partIndex)).toEqual([newest - 2, newest - 1, newest]);
		expect(fs.existsSync(path.join(sinkDir, `omp.${localDay(new Date())}.4242.log`))).toBe(false);
	});

	test("a rotation with a second writer on the same name loses no line", () => {
		// Two sinks on one file name is what a PID reused across PID namespaces
		// produces on a shared logs directory. Each keeps its own byte count, so
		// a part can pass the bound; the contract under test is that no record is
		// lost to a rotation while another writer appends to the same files.
		sinkDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-shared-"));
		const options = {
			directory: sinkDir,
			filenamePrefix: "omp",
			filenameSuffix: "4243",
			maxBytes: 4_096,
			maxFiles: 20,
		};
		const first = new RotatingFileSink(options);
		const second = new RotatingFileSink(options);
		const total = 80;
		for (let index = 0; index < total; index++) {
			(index % 2 === 0 ? first : second).write(`line-${index}`.padEnd(300, "x"));
		}
		first.close();
		second.close();

		const lines = partsInOrder(sinkDir).flatMap(name =>
			fs.readFileSync(path.join(sinkDir, name), "utf8").split(os.EOL).filter(Boolean),
		);
		const markers = lines.filter(line => line.startsWith("line-"));
		expect(new Set(markers).size).toBe(total);
		expect(markers).toHaveLength(total);
	});

	test("a local-day rotation names its parts too", () => {
		sinkDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-day-"));
		const sink = new RotatingFileSink({
			directory: sinkDir,
			filenamePrefix: "omp",
			filenameSuffix: "4244",
			maxBytes: 10 * 1024 * 1024,
			maxFiles: 5,
			continuationRecord: continuation => JSON.stringify(continuation),
		});
		sink.write("first-day", false, "2026-01-01");
		sink.write("second-day", false, "2026-01-02");
		sink.close();

		const first = fs.readFileSync(path.join(sinkDir, "omp.2026-01-01.4244.log"), "utf8").split(os.EOL);
		const second = fs.readFileSync(path.join(sinkDir, "omp.2026-01-02.4244.log"), "utf8").split(os.EOL);
		expect(JSON.parse(first.at(-2) ?? "{}")).toEqual({
			kind: "closing",
			previous: "omp.2026-01-01.4244.log",
			next: "omp.2026-01-02.4244.log",
		});
		expect(JSON.parse(second[0] ?? "{}")).toEqual({
			kind: "opening",
			previous: "omp.2026-01-01.4244.log",
			next: "omp.2026-01-02.4244.log",
		});
		expect(second[1]).toBe("second-day");
	});
});
