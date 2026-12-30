import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test, vi } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as logger from "../src/logger";
import { RotatingFileSink } from "../src/logger/rotating-file";

const FLUSH_BYTES = 64 * 1024;

let dir: string;
let writeSpy: Mock<typeof fs.writeSync>;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-batching-"));
	writeSpy = spyOn(fs, "writeSync");
});

afterEach(() => {
	vi.useRealTimers();
	writeSpy.mockRestore();
	logger.setTransports({ console: false, file: false });
	fs.rmSync(dir, { recursive: true, force: true });
});

/** Bytes passed to each `fs.writeSync` call so far (the sink passes Buffers with an offset). */
function writtenSizes(): number[] {
	return writeSpy.mock.calls.map(([, data, offset]: unknown[]) => {
		const size =
			typeof data === "string" ? Buffer.byteLength(data) : data instanceof Uint8Array ? data.byteLength : 0;
		return size - (typeof offset === "number" ? offset : 0);
	});
}

/** The `message` of every record in `directory`'s log files, in file order. */
function messages(directory: string): string[] {
	return fs
		.readdirSync(directory)
		.sort()
		.flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").split(os.EOL))
		.filter(line => line.length > 0)
		.map(line => {
			const entry: { message: string } = JSON.parse(line);
			return entry.message;
		});
}

/**
 * Logs a debug record with a new value in `storage`'s async context, and observes that value weakly; kept out of the
 * test body so no local holds it.
 */
function logInContext(storage: AsyncLocalStorage<object>, message: string): WeakRef<object> {
	const value = { message };
	storage.run(value, () => logger.debug(message));
	return new WeakRef(value);
}

describe("logger file batching", () => {
	test("buffers debug records and writes them in one call, creating the file only then", () => {
		logger.setTransports({ console: false, file: dir });
		for (let index = 0; index < 200; index++) logger.debug("batched-debug", { index });
		expect(writeSpy).not.toHaveBeenCalled();
		expect(fs.readdirSync(dir)).toEqual([]);
		logger.flush();
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(messages(dir)).toHaveLength(200);
	});

	test("the flush timer writes a pending batch once, one second after the first buffered record", () => {
		vi.useFakeTimers();
		logger.setTransports({ console: false, file: dir });
		for (let index = 0; index < 50; index++) logger.debug("timer-debug", { index });
		vi.advanceTimersByTime(999);
		expect(writeSpy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(messages(dir)).toHaveLength(50);
		vi.advanceTimersByTime(5_000);
		expect(writeSpy).toHaveBeenCalledTimes(1);
	});

	test("a buffered record keeps nothing of the async context it was logged in until its flush", async () => {
		logger.setTransports({ console: false, file: dir });
		// The first record of a batch sets the flush timer.
		const value = logInContext(new AsyncLocalStorage<object>(), "in-context-debug");
		// A WeakRef target lives until the task that made or read it ends: collect from fresh event-loop turns (the
		// flush timer must stay real, so no fake timers).
		let collected = false;
		for (let pass = 0; pass < 3 && !collected; pass++) {
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			Bun.gc(true);
			collected = value.deref() === undefined;
		}
		// Still buffered: the flush timer had not run.
		expect(writeSpy).not.toHaveBeenCalled();
		expect(collected).toBe(true);
		logger.flush();
		expect(messages(dir)).toEqual(["in-context-debug"]);
	});

	test("a burst above the size threshold writes once per 64 KiB, not once per record", () => {
		logger.setTransports({ console: false, file: dir });
		const count = 5_000;
		for (let index = 0; index < count; index++) logger.debug("burst-debug", { index, padding: "p".repeat(64) });
		const burstWrites = writtenSizes();
		logger.flush();
		const fileBytes = fs.readdirSync(dir).reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
		expect(burstWrites.length).toBeGreaterThan(0);
		expect(burstWrites.length).toBeLessThanOrEqual(Math.floor(fileBytes / FLUSH_BYTES));
		for (const size of burstWrites) expect(size).toBeGreaterThanOrEqual(FLUSH_BYTES);
		expect(messages(dir)).toHaveLength(count);
	});

	test("warn and error records reach disk at once, after the records buffered before them", () => {
		logger.setTransports({ console: false, file: dir });
		logger.debug("debug-1");
		logger.info("info-2");
		expect(writeSpy).not.toHaveBeenCalled();
		logger.warn("warn-3");
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(messages(dir)).toEqual(["debug-1", "info-2", "warn-3"]);
		logger.debug("debug-4");
		logger.error("error-5");
		expect(writeSpy).toHaveBeenCalledTimes(2);
		expect(messages(dir)).toEqual(["debug-1", "info-2", "warn-3", "debug-4", "error-5"]);
	});

	test("closing the transport writes the pending records", () => {
		logger.setTransports({ console: false, file: dir });
		logger.debug("pending-1");
		logger.info("pending-2");
		expect(fs.readdirSync(dir)).toEqual([]);
		logger.setTransports({ console: false, file: false });
		expect(messages(dir)).toEqual(["pending-1", "pending-2"]);
	});
});

test("RotatingFileSink batching rotates at maxBytes exactly as an unbatched sink does, with one write per file", () => {
	const records = Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(300, "x"));
	const writeAll = (name: string, batched: boolean) => {
		const directory = path.join(dir, name);
		fs.mkdirSync(directory);
		writeSpy.mockClear();
		const sink = new RotatingFileSink({
			directory,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes: 1_000,
			maxFiles: 5,
			batch: batched ? { intervalMs: 60_000, maxBytes: FLUSH_BYTES } : undefined,
		});
		for (const record of records) sink.write(record);
		sink.close();
		const names = fs.readdirSync(directory).sort();
		return {
			writes: writeSpy.mock.calls.length,
			files: names.map(file => [file, fs.readFileSync(path.join(directory, file), "utf8")]),
		};
	};
	const unbatched = writeAll("unbatched", false);
	const batched = writeAll("batched", true);
	expect(batched.files).toEqual(unbatched.files);
	expect(batched.files).toHaveLength(3);
	expect(unbatched.writes).toBe(records.length);
	expect(batched.writes).toBe(batched.files.length);
});
