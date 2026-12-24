import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { InputEvent, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { activeTerminalDriver, holdsTerminal } from "@oh-my-pi/pi-tui/driver/session";
import type { ScreenSwitch, TerminalIdentity, TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import { ALT_LEAVE, AUTOWRAP_ON, CURSOR_SHOW, STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { streamSink, type StreamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { jamoWidth, setJamoWidth } from "@oh-my-pi/pi-tui/text/width";
import { KittyTerminal } from "kitty-vt-wasm";

import { terminalCapabilities } from "../helpers/Utui1";

/** An input half that records its lifecycle and lets the test fire resizes. */
class FakeInput implements TerminalInput {
	columns = 20;
	rows = 6;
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
	readonly log: string[] = [];
	readonly #port: TerminalPort;
	readonly #resize = new Set<(columns: number, rows: number) => void>();
	#input: ((event: InputEvent) => void) | undefined;

	constructor(port: TerminalPort) {
		this.#port = port;
	}

	/** Held here, once its modes are out, while set. */
	startGate: Promise<void> | undefined;

	async start(): Promise<void> {
		this.log.push("start");
		this.#port.write("<modes>");
		await this.startGate;
	}

	async stop(options?: { readonly terminal?: boolean }): Promise<void> {
		if (options?.terminal === false) {
			this.log.push("release");
			return;
		}
		this.log.push("stop");
		this.#port.write("<restore>");
	}
	drainInput?: (flush: () => Promise<void>) => Promise<void>;
	restoreSequence?: () => string;

	onInput(listener: (event: InputEvent) => void): () => void {
		this.#input = listener;
		return () => {
			this.#input = undefined;
		};
	}

	input(event: InputEvent): void {
		this.#input?.(event);
	}

	onResize(listener: (columns: number, rows: number) => void): () => void {
		this.#resize.add(listener);
		return () => this.#resize.delete(listener);
	}

	onCapabilities(_listener: (capabilities: TerminalCapabilities) => void): () => void {
		return () => {};
	}

	rearmsPaste = false;
	readonly #disconnect = new Set<(reason: string) => void>();
	onDisconnect(listener: (reason: string) => void): () => void {
		this.#disconnect.add(listener);
		return () => this.#disconnect.delete(listener);
	}
	disconnect(reason: string): void {
		for (const listener of this.#disconnect) listener(reason);
	}
	readonly tspExpected = false;
	onHelloSettled(): () => void {
		return () => {};
	}
	setTitle(): void {}
	setMouse(): void {}
	refreshAppearance(): void {}
	setProgress(): void {}
	setCursorShape(): void {}

	switchScreen(alternate: boolean): ScreenSwitch {
		return alternate
			? { before: "<alt-before>", after: "<alt-after>" }
			: { before: "<main-before>", after: "<main-after>" };
	}

	async queryCursor(): Promise<{ row: number; col: number } | null> {
		return { row: 0, col: 0 };
	}

	passthrough(sequence: string): string {
		return sequence;
	}

	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		for (const listener of this.#resize) listener(columns, rows);
	}
}

async function setup(
	identity: Partial<TerminalIdentity> = {},
	sink: Partial<StreamSink> = {},
	env: Record<string, string> = {},
	prepare?: (driver: TerminalDriver, input: FakeInput) => void,
) {
	let out = "";
	let input: FakeInput | undefined;
	const driver = createTerminalDriver({
		env,
		sink: {
			write: data => {
				out += data;
			},
			flush: async () => {},
			...sink,
		},
		input: port => {
			input = new FakeInput(port);
			input.identity = { ...input.identity, ...identity };
			return input;
		},
	});

	prepare?.(driver, input!);
	await driver.start();
	return { driver, input: input!, output: () => out };
}

/**
 * A terminal that reads nothing until `drain()`, which reads all it was sent. Its queue follows `streamSink`'s
 * contract, callback timing included: a read, `syncWrites`, `dropQueued` or `discardQueued` resolves the drain and
 * flush waiters synchronously, then the idle waiters if nothing is queued after them; `syncWrites("drop")` writes a
 * queued tail of at most 8 KiB and an idle `dropQueued()` keeps one queued.
 */
function unreadSink(): {
	readonly sink: StreamSink;
	readonly delivered: () => string;
	readonly queued: () => string;
	readonly drain: () => void;
} {
	let queued = "";
	let synced = false;
	let delivered = "";
	let waiters: (() => void)[] = [];
	let idlers: (() => void)[] = [];
	const settle = (): void => {
		const settled = waiters;
		waiters = [];
		for (const waiter of settled) waiter();
		// Nothing is ever in flight here: idle means nothing queued once the drain callbacks ran.
		if (queued.length > 0) return;
		const idle = idlers;
		idlers = [];
		for (const idler of idle) idler();
	};
	const sink: StreamSink = {
		write: data => {
			if (synced) delivered += data;
			else queued += data;
		},
		flush: () => {
			if (queued.length === 0) return Promise.resolve();
			const flushed = Promise.withResolvers<void>();
			waiters.push(flushed.resolve);
			return flushed.promise;
		},
		pending: () => queued.length,
		onDrain: callback => {
			if (queued.length === 0) callback();
			else waiters.push(callback);
		},
		onIdle: callback => {
			if (queued.length === 0) {
				callback();
				return () => {};
			}
			idlers.push(callback);
			return () => {
				idlers = idlers.filter(idler => idler !== callback);
			};
		},
		syncWrites: policy => {
			synced = true;
			const kept = policy === "flush" || queued.length <= 8 * 1024;
			const result = kept || queued.length === 0 ? "flushed" : "dropped";
			if (kept) delivered += queued;
			queued = "";
			settle();
			return result;
		},
		dropQueued: () => {
			if (queued.length <= 8 * 1024) return "flushed";
			queued = "";
			settle();
			return "dropped";
		},
		discardQueued: () => {
			queued = "";
			settle();
		},
		asyncWrites: () => {
			synced = false;
		},
	};
	return {
		sink,
		delivered: () => delivered,
		queued: () => queued,
		drain: () => {
			delivered += queued;
			queued = "";
			settle();
		},
	};
}

/**
 * A real `streamSink` on a file. `holdNext()` makes the OS hold the next fd write: its bytes land at once, but its
 * completion callback waits for `release()`, as a write the OS still holds does.
 */
function heldFileSink() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-driver-held-"));
	const file = path.join(dir, "out.bin");
	const fd = fs.openSync(file, "a");
	const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd });
	const released = Promise.withResolvers<void>();
	const submitted = Promise.withResolvers<void>();
	const writes = vi.spyOn(fs, "write");
	return {
		sink,
		size: () => fs.statSync(file).size,
		text: () => fs.readFileSync(file, "utf8"),
		holdNext: (): Promise<void> => {
			writes.mockImplementationOnce(
				Object.assign(
					(...args: unknown[]) => {
						const callback = args.at(-1);
						if (typeof callback !== "function") throw new Error("fs.write without a callback");
						const written: unknown = Reflect.apply(fs.writeSync, fs, args.slice(0, -1));
						void released.promise.then(() => Reflect.apply(callback, undefined, [null, written, args[1]]));
						submitted.resolve();
					},
					{ __promisify__: fs.write.__promisify__ },
				),
			);
			return submitted.promise;
		},
		release: () => released.resolve(),
		cleanup: () => {
			released.resolve();
			writes.mockRestore();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/**
 * `sink` with its idle waits counted. A wait is live from `onIdle` until the sink runs its callback or the caller
 * cancels it: a live wait is a callback the sink still holds. `ran` counts the callbacks the sink ran.
 */
function countedIdle(sink: StreamSink): { readonly sink: StreamSink; readonly idle: { live: number; ran: number } } {
	const idle = { live: 0, ran: 0 };
	const onIdle = sink.onIdle!;
	return {
		sink: {
			...sink,
			onIdle: callback => {
				let live = true;
				idle.live++;
				const end = (): void => {
					if (!live) return;
					live = false;
					idle.live--;
				};
				const cancel = onIdle(() => {
					idle.ran++;
					end();
					callback();
				});
				return () => {
					end();
					cancel();
				};
			},
		},
		idle,
	};
}

describe("createTerminalDriver", () => {
	it("routes the input half's bytes and frames through one sink, in order", async () => {
		const { driver, input, output } = await setup();

		expect(driver.present({ history: { id: 1, rows: ["done"] }, viewport: ["live"], cursor: null })).toBe(1);
		await driver.stop();
		const bytes = output();
		expect(bytes.indexOf("<modes>")).toBeLessThan(bytes.indexOf("done"));
		expect(bytes.indexOf("done")).toBeLessThan(bytes.indexOf("<restore>"));
		expect(input.log).toEqual(["start", "stop"]);
	});

	it("wraps alternate-screen switches in the input half's per-screen bytes", async () => {
		const { driver, output } = await setup();

		driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		driver.present({ viewport: ["live"], cursor: null });
		expect(output()).toContain("<alt-before>\x1b[?1049h<alt-after>");
		expect(output()).toContain("<main-before>\x1b[?1049l<main-after>");
	});

	it("delivers an input event only to listeners subscribed before it and still subscribed at their turn", async () => {
		const { driver, input } = await setup();

		const seen: string[] = [];
		const label = (event: InputEvent) => (event.type === "osc" ? event.raw : event.type);
		// The first listener opens a page (a new listener) and closes another, as Esc Esc's rewind does.
		let unsubscribeLate: () => void = () => {};
		driver.onInput(event => {
			seen.push(`opener:${label(event)}`);
			if (label(event) !== "first") return;
			driver.onInput(next => seen.push(`page:${label(next)}`));
			unsubscribeLate();
		});
		unsubscribeLate = driver.onInput(event => seen.push(`closed:${label(event)}`));
		input.input({ type: "osc", raw: "first" });
		input.input({ type: "osc", raw: "second" });
		expect(seen).toEqual(["opener:first", "opener:second", "page:second"]);
		await driver.stop();
	});

	it("forwards resizes and asks replay listeners for the ledger after a display reset", async () => {
		const { driver, input } = await setup();

		const sizes: string[] = [];
		let replays = 0;
		driver.onResize((columns, rows) => sizes.push(`${columns}x${rows}`));
		driver.onReplay(() => replays++);
		input.resize(30, 8);
		expect(sizes).toEqual(["30x8"]);
		driver.resetDisplay();
		expect(replays).toBe(1);
		await driver.stop();
	});
});

describe("createTerminalDriver terminal quirks", () => {
	it("re-asserts bracketed paste ahead of every write while the input half asks for it", async () => {
		const { driver, input, output } = await setup();

		input.rearmsPaste = true;
		driver.writeRaw("<x>");
		expect(output().endsWith("\x1b[?2004h<x>")).toBe(true);
	});

	it("sets the terminal's Hangul jamo width on start", async () => {
		try {
			await (await setup({ id: "ghostty" })).driver.stop();
			expect(jamoWidth()).toBe(2);
			await (await setup({ id: "warp" })).driver.stop();
			expect(jamoWidth()).toBe(1);
			// Paradev drops TERM_PROGRAM but draws jamo at two cells (xterm.js, Unicode 11).
			await (await setup({ id: "trueColor" }, {}, { SUPERSET_TERMINAL_ID: "term-1" })).driver.stop();
			expect(jamoWidth()).toBe(2);
		} finally {
			setJamoWidth("platform");
		}
	});

	it("leaves the jamo width to a driver started while an earlier one was still starting", async () => {
		const held = Promise.withResolvers<void>();
		try {
			const starting = setup({ id: "ghostty" }, {}, {}, (_driver, input) => {
				input.startGate = held.promise;
			});
			const second = await setup({ id: "warp" });
			expect(jamoWidth()).toBe(1);
			held.resolve();
			const first = await starting;
			expect(jamoWidth()).toBe(1);
			await second.driver.stop();
			await first.driver.stop();
		} finally {
			setJamoWidth("platform");
		}
	});

	it("leaves the terminal to a driver started since when an earlier one stops", async () => {
		const drained = vi.fn(async (flush: () => Promise<void>) => {
			await flush();
		});
		const first = await setup({}, {}, {}, (_driver, input) => {
			input.drainInput = drained;
		});
		const second = await setup();
		const before = first.output().length;
		await first.driver.stop();
		expect(first.output().slice(before)).toBe("");
		expect(drained).not.toHaveBeenCalled();
		expect(first.input.log).toEqual(["start", "release"]);
		expect(activeTerminalDriver()).toBe(second.driver);
		await second.driver.stop();
		expect(second.input.log).toEqual(["start", "stop"]);
	});

	it("leaves the output it still had queued unwritten when it stops after a driver started since", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		first.driver.present({ viewport: ["inline"], cursor: null });
		const second = await setup();
		await first.driver.stop();
		unread.drain();
		expect(unread.delivered()).toBe("");
		expect(first.input.log).toEqual(["start", "release"]);
		await second.driver.stop();
	});

	it("writes no restore after its stalled output wait when a driver started meanwhile owns the terminal", async () => {
		vi.useFakeTimers();
		try {
			const unread = unreadSink();
			const first = await setup({}, unread.sink, {}, (_driver, input) => {
				input.drainInput = async flush => {
					void flush();
				};
				input.restoreSequence = () => "<input-restore>";
			});
			first.driver.present({ viewport: ["inline"], cursor: null });
			const stopping = first.driver.stop();
			const second = await setup();
			for (let i = 0; i < 18; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
			}
			await stopping;
			expect(unread.delivered()).toBe("");
			expect(activeTerminalDriver()).toBe(second.driver);
			await second.driver.stop();
			unread.drain();
			expect(unread.delivered()).toBe("");
		} finally {
			vi.useRealTimers();
		}
	});

	it("writes nothing over a driver started meanwhile when restoreNow interrupts its hand-back", async () => {
		const drained = Promise.withResolvers<void>();
		const unread = unreadSink();
		const first = await setup({}, unread.sink, {}, (_driver, input) => {
			input.drainInput = async () => drained.promise;
			input.restoreSequence = () => "<input-restore>";
		});
		first.driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		const stopping = first.driver.stop();
		const second = await setup();
		first.driver.restoreNow();
		expect(unread.delivered()).toBe("");
		drained.resolve();
		unread.drain();
		await stopping;
		expect(unread.delivered()).toBe("");
		expect(activeTerminalDriver()).toBe(second.driver);
		await second.driver.stop();
	});

	it("writes nothing over a driver started since when restoreNow reaches the one it replaced", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		first.driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		const second = await setup();
		first.driver.restoreNow();
		expect(unread.delivered()).toBe("");
		expect(first.input.log).toEqual(["start", "release"]);
		expect(activeTerminalDriver()).toBe(second.driver);
		unread.drain();
		await second.driver.stop();
	});

	it("writes nothing when restoreNow reaches a driver that a successor replaced and then released", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		first.driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		const second = await setup();
		await second.driver.stop();
		expect(activeTerminalDriver()).toBeNull();
		first.driver.restoreNow();
		expect(unread.delivered()).toBe("");
		expect(first.input.log).toEqual(["start", "release"]);
		unread.drain();
	});

	it("writes nothing from its renderer's teardown when restoreNow reaches a driver started since replaced", async () => {
		let written = "";
		const renderer = { stop: () => {} };
		const first = createTerminalDriver(
			{
				env: {},
				sink: { write: data => void (written += data), flush: async () => {} },
				input: port => new FakeInput(port),
			},
			() => renderer.stop(),
		);
		renderer.stop = () => first.writeRaw("<surface-close>");
		await first.start();
		const second = await setup();
		const before = written.length;
		first.restoreNow();
		expect(written.slice(before)).toBe("");
		await second.driver.stop();
	});

	it("lets the owner's renderer teardown write when restoreNow reaches the owner", async () => {
		let written = "";
		const renderer = { stop: () => {} };
		const driver = createTerminalDriver(
			{
				env: {},
				sink: { write: data => void (written += data), flush: async () => {} },
				input: port => new FakeInput(port),
			},
			() => renderer.stop(),
		);
		renderer.stop = () => driver.writeRaw("<surface-close>");
		await driver.start();
		driver.restoreNow();
		expect(written).toContain("<surface-close>");
	});

	it("writes none of a frame's unsent remainder once a driver started since claims the terminal", async () => {
		const held = heldFileSink();
		try {
			const first = await setup({}, held.sink);
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			const stopping = first.driver.stop();
			const second = await setup();
			const claimed = held.size();
			held.release();
			await stopping;
			await held.sink.flush();
			expect(held.size()).toBe(claimed);
			expect(held.text()).not.toContain("<restore>");
			await second.driver.stop();
		} finally {
			held.cleanup();
		}
	});

	it("writes no replay over a driver that claims after restoreNow left a write in flight", async () => {
		const held = heldFileSink();
		try {
			const first = await setup({}, held.sink);
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			first.driver.restoreNow();
			const second = await setup();
			const claimed = held.size();
			held.release();
			await held.sink.flush();
			expect(held.size()).toBe(claimed);
			await second.driver.stop();
		} finally {
			held.cleanup();
		}
	});

	it("writes no replay over a driver that claims after restoreNow interrupted a stop with a write in flight", async () => {
		const held = heldFileSink();
		const drained = Promise.withResolvers<void>();
		try {
			const first = await setup({}, held.sink, {}, (_driver, input) => {
				input.drainInput = async () => drained.promise;
			});
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			const stopping = first.driver.stop();
			first.driver.restoreNow();
			drained.resolve();
			await stopping;
			const second = await setup();
			const claimed = held.size();
			held.release();
			await held.sink.flush();
			expect(held.size()).toBe(claimed);
			await second.driver.stop();
		} finally {
			drained.resolve();
			held.cleanup();
		}
	});

	it("leaves no idle callback in its sink once a driver started since claims after restoreNow left a write in flight", async () => {
		const held = heldFileSink();
		const counted = countedIdle(held.sink);
		try {
			const first = await setup({}, counted.sink);
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			first.driver.restoreNow();
			// The hand-back waits for the sink to go idle.
			expect(counted.idle.live).toBe(1);
			const second = await setup();
			expect(counted.idle.live).toBe(0);
			held.release();
			await held.sink.flush();
			expect(counted.idle.ran).toBe(0);
			await second.driver.stop();
		} finally {
			held.cleanup();
		}
	});

	it("leaves no idle callback in its sink when its hand-back ends after a driver started since claimed", async () => {
		vi.useFakeTimers();
		const held = heldFileSink();
		const counted = countedIdle(held.sink);
		try {
			const first = await setup({}, counted.sink, {}, (_driver, input) => {
				input.drainInput = async flush => {
					void flush();
				};
			});
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			let stopped = false;
			const stopping = first.driver.stop().then(() => {
				stopped = true;
			});
			const second = await setup();
			// The hand-back gives up waiting while the OS still holds the write.
			for (let i = 0; i < 40 && !stopped; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
				await Promise.resolve();
			}
			await stopping;
			expect(counted.idle.live).toBe(0);
			held.release();
			await held.sink.flush();
			expect(counted.idle.ran).toBe(0);
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
			held.cleanup();
		}
	});

	it("ends a driver's hold once the write its restoreNow left in flight completes", async () => {
		const held = heldFileSink();
		const counted = countedIdle(held.sink);
		try {
			const first = await setup({}, counted.sink);
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			first.driver.restoreNow();
			expect(holdsTerminal(first.driver)).toBe(true);
			held.release();
			await held.sink.flush();
			expect(counted.idle.ran).toBe(1);
			expect(holdsTerminal(first.driver)).toBe(false);
		} finally {
			held.cleanup();
		}
	});

	it("queues nothing from a repaint its discarded backlog's drain starts when a driver started since claims", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		const repaint = () => first.driver.present({ viewport: ["repaint"], cursor: null });
		first.driver.onResize(repaint);
		// A backlog the terminal has not read: the next frame waits for its drain, then repaints.
		first.driver.writeRaw("x".repeat(64 * 1024 + 1));
		repaint();
		const second = await setup();
		expect(unread.queued()).toBe("");
		expect(unread.delivered()).toBe("");
		await second.driver.stop();
	});

	it("writes nothing more once a driver started since claims the terminal while it still runs", async () => {
		const first = await setup();
		const second = await setup();
		const before = first.output().length;
		first.driver.writeRaw("<late>");
		first.driver.present({ viewport: ["late frame"], cursor: null });
		expect(first.output().slice(before)).toBe("");
		await second.driver.stop();
	});

	it("forgets a driver as the terminal's holder once its hand-back finished", async () => {
		const { driver } = await setup();
		expect(holdsTerminal(driver)).toBe(true);
		await driver.stop();
		expect(holdsTerminal(driver)).toBe(false);
	});

	it("writes none of the tail its hand-back left queued once a driver started since claims the terminal", async () => {
		vi.useFakeTimers();
		try {
			const unread = unreadSink();
			const first = await setup({}, unread.sink, {}, (_driver, input) => {
				input.drainInput = async flush => {
					void flush();
				};
			});
			first.driver.present({ viewport: ["inline"], cursor: null });
			let stopped = false;
			const stopping = first.driver.stop().then(() => {
				stopped = true;
			});
			for (let i = 0; i < 40 && !stopped; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
				await Promise.resolve();
			}
			await stopping;
			// The terminal read nothing: the hand-back gave up waiting and left its tail queued.
			expect(unread.queued()).not.toBe("");
			const second = await setup();
			unread.drain();
			expect(unread.delivered()).toBe("");
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps holding the terminal while its sink still writes a batch a drain callback queued", async () => {
		vi.useFakeTimers();
		const held = heldFileSink();
		try {
			const first = await setup({}, held.sink, {}, (_driver, input) => {
				input.drainInput = async flush => {
					void flush();
				};
			});
			await held.sink.flush();
			const submitted = held.holdNext();
			first.driver.writeRaw("F".repeat(256 * 1024));
			await submitted;
			let stopped = false;
			const stopping = first.driver.stop().then(() => {
				stopped = true;
			});
			for (let i = 0; i < 40 && !stopped; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
				await Promise.resolve();
			}
			await stopping;
			vi.useRealTimers();
			// The hand-back gave up on the held write and queued its restore behind it. Once that restore went out, the
			// sink's owner queues a batch larger than one 64 KiB write, and a driver starts before that write completes.
			let before = 0;
			const claimed = Promise.withResolvers<{ holding: boolean; second: TerminalDriver }>();
			held.sink.onDrain(() => {
				before = held.size();
				held.sink.write("Z".repeat(100 * 1024));
				void Promise.resolve().then(async () => {
					const holding = holdsTerminal(first.driver);
					const { driver } = await setup();
					claimed.resolve({ holding, second: driver });
				});
			});
			held.release();
			const { holding, second } = await claimed.promise;
			await held.sink.flush();
			expect(holding).toBe(true);
			// Of the batch, only the write the OS held at the claim reached the terminal.
			expect(held.size() - before).toBe(64 * 1024);
			await second.stop();
		} finally {
			vi.useRealTimers();
			held.cleanup();
		}
	});

	it("still yields to a later claim after a restart outlived its earlier hand-back's tail", async () => {
		vi.useFakeTimers();
		try {
			const unread = unreadSink();
			const first = await setup({}, unread.sink, {}, (_driver, input) => {
				input.drainInput = async flush => {
					void flush();
				};
			});
			first.driver.present({ viewport: ["inline"], cursor: null });
			let stopped = false;
			const stopping = first.driver.stop().then(() => {
				stopped = true;
			});
			for (let i = 0; i < 40 && !stopped; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
				await Promise.resolve();
			}
			await stopping;
			await first.driver.start();
			// The earlier hand-back's tail goes out while the restarted driver holds the terminal.
			unread.drain();
			const second = await setup();
			const before = unread.delivered().length;
			first.driver.writeRaw("<late>");
			unread.drain();
			expect(unread.delivered().slice(before)).toBe("");
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["drain", "shutdown"])("ES-14 holds a backlogged frame until %s", async outcome => {
		let pending = 0;
		let drain: (() => void) | undefined;
		const { driver, output } = await setup({}, { pending: () => pending, onDrain: callback => (drain = callback) });
		const repaint = vi.fn();
		driver.onResize(repaint);
		pending = 1 << 20;
		const before = output();
		const frame = { history: { id: 1, rows: ["transcript"] }, viewport: ["live"], cursor: null };
		expect(driver.present(frame)).toBeUndefined();
		expect(output()).toBe(before);
		if (outcome === "drain") {
			pending = 0;
			drain!();
			expect(repaint).toHaveBeenCalledTimes(1);
			expect(driver.present(frame)).toBe(1);
		}
		await driver.stop();
		expect(output()).toContain("transcript");
	});

	it("probes the anchor after a resize on ConPTY inside a multiplexer (the mux answers), not outside", async () => {
		vi.useFakeTimers();
		try {
			for (const [multiplexer, probes] of [
				[null, 1],
				["tmux", 2],
			] as const) {
				let queries = 0;
				const { driver, input } = await setup({ conpty: true, multiplexer }, {}, {}, (_, input) => {
					input.queryCursor = async () => {
						queries++;
						return { row: 0, col: 0 };
					};
				});
				driver.present({ viewport: ["live"], cursor: null });
				input.resize(30, 8);
				driver.present({ viewport: ["live"], cursor: null });
				vi.advanceTimersByTime(100);
				await Promise.resolve();
				expect(queries).toBe(probes);
				await driver.stop();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not deliver a superseded ConPTY frame after widening back to 144 columns", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-conpty-resize-"));
		const output = path.join(dir, "frames.bin");
		const fd = fs.openSync(output, "w");
		vi.useFakeTimers();
		try {
			const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => true });
			const term = KittyTerminal.createSync({ columns: 144, rows: 6, scrollback: 0 });
			const { driver, input } = await setup({ conpty: true }, sink, { HC_TERMINAL_ID: "t7" }, (_, input) => {
				input.resize(144, 6);
			});
			try {
				const present = (row: string) => driver.present({ viewport: [row], cursor: null });
				await sink.flush();
				present("a".repeat(144));
				await sink.flush();
				const beforeResize = await Bun.file(output).text();
				term.write(beforeResize);
				term.resize(102, 6);
				input.resize(102, 6);
				vi.advanceTimersByTime(100);

				// Neither fd callback can run before the geometry changes again.
				present("b".repeat(102));
				const superseded = "c".repeat(102);
				present(superseded);
				term.resize(144, 6);
				input.resize(144, 6);
				const restored = "d".repeat(144);
				driver.onResize(() => present(restored));
				vi.advanceTimersByTime(100);
				await sink.flush();
				await sink.flush(); // The first drain can submit the current-width repaint.

				const delivered = (await Bun.file(output).text()).slice(beforeResize.length);
				expect(delivered).not.toContain(superseded);
				term.write(delivered);
				expect(term.line(0)).toBe(restored);
			} finally {
				await driver.stop();
				term.dispose();
			}
		} finally {
			vi.useRealTimers();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// Herdr toggles its scrollbar gutter on an alternate-screen switch, resizing the pane again (#8433).
	it("repaints a settled resize in place inside Herdr instead of replaying history", async () => {
		const cases: Record<string, [Partial<TerminalIdentity>, Record<string, string>]> = {
			tmux: [{ multiplexer: "tmux" }, {}],
			herdr: [{ multiplexer: "herdr" }, {}],
			// herdr-core keeps history server-side; ED3 + replay would erase it (#21099).
			herdrDesktop: [{}, { HC_TERMINAL_ID: "t7" }],
			tmuxInsideHerdrDesktop: [{ multiplexer: "tmux" }, { HC_TERMINAL_ID: "t7" }],
			herdrDesktopConpty: [{ conpty: true }, { HC_TERMINAL_ID: "t7" }],
			herdrDesktopInOrca: [{ multiplexer: "orca" }, { HC_TERMINAL_ID: "t7" }],
			// WSL counts as ConPTY, but there the core's Linux pty owns the history.
			...(process.platform === "linux"
				? { herdrDesktopWsl: [{ conpty: true }, { HC_TERMINAL_ID: "t7", WSL_DISTRO_NAME: "Ubuntu" }] }
				: {}),
		};
		const replays: Record<string, boolean | undefined> = {};
		for (const [name, [identity, env]] of Object.entries(cases)) {
			const { driver } = await setup(identity, {}, { ...env, PI_TUI_RESIZE_SCROLLBACK: "rebuild" }, driver => {
				driver.onReplay(() => {});
			});

			replays[name] = driver.replaysOnResize?.();
			await driver.stop();
		}
		expect(replays).toEqual({
			tmux: true,
			herdr: false,
			herdrDesktop: false,
			tmuxInsideHerdrDesktop: true,
			herdrDesktopConpty: true,
			herdrDesktopInOrca: false,
			...(process.platform === "linux" ? { herdrDesktopWsl: false } : {}),
		});
	});

	it("hands the terminal back once when it goes away, and reports why", async () => {
		const { driver, input, output } = await setup();

		const reasons: string[] = [];
		driver.onDisconnect(reason => reasons.push(reason));
		input.disconnect("stdin ended");
		input.disconnect("stdin closed");
		expect(reasons).toEqual(["stdin ended"]);
		expect(input.log).toEqual(["start", "stop"]);
		expect(output()).toContain("<restore>");
	});

	const stallingWrites: [string, (driver: TerminalDriver) => void][] = [
		["a frame", driver => driver.present({ viewport: ["live"], cursor: null })],
		["a raw (TSP) write", driver => driver.writeRaw("\x1b_tsp\x1b\\")],
	];
	it.each(stallingWrites)("declares a terminal that stopped draining %s for good disconnected", async (_, write) => {
		vi.useFakeTimers();
		try {
			let pending = 0;
			const { driver } = await setup({}, { pending: () => pending, onDrain: () => {} });

			const reasons: string[] = [];
			driver.onDisconnect(reason => reasons.push(reason));
			pending = 100 * 1024 * 1024;
			write(driver);
			vi.advanceTimersByTime(59_000);
			expect(reasons).toEqual([]);
			vi.advanceTimersByTime(2_000);
			expect(reasons).toEqual(["output stalled"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("declares a terminal stalled when deferOutput holds output below the 64 MiB threshold without progress", async () => {
		vi.useFakeTimers();
		try {
			const pending = 2 * 1024 * 1024;
			const { driver } = await setup({}, { pending: () => pending, onDrain: () => {} });

			const reasons: string[] = [];
			driver.onDisconnect(reason => reasons.push(reason));
			expect(driver.deferOutput?.(() => {})).toBe(true);
			vi.advanceTimersByTime(59_000);
			expect(reasons).toEqual([]);
			vi.advanceTimersByTime(2_000);
			expect(reasons).toEqual(["output stalled"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps waiting while a deferred terminal makes progress and resumes on drain", async () => {
		vi.useFakeTimers();
		try {
			let pending = 2 * 1024 * 1024;
			let drain: (() => void) | undefined;
			const { driver } = await setup(
				{},
				{
					pending: () => pending,
					onDrain: cb => {
						drain = cb;
					},
				},
			);

			const reasons: string[] = [];
			let resumed = 0;
			driver.onDisconnect(reason => reasons.push(reason));
			expect(driver.deferOutput?.(() => resumed++)).toBe(true);
			vi.advanceTimersByTime(40_000);
			pending -= 256 * 1024;
			vi.advanceTimersByTime(40_000);
			expect(reasons).toEqual([]);
			pending = 0;
			drain?.();
			expect(resumed).toBe(1);
			vi.advanceTimersByTime(120_000);
			expect(reasons).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("delivers a stop's queued teardown when restoreNow interrupts it, without leaving a screen it never entered", async () => {
		const fullscreen = unreadSink();
		const { driver } = await setup({}, fullscreen.sink);
		driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		const stopping = driver.stop();
		driver.restoreNow();
		const handedBack = fullscreen.delivered();
		expect(handedBack.split(ALT_LEAVE).length - 1).toBe(1);
		expect(handedBack).toContain(CURSOR_SHOW);
		expect(handedBack).toContain("<restore>");
		fullscreen.drain();
		await stopping;
		// Once stop() completes, a later restoreNow() emits nothing.
		driver.restoreNow();
		expect(fullscreen.delivered()).toBe(handedBack);

		const inline = unreadSink();
		const { driver: inlineDriver } = await setup({}, inline.sink);
		inlineDriver.present({ viewport: ["live"], cursor: null });
		const inlineStopping = inlineDriver.stop();
		inlineDriver.restoreNow();
		expect(inline.delivered()).toContain(CURSOR_SHOW);
		expect(inline.delivered()).not.toContain(ALT_LEAVE);
		inline.drain();
		await inlineStopping;
	});

	it("completes stop() and runs terminal.stop() when drainInput resolves while sink.flush() never resolves", async () => {
		vi.useFakeTimers();
		try {
			const gate = Promise.withResolvers<void>();
			let queued = "";
			let synced = false;
			let dropped = false;
			let delivered = "";
			const busySink: StreamSink = {
				write: data => {
					if (synced || dropped) delivered += data;
					else queued += data;
				},
				flush: () => gate.promise,
				pending: () => queued.length,
				onDrain: callback => void gate.promise.then(callback),
				dropQueued: () => {
					if (queued.length > 0) {
						queued = "";
						dropped = true;
						return "dropped";
					}
					return "flushed";
				},
				syncWrites: policy => {
					synced = true;
					if (policy === "drop" && queued.length > 0) {
						queued = "";
						return "dropped";
					}
					if (policy === "flush") delivered += queued;
					queued = "";
					return "flushed";
				},
				asyncWrites: () => {
					synced = false;
				},
			};

			const { driver, input } = await setup({}, busySink, {}, (_driver, fakeInput) => {
				fakeInput.drainInput = async flush => {
					void flush();
				};
				fakeInput.restoreSequence = () => "<input-restore>";
			});

			driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
			driver.present({ viewport: ["inline"], cursor: null });
			const stopping = driver.stop();
			for (let i = 0; i < 18; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
			}
			await stopping;
			expect(input.log).toContain("stop");
			expect(delivered).toContain(ALT_LEAVE);
			expect(delivered).toContain(`${AUTOWRAP_ON}${CURSOR_SHOW}`);
			expect(delivered).toContain("<input-restore>");
			gate.resolve();
		} finally {
			vi.useRealTimers();
		}
	});

	it("emits STREAM_RESET, CURSOR_SHOW, and <restore> when restoreNow interrupts stop() over a real streamSink with an in-flight >64 KiB frame", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-driver-restore-"));
		const outPath = path.join(dir, "restore.bin");
		const appendFd = fs.openSync(outPath, "a");
		try {
			const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: appendFd });
			const { driver } = await setup({}, sink);

			driver.writeRaw("F".repeat(100 * 1024));
			expect(sink.pending()).toBeGreaterThan(0);
			const stopping = driver.stop();
			driver.restoreNow();

			await sink.flush();
			await stopping;

			const text = await Bun.file(outPath).text();
			expect(text).toContain(STREAM_RESET);
			expect(text).toContain(CURSOR_SHOW);
			expect(text).toContain("<restore>");
		} finally {
			fs.closeSync(appendFd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not re-emit <input-restore> in handBack when restoreNow() interrupts stop() during drainInput", async () => {
		const drainGate = Promise.withResolvers<void>();
		let delivered = "";
		const sink: StreamSink = {
			write: data => {
				delivered += data;
			},
			flush: async () => {},
			pending: () => 0,
			onDrain: () => {},
			syncWrites: () => "flushed",
			asyncWrites: () => {},
		};

		const { driver, input } = await setup({}, sink, {}, (_driver, fakeInput) => {
			fakeInput.drainInput = async () => drainGate.promise;
			fakeInput.restoreSequence = () => "<input-restore>";
		});

		driver.present({ viewport: ["inline"], cursor: null });
		const stopping = driver.stop();
		driver.restoreNow();
		drainGate.resolve();
		await stopping;

		expect(input.log).toContain("stop");
		expect(delivered.split("<restore>").length - 1).toBe(1);
		expect(delivered).not.toContain("<input-restore>");
	});
});
