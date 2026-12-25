import { describe, expect, it, spyOn, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { CONPTY_CHUNK_BYTES, chunkForConPTY, streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { encodeTsp } from "@oh-my-pi/pi-tui/native/apc";
import { KittyTerminal } from "kitty-vt-wasm";

function fakeStream() {
	const writes: string[] = [];
	return {
		writes,
		stream: { write: (data: string) => (writes.push(data), true), writableLength: 42, once: () => {} },
	};
}

/** A Node-like stream that every write backpressures until the test calls `drain()`. */
function backpressuredStream(extra: { isTTY?: boolean; fd?: number } = {}) {
	const events = new EventEmitter();
	const writes: string[] = [];
	const stream = {
		...extra,
		writableNeedDrain: false,
		write(data: string) {
			writes.push(data);
			stream.writableNeedDrain = true;
			return false;
		},
		once: (event: "drain", listener: () => void) => events.once(event, listener),
	};
	const drain = (): void => {
		stream.writableNeedDrain = false;
		events.emit("drain");
	};
	return { stream, writes, drain };
}

/** A file in a new temporary directory, opened for writing, to give a sink its fd; disposal closes and removes both. */
async function outputFile() {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ui-sink-"));
	const file = path.join(dir, "out.bin");
	const handle = await fs.promises.open(file, "w");
	return {
		fd: handle.fd,
		text: () => Bun.file(file).text(),
		size: async () => (await fs.promises.stat(file)).size,
		async [Symbol.asyncDispose]() {
			await handle.close();
			await fs.promises.rm(dir, { recursive: true, force: true });
		},
	};
}

/** A sink on the tty stream `fd`: it writes the descriptor itself. */
function fdSink(fd: number, options: { admits?: () => boolean; onError?: (error: unknown) => void } = {}) {
	return streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false, ...options });
}

/** Fails the next fd writes with `codes`, one each, in order; later writes go through. Disposal restores `fs.writeSync`. */
function failNextWrites(...codes: string[]): Disposable {
	const write = spyOn(fs, "writeSync");
	for (const code of codes) {
		write.mockImplementationOnce(() => {
			throw Object.assign(new Error(code), { code });
		});
	}
	return { [Symbol.dispose]: () => write.mockRestore() };
}

/**
 * Fails every fd write with EAGAIN while held, from the start until `release()`: the sink keeps its queue and its
 * retry armed, and a retry after the release writes it. `hold()` holds again; `calls()` counts every `fs.writeSync`
 * from now on. Disposal restores `fs.writeSync`.
 */
function eagainUntilRelease(): {
	readonly hold: () => void;
	readonly release: () => void;
	readonly calls: () => number;
	[Symbol.dispose](): void;
} {
	let holding = true;
	const writeSync = fs.writeSync;
	const write = spyOn(fs, "writeSync").mockImplementation((...args: unknown[]) => {
		if (holding) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
		return Reflect.apply(writeSync, fs, args);
	});
	return {
		hold: () => {
			holding = true;
		},
		release: () => {
			holding = false;
		},
		calls: () => write.mock.calls.length,
		[Symbol.dispose]: () => write.mockRestore(),
	};
}

