import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import type { TerminalIdentity, TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import { ALT_LEAVE, CURSOR_SHOW, STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { streamSink, type StreamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { TempDir } from "@oh-my-pi/pi-utils";
import { terminalCapabilities } from "./helpers/Utui1";
import { Vt } from "./driver-output/vt";

const INPUT_RESTORE = "\x1b[?2004l\x1b[?5522l\x1b[<u\x1b[23;0t";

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
	constructor(
		readonly port: TerminalPort,
		readonly failStop = false,
	) {}
	async start(): Promise<void> {}
	stop(): void {
		this.stopped = true;
		this.port.write("<release>");
		if (this.failStop) throw new Error("raw mode restore failed");
	}
	async drainInput(flush: () => Promise<void>): Promise<void> {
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
	onDisconnect(): () => void {
		return () => {};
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
	#gate: PromiseWithResolvers<void> | undefined;
	#reset = false;
	discards = 0;
	write(data: string): void {
		this.#queue += this.#reset ? `${STREAM_RESET}${data}` : data;
		this.#reset = false;
	}
	pending(): number {
		return Buffer.byteLength(this.#queue);
	}
	async flush(): Promise<void> {
		if (this.#gate) await this.#gate.promise;
		if (this.#queue) this.delivered.push(this.#queue);
		this.#queue = "";
	}
	onDrain(callback: () => void): void {
		void this.flush().then(callback);
	}
	stall(): void {
		this.#gate = Promise.withResolvers<void>();
	}
	release(): void {
		const gate = this.#gate;
		this.#gate = undefined;
		gate?.resolve();
	}
	dropQueued(): "dropped" {
		this.#queue = "";
		this.#reset = true;
		this.discards++;
		this.dropped.resolve();
		return "dropped";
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

afterEach(() => vi.useRealTimers());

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
