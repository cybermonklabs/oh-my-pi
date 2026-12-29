import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { settle } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import type { TerminalIdentity, TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import { ALT_LEAVE, CURSOR_SHOW, STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { streamSink, type StreamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { activeTerminalDriver, emergencyTerminalRestore, writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { startHost } from "@oh-my-pi/pi-tui/host";
import { UiNode } from "@oh-my-pi/pi-tui/node";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { KittyTerminal } from "kitty-vt-wasm";
import { terminalCapabilities } from "./helpers/Utui1";
import { Vt } from "./driver-output/vt";

const INPUT_RESTORE = "\x1b[?2004l\x1b[?5522l\x1b[<u\x1b[23;0t";
const TITLE_RESTORE = "\x1b]0;\x07\x1b[23;2t";

/** Input restoration still runs when releasing raw mode fails. */
class HandoffInput implements TerminalInput {
	columns = 40;
	rows = 12;
	capabilities = terminalCapabilities();
	identity: TerminalIdentity = {
		id: "kitty",
		multiplexer: null,
		ssh: false,
		conpty: false,
		version: null,
		notify: "osc99",
		richNotifications: false,
	};
	readonly tspExpected = false;
	readonly rearmsPaste = false;
	stopped = false;
	#drained = false;
	#disconnect: ((reason: string) => void) | undefined;
	constructor(
		readonly port: TerminalPort,
		readonly failStop = false,
	) {}
	async start(): Promise<void> {}
	stop(): void {
		if (!this.#drained) this.port.write(INPUT_RESTORE);
		this.stopped = true;
		this.port.write("<release>");
		if (this.failStop) throw new Error("raw mode restore failed");
	}
	async drainInput(flush: () => Promise<void>): Promise<void> {
		this.#drained = true;
		this.port.write(INPUT_RESTORE);
		void flush();
	}
	restoreSequence(): string {
		return INPUT_RESTORE;
	}
	onInput(_listener: (event: InputEvent) => void): () => void {
		return () => {};
	}
	onResize(): () => void {
		return () => {};
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onDisconnect(listener: (reason: string) => void): () => void {
		this.#disconnect = listener;
		return () => {
			this.#disconnect = undefined;
		};
	}
	disconnect(reason: string): void {
		this.#disconnect?.(reason);
	}
	onHelloSettled(): () => void {
		return () => {};
	}
	setTitle(): void {}
	setMouse(): void {}
	refreshAppearance(): void {}
	setProgress(): void {}
	setCursorShape(): void {}
	switchScreen() {
		return { before: "", after: "" };
	}
	async queryCursor() {
		return { row: 0, col: 0 };
	}
	passthrough(sequence: string): string {
		return sequence;
	}
}

/** A discard cannot make later restore bytes arrive while the terminal is not reading. */
class HeldSink implements StreamSink {
	readonly delivered: string[] = [];
	readonly dropped = Promise.withResolvers<void>();
	#queue = "";
	#held = false;
	readonly #waiters: (() => void)[] = [];
	#reset = false;
	#dead = false;
	syncFlushes = 0;
	flushCalls = 0;
	discards = 0;
	write(data: string): void {
		if (this.#dead) return;
		this.#queue += this.#reset ? `${STREAM_RESET}${data}` : data;
		this.#reset = false;
	}
	pending(): number {
		return Buffer.byteLength(this.#queue);
	}
	flush(): Promise<void> {
		this.flushCalls++;
		if (this.#held) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			return promise;
		}
		this.#drain();
		return Promise.resolve();
	}
	onDrain(callback: () => void): void {
		void this.flush().then(callback);
	}
	stall(): void {
		this.#held = true;
	}
	release(): void {
		this.#held = false;
		this.#drain();
	}
	dropQueued(): "dropped" {
		this.#queue = "";
		this.#reset = true;
		this.discards++;
		this.dropped.resolve();
		this.#notifyDrained();
		return "dropped";
	}
	flushSync(): void {
		this.syncFlushes++;
		this.#drain();
	}
	syncWrites(queued: "flush" | "drop"): "flushed" | "dropped" {
		if (queued === "drop") return this.dropQueued();
		this.flushSync();
		return "flushed";
	}
	discard(): void {
		if (this.#dead) return;
		this.#dead = true;
		this.#queue = "";
		this.#reset = false;
		this.discards++;
		this.release();
	}
	#drain(): void {
		if (this.#queue) this.delivered.push(this.#queue);
		this.#queue = "";
		this.#notifyDrained();
	}
	#notifyDrained(): void {
		for (const resolve of this.#waiters.splice(0)) resolve();
	}
}

async function setup(sink: HeldSink, failStop = false) {
	let input: HandoffInput | undefined;
	const driver = createTerminalDriver({
		env: {},
		sink,
		input: port => (input = new HandoffInput(port, failStop)),
	});
	await driver.start();
	await sink.flush();
	return { driver, input: input! };
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("terminal hand-back output ordering", () => {
	it("drains a live backlog without discarding the transcript or restore", async () => {
		const sink = new HeldSink();
		const { driver, input } = await setup(sink);
		driver.present({ viewport: ["last reply", "> input"], cursor: { row: 1, col: 7 } });
		await driver.stop();
		const output = sink.delivered.join("");
		expect(sink.discards).toBe(0);
		expect(output).toContain("last reply");
		expect(output).toContain(INPUT_RESTORE);
		expect(output.indexOf("last reply")).toBeLessThan(output.indexOf(INPUT_RESTORE));
		expect(sink.pending()).toBe(0);
		expect(input.stopped).toBe(true);
	});

	it.each([false, true])(
		"waits for the restore after discarding a stalled backlog (raw-mode error %s)",
		async failStop => {
			vi.useFakeTimers();
			const sink = new HeldSink();
			const { driver, input } = await setup(sink, failStop);
			sink.stall();
			driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
			let finished = false;
			const stopping = driver.stop().then(
				() => {
					finished = true;
					return undefined;
				},
				error => {
					finished = true;
					return error as Error;
				},
			);
			try {
				for (let turn = 0; turn < 24; turn++) {
					vi.advanceTimersByTime(200);
					await Promise.resolve();
				}
				expect(sink.discards).toBe(1);
				expect(input.stopped).toBe(true);
				expect(finished).toBe(false);
				sink.release();
				const error = await stopping;
				if (failStop) expect(error?.message).toContain("raw mode restore failed");
				else expect(error).toBeUndefined();
				const hint = "Resume this session with omp --resume test";
				const output = `${sink.delivered.join("")}${hint}`;
				expect(output).toContain(STREAM_RESET);
				expect(output).toContain(ALT_LEAVE);
				expect(output).toContain(CURSOR_SHOW);
				expect(output.indexOf(INPUT_RESTORE)).toBeLessThan(output.indexOf(hint));
				expect(sink.pending()).toBe(0);
				const before = sink.delivered.join("");
				driver.writeRaw("late frame");
				expect(sink.delivered.join("")).toBe(before);
			} finally {
				sink.release();
				await stopping;
			}
		},
	);

	it("preserves the application-owned title pop after one pre-handoff discard", async () => {
		vi.useFakeTimers();
		const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const sink = new HeldSink();
		const { driver } = await setup(sink);
		sink.stall();
		driver.writeRaw("x".repeat(100_000));
		const bytes = sink.pending();
		const settling = driver.settleOutput();
		vi.advanceTimersByTime(1000);
		expect(await settling).toBe(false);
		writeTerminalSequence(TITLE_RESTORE);
		const stopping = driver.stop();
		try {
			for (let turn = 0; turn < 24; turn++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
			}
			expect(sink.discards).toBe(1);
			expect(warning).toHaveBeenCalledWith("Discarded undelivered terminal output at a terminal handoff", {
				bytes,
			});
			sink.release();
			await stopping;
			const output = sink.delivered.join("");
			expect(output.split(TITLE_RESTORE)).toHaveLength(2);
			expect(output.indexOf(STREAM_RESET)).toBeLessThan(output.indexOf(TITLE_RESTORE));
			expect(output.indexOf(TITLE_RESTORE)).toBeLessThan(output.indexOf(INPUT_RESTORE));
		} finally {
			sink.release();
			await stopping;
		}
	});

	it("waits a second time, without a second discard, when the terminal still does not read", async () => {
		vi.useFakeTimers();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const sink = new HeldSink();
		const { driver } = await setup(sink);
		sink.stall();
		driver.present({ viewport: ["reply"], cursor: null });
		for (const written of ["", TITLE_RESTORE]) {
			if (written) writeTerminalSequence(written);
			const settling = driver.settleOutput();
			vi.advanceTimersByTime(1000);
			expect(await settling).toBe(false);
		}
		driver.present({ viewport: ["late frame"], cursor: null });
		sink.release();
		await driver.stop();
		const output = sink.delivered.join("");
		expect(sink.discards).toBe(1);
		expect(output.split(TITLE_RESTORE)).toHaveLength(2);
		expect(output).not.toContain("late frame");
	});

	it("draws from the viewport's own row once the terminal reads again after a discard cut a frame", async () => {
		vi.useFakeTimers();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const term = KittyTerminal.createSync({ columns: 40, rows: 12, scrollback: 100 });
		term.write("$ ls\r\nfile\r\n$ omp\r\n");
		const sink = new HeldSink();
		const driver = createTerminalDriver({
			env: {},
			sink,
			input: port => {
				const input = new HandoffInput(port);
				input.queryCursor = async () => ({ row: 3, col: 0 });
				return input;
			},
		});
		await driver.start();
		driver.present({ viewport: ["reply", "editor"], cursor: { row: 1, col: 0 } });
		await sink.flush();
		sink.stall();
		driver.present({ viewport: ["reply", "goes", "on", "editor"], cursor: { row: 3, col: 0 } });
		const settling = driver.settleOutput();
		vi.advanceTimersByTime(1000);
		expect(await settling).toBe(false);
		// The part of the frame the terminal had read before the cut left its cursor in the middle of the viewport.
		sink.delivered.push("\x1b[8;5Hcut");
		const again = driver.settleOutput();
		vi.advanceTimersByTime(500);
		sink.release();
		expect(await again).toBe(true);

		driver.present({
			history: { id: 1, rows: ["reply", "goes", "on"] },
			viewport: ["end"],
			cursor: null,
			flush: true,
		});
		await driver.stop();

		term.write(sink.delivered.join("").replaceAll(INPUT_RESTORE, "").replaceAll("<release>", ""));
		const rows = term.dump({ history: true }).split("\n");
		expect(rows.map(row => row.trimEnd()).filter(Boolean)).toEqual([
			"$ ls",
			"file",
			"$ omp",
			"reply",
			"goes",
			"on",
			"end",
		]);
		expect(term.cursor).toMatchObject({ x: 0, y: 7, visible: true });
	});

	it("retires the shutdown history when the terminal reads again before the stop", async () => {
		vi.useFakeTimers();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const sink = new HeldSink();
		const surface = createSurface(() => ({ main: new UiNode("rows", { lines: ["unretired reply"] }) }));
		const host = await startHost({
			surface,
			theme: () => PLAIN_THEME,
			native: false,
			driver: { env: {}, sink, input: port => new HandoffInput(port) },
		});
		await sink.flush();
		const node = surface.main()[0]!;
		settle(node);
		sink.stall();
		host.driver.writeRaw("x".repeat(100_000));
		// The order of `InteractiveMode.shutdown`: settle, give the title back, stop.
		const settling = host.driver.settleOutput();
		vi.advanceTimersByTime(1000);
		expect(await settling).toBe(false);
		writeTerminalSequence(TITLE_RESTORE);
		const before = sink.delivered.length;
		const stopping = host.stop();
		try {
			vi.advanceTimersByTime(500);
			expect(host.retired(node)).toBe(false);
			sink.release();
			await stopping;
			const output = sink.delivered.slice(before).join("");
			expect(host.retired(node)).toBe(true);
			expect(output.indexOf("unretired reply")).toBeGreaterThan(output.indexOf(TITLE_RESTORE));
			expect(output.indexOf(TITLE_RESTORE)).toBeGreaterThan(-1);
			expect(sink.discards).toBe(1);
		} finally {
			sink.release();
			await stopping;
			surface.dispose();
		}
	});

	it("replays a fullscreen leave and its keyboard restoration when settling drops the close", async () => {
		vi.useFakeTimers();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const sink = new HeldSink();
		const { driver, input } = await setup(sink);
		vi.spyOn(input, "switchScreen")
			.mockReturnValueOnce({ before: "", after: "\x1b[>1u" })
			.mockReturnValueOnce({ before: "\x1b[<u", after: "\x1b[=1;1u" });
		driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		await sink.flush();
		sink.stall();
		driver.present({ viewport: ["reply"], cursor: null });
		const settling = driver.settleOutput();
		vi.advanceTimersByTime(1000);
		expect(await settling).toBe(false);
		// The dropped flush's watcher has now run; stop cannot recover the leave from that state.
		await Promise.resolve();
		writeTerminalSequence(TITLE_RESTORE);
		const stopping = driver.stop();
		try {
			sink.release();
			await stopping;
			const output = sink.delivered.join("");
			const leaveAt = output.indexOf(ALT_LEAVE);
			const altPopAt = output.indexOf("\x1b[<u");
			const mainFlagsAt = output.indexOf("\x1b[=1;1u");
			const mainPopAt = output.indexOf("\x1b[<u", altPopAt + 1);
			expect(sink.discards).toBe(1);
			expect(output.split(ALT_LEAVE)).toHaveLength(2);
			expect(altPopAt).toBeGreaterThan(-1);
			expect(altPopAt).toBeLessThan(leaveAt);
			expect(mainFlagsAt).toBeGreaterThan(leaveAt);
			expect(mainPopAt).toBeGreaterThan(mainFlagsAt);
			expect(output.indexOf(TITLE_RESTORE)).toBeGreaterThan(mainFlagsAt);
			expect(output.indexOf(INPUT_RESTORE)).toBeGreaterThan(output.indexOf(TITLE_RESTORE));
			const term = KittyTerminal.createSync({ columns: 40, rows: 12, scrollback: 0 });
			term.write(output);
			expect(term.isMainScreen).toBe(true);
			expect(term.cursor.visible).toBe(true);
		} finally {
			sink.release();
			await stopping;
		}
	});

	it.each([1, 64 * 1024, 64 * 1024 + 1])(
		"does not retire shutdown history behind a stalled %s-byte pre-stop backlog",
		async bytes => {
			vi.useFakeTimers();
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const sink = new HeldSink();
			const surface = createSurface(() => ({ main: new UiNode("rows", { lines: ["unretired reply"] }) }));
			const host = await startHost({
				surface,
				theme: () => PLAIN_THEME,
				native: false,
				driver: { env: {}, sink, input: port => new HandoffInput(port) },
			});
			await sink.flush();
			const node = surface.main()[0]!;
			settle(node);
			expect(host.retired(node)).toBe(false);
			const acknowledged: string[] = [];
			host.onFrame(frame => {
				acknowledged.push(...frame.history);
			});
			sink.stall();
			host.driver.writeRaw("x".repeat(bytes));
			expect(sink.pending()).toBe(bytes);
			const stopping = host.stop();
			const alsoStopping = host.stop();
			try {
				for (let turn = 0; turn < 12; turn++) {
					vi.advanceTimersByTime(200);
					await Promise.resolve();
				}
				expect(host.retired(node)).toBe(false);
				expect(acknowledged).toEqual([]);
				sink.release();
				await Promise.all([stopping, alsoStopping]);
				expect(host.retired(node)).toBe(false);
				expect(acknowledged).toEqual([]);
			} finally {
				sink.release();
				await Promise.all([stopping, alsoStopping]);
				surface.dispose();
			}
		},
	);

	it.each([false, true])("synchronously drains the emergency restore (raw-mode error %s)", async failStop => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const sink = new HeldSink();
		const { driver, input } = await setup(sink, failStop);
		sink.stall();
		driver.writeRaw("accepted before emergency");
		driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		emergencyTerminalRestore();
		const output = sink.delivered.join("");
		expect(input.stopped).toBe(true);
		expect(sink.syncFlushes).toBe(1);
		expect(sink.pending()).toBe(0);
		expect(sink.discards).toBe(0);
		expect(output).toContain("accepted before emergency");
		expect(output).toContain("modal");
		expect(output).toContain(ALT_LEAVE);
		expect(output).toContain(CURSOR_SHOW);
		expect(output).toContain(INPUT_RESTORE);
		expect(output).toContain("<release>");
		driver.writeRaw("late frame");
		expect(sink.delivered.join("")).toBe(output);
		sink.release();
	});

	it.each([false, true])(
		"drains an ordinary stop after releasing terminal ownership (raw-mode error %s)",
		async failStop => {
			vi.useFakeTimers();
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const sink = new HeldSink();
			const { driver, input } = await setup(sink, failStop);
			sink.stall();
			driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
			let finished = false;
			const stopping = driver.stop().then(
				() => {
					finished = true;
					return undefined;
				},
				error => {
					finished = true;
					return error as Error;
				},
			);
			try {
				for (let turn = 0; turn < 24; turn++) {
					vi.advanceTimersByTime(200);
					await Promise.resolve();
				}
				expect(input.stopped).toBe(true);
				expect(activeTerminalDriver()).toBeNull();
				expect(finished).toBe(false);
				emergencyTerminalRestore();
				const output = sink.delivered.join("");
				expect(sink.syncFlushes).toBe(1);
				expect(sink.pending()).toBe(0);
				expect(output).toContain(ALT_LEAVE);
				expect(output).toContain(CURSOR_SHOW);
				expect(output).toContain(INPUT_RESTORE);
				expect(output).toContain("<release>");
				const error = await stopping;
				if (failStop) expect(error?.message).toContain("raw mode restore failed");
				else expect(error).toBeUndefined();
				emergencyTerminalRestore();
				expect(sink.syncFlushes).toBe(1);
				expect(sink.delivered.join("")).toBe(output);
			} finally {
				sink.release();
				await stopping;
			}
		},
	);

	it("drops a disconnected backlog once, with no output, synchronous writes, or flush waits", async () => {
		const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const sink = new HeldSink();
		const { driver, input } = await setup(sink);
		sink.stall();
		driver.writeRaw("undelivered");
		const before = sink.delivered.join("");
		const flushCalls = sink.flushCalls;
		const undeliveredBytes = sink.pending();
		input.disconnect("stdin ended");
		input.disconnect("stdin closed");
		driver.present({ viewport: ["late frame"], cursor: null });
		driver.writeRaw("late raw output");
		driver.setTitle("late title");
		driver.setProgress(true);
		driver.setMouse("off");
		driver.restoreNow();
		await driver.stop();
		expect(sink.discards).toBe(1);
		expect(sink.flushCalls).toBe(flushCalls);
		expect(sink.syncFlushes).toBe(0);
		expect(sink.pending()).toBe(0);
		expect(sink.delivered.join("")).toBe(before);
		expect(warning).toHaveBeenCalledWith("pi-tui: terminal disconnected; stopping", {
			reason: "stdin ended",
			error: undefined,
			undeliveredBytes,
		});
	});

	it.skipIf(process.platform === "win32")(
		"encodes a lone surrogate without swallowing the next character",
		async () => {
			const dir = TempDir.createSync("@terminal-output-encoding-");
			const file = dir.join("output");
			const fd = fs.openSync(file, "w");
			try {
				const sink = streamSink({ isTTY: true, fd, write: () => true, once: () => {} });
				sink.write("[a\uD800b]");
				await sink.flush();
				expect(await Bun.file(file).text()).toBe("[a\uFFFDb]");
			} finally {
				fs.closeSync(fd);
				await dir.remove();
			}
		},
	);

	it("repositions the shell after visible content when a cut frame moved the hardware cursor", () => {
		const vt = new Vt({ columns: 40, rows: 12 });
		vt.present({ viewport: Array.from({ length: 8 }, (_, i) => `row-${i}`), cursor: { row: 7, col: 3 } });
		vt.writer.stop();
		// A discarded frame's prefix may have moved the real cursor after the original stop was queued.
		vt.term.write("\x1b[3;5H");
		vt.writer.reemitRestore();
		expect(vt.term.cursor).toMatchObject({ x: 0, y: 8, visible: true });
	});
});