describe("streamSink", () => {
	it("splits large writes for a ConPTY host at line terminators, keeping every byte", () => {
		const row = `\x1b[2;1Hrow ${"é".repeat(30)}\r`;
		const text = row.repeat(1 + Math.floor(CONPTY_CHUNK_BYTES / Buffer.byteLength(row)));
		const { writes, stream } = fakeStream();
		streamSink(stream, { conpty: () => true }).write(text);
		expect(writes).toHaveLength(2);
		expect(writes.join("")).toBe(text);
		for (const chunk of writes) {
			expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(CONPTY_CHUNK_BYTES);
			expect(chunk).toEndWith("\r");
		}
	});

	it("never splits a CRLF pair or a surrogate pair", () => {
		const text = `${"a".repeat(9)}\r\n${"😀".repeat(10)}`;
		const chunks = chunkForConPTY(text, 10);
		for (const chunk of chunks) {
			expect(chunk.endsWith("\r")).toBe(false);
			expect(/[\ud800-\udbff]$/.test(chunk)).toBe(false);
		}
		expect(chunks.join("")).toBe(text);
	});

	it("writes once outside ConPTY and reports the backlog", () => {
		const { writes, stream } = fakeStream();
		const sink = streamSink(stream, { conpty: () => false });
		sink.write("x".repeat(CONPTY_CHUNK_BYTES * 2));
		expect(writes).toHaveLength(1);
		expect(sink.pending()).toBe(42);
	});

	it("logs writes to PI_TUI_WRITE_LOG with clipboard payloads reduced to their length", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-"));
		const log = path.join(dir, "writes.log");
		try {
			const { stream } = fakeStream();
			streamSink(stream, { logPath: log }).write("a\x1b]52;c;c2VjcmV0\x07b");
			expect(fs.readFileSync(log, "utf8")).toBe("a\x1b]52;c;<8 bytes>\x07b");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"coalesces scheduled fd writes in FIFO order, propagates fatal fd errors, and drops a stale backlog for sync writes",
		async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-fd-"));
			try {
				const outPath = path.join(dir, "fifo.bin");
				const fd = fs.openSync(outPath, "w");
				try {
					const errors: unknown[] = [];
					const sink = streamSink(
						{ write: () => true, once: () => {}, isTTY: true, fd },
						{ conpty: () => false, onError: err => errors.push(err) },
					);
					sink.write("first-");
					sink.write("second-");
					sink.write("third");
					let drainCalled = false;
					sink.onDrain(() => {
						drainCalled = true;
					});
					await sink.flush();
					expect(drainCalled).toBe(true);
					expect(sink.pending()).toBe(0);
					expect(fs.readFileSync(outPath, "utf8")).toBe("first-second-third");
					expect(errors).toEqual([]);

					// Switching to sync writes drops chunks whose scheduled turn has not run.
					sink.write("A".repeat(80 * 1024));
					sink.syncWrites?.("drop");
					expect(sink.pending()).toBe(0);
					await sink.flush();
					sink.write("!RESTORE!");
					const content = fs.readFileSync(outPath, "utf8");
					expect(content).toContain(`${STREAM_RESET}!RESTORE!`);
					// Only the first 64 KiB chunk reached the descriptor; the trailing 16 KiB was discarded.
					expect(content.length).toBeLessThan(`first-second-third${STREAM_RESET}!RESTORE!`.length + 64 * 1024 + 1);
					sink.write("!SYNC_TAIL!");
					expect(fs.readFileSync(outPath, "utf8")).toEndWith("!SYNC_TAIL!");

					// A sync write after a partially delivered frame emits reset and payload together.
					sink.asyncWrites?.();
					sink.write("B".repeat(70 * 1024));
					sink.syncWrites?.("drop");
					sink.write("!AFTER_DISCARD!");
					await sink.flush();
					const after = fs.readFileSync(outPath, "utf8");
					expect(after).toContain(`${STREAM_RESET}!AFTER_DISCARD!`);
					expect(after).toEndWith("!AFTER_DISCARD!");

					// A flush() registered inside an onDrain callback for a second write must not resolve on the first drain.
					sink.asyncWrites?.();
					let secondFlushed = false;
					let secondFlushPromise: Promise<void> | undefined;
					sink.write("batch-one-");
					sink.onDrain(() => {
						sink.write("batch-two");
						secondFlushPromise = sink.flush().then(() => {
							secondFlushed = true;
						});
						expect(secondFlushed).toBe(false);
					});
					await sink.flush();
					await secondFlushPromise;
					expect(secondFlushed).toBe(true);
					expect(fs.readFileSync(outPath, "utf8")).toEndWith("batch-one-batch-two");
				} finally {
					fs.closeSync(fd);
				}

				// "flush" delivers a teardown queued behind a backlog instead of dropping it.
				const flushPath = path.join(dir, "flush.bin");
				const appendFd = fs.openSync(flushPath, "a");
				try {
					const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: appendFd });
					sink.write("F".repeat(100 * 1024));
					sink.write("!TEARDOWN!");
					sink.syncWrites?.("flush");
					expect(sink.pending()).toBe(0);
					await sink.flush();
					const flushed = await Bun.file(flushPath).text();
					expect(flushed).toContain(STREAM_RESET);
					expect(flushed.split("!TEARDOWN!").length - 1).toBe(1);
					expect(flushed).toEndWith(STREAM_RESET);
				} finally {
					fs.closeSync(appendFd);
				}

				// A partially delivered frame is closed before the next restore write.
				const flushResetPath = path.join(dir, "flush-reset.bin");
				const resetFd = fs.openSync(flushResetPath, "a");
				try {
					const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: resetFd });
					sink.write("F".repeat(100 * 1024));
					sink.syncWrites?.("flush");
					sink.write("!RESTORE!");
					await sink.flush();
					const resetFlushed = await Bun.file(flushResetPath).text();
					expect(resetFlushed).toContain(`${STREAM_RESET}!RESTORE!`);
				} finally {
					fs.closeSync(resetFd);
				}

				// Read-only fd triggers fatal EBADF via onError without racing on closed fd reuse.
				const roPath = path.join(dir, "readonly.bin");
				fs.writeFileSync(roPath, "");
				const roFd = fs.openSync(roPath, "r");
				try {
					const errors: unknown[] = [];
					const brokenSink = streamSink(
						{ write: () => true, once: () => {}, isTTY: true, fd: roFd },
						{ onError: err => errors.push(err) },
					);
					brokenSink.write("hello");
					await brokenSink.flush();
					expect(errors.length).toBe(1);
					expect(() => brokenSink.write("after-error")).toThrow();
				} finally {
					fs.closeSync(roFd);
				}
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"ends asynchronous writes between escape sequences, never inside a TSP chunk another writer would corrupt",
		async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-cut-"));
			const write = spyOn(fs, "writeSync");
			try {
				const outPath = path.join(dir, "out.bin");
				const fd = fs.openSync(outPath, "w");
				try {
					const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false });
					const frame = encodeTsp("f", JSON.stringify({ text: "é".repeat(100 * 1024) }), undefined, 15 * 1024);
					sink.write("prompt\r\n");
					sink.write(frame);
					await sink.flush();
					expect(fs.readFileSync(outPath, "utf8")).toBe(`prompt\r\n${frame}`);
					const writes = write.mock.calls.map((call: unknown[]) => {
						const [, buf, offset, length] = call;
						if (!(buf instanceof Uint8Array) || typeof offset !== "number" || typeof length !== "number")
							throw new Error("fs.writeSync was called without a buffer slice");
						return Buffer.from(buf).toString("latin1", offset, offset + length);
					});
					expect(writes.length).toBeGreaterThan(3);
					for (const written of writes) expect(written.endsWith("\x1b\\") || written.endsWith("\r\n")).toBe(true);
				} finally {
					fs.closeSync(fd);
				}
			} finally {
				write.mockRestore();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"still delivers a small tail kept by dropQueued() while an EAGAIN retry is pending",
		async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-tail-"));
			const eagain = Promise.withResolvers<void>();
			const write = spyOn(fs, "writeSync").mockImplementationOnce(() => {
				eagain.resolve();
				throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
			});
			vi.useFakeTimers();
			try {
				const outPath = path.join(dir, "out.bin");
				const fd = fs.openSync(outPath, "w");
				try {
					const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false });
					sink.write("restore");
					await eagain.promise;
					expect(sink.dropQueued?.()).toBe("flushed");
					// The EAGAIN retry must still be armed to write the kept tail.
					vi.advanceTimersByTime(10);
					await sink.flush();
					expect(fs.readFileSync(outPath, "utf8")).toBe("restore");
				} finally {
					fs.closeSync(fd);
				}
			} finally {
				vi.useRealTimers();
				write.mockRestore();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"synchronously drains across repeated EAGAIN without an async callback",
		() => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-sync-"));
			const outPath = path.join(dir, "out.bin");
			const fd = fs.openSync(outPath, "w");
			const eagain = () => {
				throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
			};
			const write = spyOn(fs, "writeSync")
				.mockImplementationOnce(eagain)
				.mockImplementationOnce(eagain)
				.mockImplementationOnce(eagain)
				.mockImplementationOnce(eagain);
			const sleep = spyOn(Atomics, "wait").mockImplementation(() => "timed-out");
			try {
				const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd });
				sink.write("restore");
				expect(sink.pending()).toBe(7);
				sink.flushSync?.();
				expect(sleep).toHaveBeenCalledTimes(3);
				expect(sink.pending()).toBe(0);
				expect(fs.readFileSync(outPath, "utf8")).toBe("restore");
			} finally {
				sleep.mockRestore();
				write.mockRestore();
				fs.closeSync(fd);
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"discards once without synchronous output, reset bytes, or a later retry",
		async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-disconnect-"));
			const fd = fs.openSync(path.join(dir, "out.bin"), "w");
			const write = spyOn(fs, "writeSync").mockImplementation(() => {
				throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
			});
			vi.useFakeTimers();
			try {
				const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd });
				sink.write("undelivered");
				const flushing = sink.flush();
				sink.discard?.();
				sink.discard?.();
				sink.write("late restore");
				sink.syncWrites?.("drop");
				sink.syncWrites?.("flush");
				sink.flushSync?.();
				vi.advanceTimersByTime(1000);
				await flushing;
				await sink.flush();
				expect(write).toHaveBeenCalledTimes(1);
				expect(sink.pending()).toBe(0);
			} finally {
				vi.useRealTimers();
				write.mockRestore();
				fs.closeSync(fd);
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"writes nothing of a small tail discardQueued() drops while an EAGAIN retry is pending",
		async () => {
			await using out = await outputFile();
			using _failing = failNextWrites("EAGAIN");
			vi.useFakeTimers();
			try {
				const sink = fdSink(out.fd);
				sink.write("stale frame");
				sink.discardQueued?.();
				vi.advanceTimersByTime(10);
				await sink.flush();
				expect(sink.pending()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
			expect(await out.text()).toBe("");
		},
	);

	it.skipIf(process.platform === "win32")(
		"calls onIdle back only once a batch its drain callback queued has gone out",
		async () => {
			await using out = await outputFile();
			using held = eagainUntilRelease();
			const sink = fdSink(out.fd);
			const batch = "Z".repeat(100 * 1024);
			sink.write("first");
			sink.onDrain(() => sink.write(batch));
			const idle = Promise.withResolvers<number>();
			sink.onIdle?.(() => idle.resolve(fs.fstatSync(out.fd).size));
			held.release();
			expect(await idle.promise).toBe("first".length + batch.length);
			expect(await out.text()).toBe(`first${batch}`);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps a flush a drain callback started pending until the write it queued completes",
		async () => {
			await using out = await outputFile();
			using held = eagainUntilRelease();
			const sink = fdSink(out.fd);
			sink.write("batch-one-");
			const callbackRan = Promise.withResolvers<void>();
			let flushed = false;
			sink.onDrain(() => {
				held.hold();
				sink.write("batch-two");
				void sink.flush().then(() => {
					flushed = true;
				});
				callbackRan.resolve();
			});
			held.release();
			await callbackRan.promise;
			await Promise.resolve();
			expect(flushed).toBe(false);
			held.release();
			await sink.flush();
			expect(flushed).toBe(true);
			expect(await out.text()).toBe("batch-one-batch-two");
		},
	);

	it.skipIf(process.platform === "win32")("never calls an idle callback whose wait was cancelled", async () => {
		await using out = await outputFile();
		using held = eagainUntilRelease();
		const sink = fdSink(out.fd);
		sink.write("first");
		let cancelledRan = false;
		const cancel = sink.onIdle?.(() => {
			cancelledRan = true;
		});
		const idle = Promise.withResolvers<void>();
		sink.onIdle?.(idle.resolve);
		cancel?.();
		held.release();
		await idle.promise;
		expect(cancelledRan).toBe(false);
	});

	it.skipIf(process.platform === "win32")("calls an idle callback back once a fatal write error ends it", async () => {
		await using out = await outputFile();
		using _failing = failNextWrites("EAGAIN", "EIO");
		const failed = Promise.withResolvers<void>();
		const errors: unknown[] = [];
		const sink = fdSink(out.fd, {
			onError: error => {
				errors.push(error);
				failed.resolve();
			},
		});
		sink.write("first");
		let idle = 0;
		sink.onIdle?.(() => idle++);
		expect(idle).toBe(0);
		await failed.promise;
		expect(errors).toHaveLength(1);
		expect(idle).toBe(1);
	});

	it.skipIf(process.platform === "win32")(
		"calls an idle callback back once dropQueued drops a backlog no write carries",
		async () => {
			await using out = await outputFile();
			using _failing = failNextWrites("EAGAIN");
			vi.useFakeTimers();
			try {
				const sink = fdSink(out.fd);
				sink.write("F".repeat(16 * 1024));
				let idle = 0;
				sink.onIdle?.(() => idle++);
				expect(idle).toBe(0);
				expect(sink.dropQueued?.()).toBe("dropped");
				expect(idle).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"calls an idle callback back once discardQueued drops its queue",
		async () => {
			await using out = await outputFile();
			using _failing = failNextWrites("EAGAIN");
			vi.useFakeTimers();
			try {
				const sink = fdSink(out.fd);
				sink.write("F".repeat(16 * 1024));
				let idle = 0;
				sink.onIdle?.(() => idle++);
				expect(idle).toBe(0);
				sink.discardQueued?.();
				expect(idle).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("reports a stream sink idle at once while its stream still needs drain", () => {
		const { stream, writes, drain } = backpressuredStream();
		const sink = streamSink(stream);
		sink.write("first");
		sink.onDrain(() => sink.write("second"));
		let idle = 0;
		sink.onIdle?.(() => idle++);
		expect(idle).toBe(1);
		drain();
		expect(writes).toEqual(["first", "second"]);
		expect(idle).toBe(1);
	});

	it("settles a flush that a stream sink's drain callback started only once the batch it wrote has drained", async () => {
		const { stream, writes, drain } = backpressuredStream();
		const sink = streamSink(stream);
		sink.write("first");
		let flushed = false;
		sink.onDrain(() => {
			sink.write("second");
			void sink.flush().then(() => {
				flushed = true;
			});
		});
		drain();
		await Promise.resolve();
		expect(writes).toEqual(["first", "second"]);
		expect(flushed).toBe(false);
		drain();
		await Promise.resolve();
		expect(flushed).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"starts no write of its queue while its owner does not admit its writes",
		async () => {
			await using out = await outputFile();
			using held = eagainUntilRelease();
			let open = true;
			vi.useFakeTimers();
			try {
				const sink = fdSink(out.fd, { admits: () => open });
				sink.write("F".repeat(256 * 1024));
				open = false;
				held.release();
				vi.advanceTimersByTime(10);
				expect(held.calls()).toBe(1);
				expect(await out.size()).toBe(0);
				sink.discardQueued?.();
				await sink.flush();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("closes a hyperlink a dropped backlog cut off without moving the cursor", () => {
		const term = KittyTerminal.createSync({ columns: 20, rows: 6, scrollback: 0 });
		term.write("\x1b[4;6H");
		// A dropped backlog can end inside a hyperlink: its OSC never terminated.
		term.write("\x1b]8;;https://example.com/a");
		term.write(`${STREAM_RESET}X`);
		expect({ x: term.cursor.x, y: term.cursor.y }).toEqual({ x: 6, y: 3 });
		expect(term.line(3).trimEnd()).toBe("     X");
		expect(term.cell(5, 3)?.hyperlinkId).toBe(0);
	});
});
