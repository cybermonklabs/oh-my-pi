import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { InputEvent, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import {
	createTerminalDriver,
	type ProcessTerminalDriver,
	type TerminalDriverOptions,
} from "@oh-my-pi/pi-tui/driver/index";
import { activeTerminalDriver, emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import type { ScreenSwitch, TerminalIdentity, TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import { ALT_LEAVE, AUTOWRAP_ON, CURSOR_SHOW, STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { streamSink, type StreamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { jamoWidth, setJamoWidth } from "@oh-my-pi/pi-tui/text/width";
import { logger } from "@oh-my-pi/pi-utils";
import { TSP_APC_ID } from "@oh-my-pi/pi-wire";

import { terminalCapabilities } from "../helpers/Utui1";
import { heldFileSink } from "./held-file-sink";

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
		} else {
			this.log.push("stop");
			this.#port.write("<restore>");
		}
		// The built-in input's stop resets its capabilities to the environment's, which reaches its listeners.
		this.emitCapabilities();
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

	/** Writes through the port, as the input half's probes and mode changes do. */
	send(data: string): void {
		this.#port.write(data);
	}

	onResize(listener: (columns: number, rows: number) => void): () => void {
		this.#resize.add(listener);
		return () => this.#resize.delete(listener);
	}

	readonly #capabilityListeners = new Set<(capabilities: TerminalCapabilities) => void>();
	onCapabilities(listener: (capabilities: TerminalCapabilities) => void): () => void {
		this.#capabilityListeners.add(listener);
		return () => this.#capabilityListeners.delete(listener);
	}
	emitCapabilities(): void {
		for (const listener of this.#capabilityListeners) listener(this.capabilities);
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
	readonly #helloListeners = new Set<() => void>();
	onHelloSettled(listener: () => void): () => void {
		this.#helloListeners.add(listener);
		return () => this.#helloListeners.delete(listener);
	}
	settleHello(): void {
		for (const listener of this.#helloListeners) listener();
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
			// Writes land at once: nothing is ever queued, so the sink is always idle.
			onIdle: callback => {
				callback();
				return () => {};
			},
			discardQueued: () => {},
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

/** An input drain that asks for the output flush, then holds the hand-back on stdin until `release()`. */
function fenceDrain() {
	const fence = Promise.withResolvers<void>();
	return {
		drain: async (flush: () => Promise<void>): Promise<void> => {
			void flush();
			await fence.promise;
		},
		release: () => fence.resolve(),
	};
}

/** Lets `count` microtask turns run. */
async function turns(count: number): Promise<void> {
	for (let i = 0; i < count; i++) await Promise.resolve();
}

/** Advances fake time in 200 ms steps, two microtask turns each, until `done()` or after `steps` steps. */
async function step(done: () => boolean, steps: number): Promise<void> {
	for (let i = 0; i < steps && !done(); i++) {
		vi.advanceTimersByTime(200);
		await turns(2);
	}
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

/** `setup()`'s sink, for a driver built without `setup()`: writes land at once, so it is always idle. */
function landingSink(write: (data: string) => void): NonNullable<TerminalDriverOptions["sink"]> {
	return {
		write,
		flush: async () => {},
		onIdle: callback => {
			callback();
			return () => {};
		},
		discardQueued: () => {},
	};
}

/**
 * A terminal that reads nothing and never drains: it records each write and counts the controls a driver calls on it.
 * `pending()` stays 1 and `flush()` never settles. It has no `discardQueued`, so only a lease gate keeps a replaced
 * driver's bytes and calls from it.
 */
function neverDrainingSink() {
	const seen = { written: "", syncWrites: 0, flushSync: 0, dropQueued: 0 };
	const sink: StreamSink = {
		write: data => {
			seen.written += data;
		},
		flush: () => Promise.withResolvers<void>().promise,
		pending: () => 1,
		onDrain: () => {},
		syncWrites: () => {
			seen.syncWrites++;
			return "flushed";
		},
		dropQueued: () => {
			seen.dropQueued++;
			return "flushed";
		},
		flushSync: () => {
			seen.flushSync++;
		},
	};
	return { sink, seen };
}

/**
 * A started driver whose renderer teardown starts a successor: a driver built beforehand on a sink of its own and not
 * started, whose start claims the terminal before its first await. So the successor claims inside the first driver's
 * restoreNow, after that driver's owner check. `teardown` runs first, to mark where the teardown begins; without
 * `sink` the first driver writes to `process.stdout`. `finish()` awaits the successor's start and stops it.
 */
async function restoreStartsSuccessor(options: { sink?: StreamSink; teardown?: () => void } = {}) {
	let input: FakeInput | undefined;
	let started: Promise<void> | undefined;
	const successor = createTerminalDriver({ env: {}, sink: landingSink(() => {}), input: port => new FakeInput(port) });
	const driver = createTerminalDriver(
		{ env: {}, ...(options.sink ? { sink: options.sink } : {}), input: port => (input = new FakeInput(port)) },
		() => {
			options.teardown?.();
			started = successor.start();
		},
	);
	await driver.start();
	return {
		driver,
		input: input!,
		finish: async (): Promise<void> => {
			await started;
			await successor.stop();
		},
	};
}

/**
 * Runs `run` with `process.stdout` reporting no TTY, so a sink over it writes into the stream, and records what is
 * written into the stream instead of writing it.
 */
async function onSharedStream(run: (written: () => string) => Promise<void>): Promise<void> {
	const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
	const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		await run(() => write.mock.calls.map(call => String(call[0])).join(""));
	} finally {
		write.mockRestore();
		if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
		else delete (process.stdout as { isTTY?: boolean }).isTTY;
	}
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
		expect(unread.delivered()).toBe("");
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
		expect(unread.delivered()).toBe("");
	});

	it("writes nothing from its renderer's teardown when restoreNow reaches a driver started since replaced", async () => {
		let written = "";
		const renderer = { stop: () => {} };
		const first = createTerminalDriver(
			{
				env: {},
				sink: landingSink(data => void (written += data)),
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
				sink: landingSink(data => void (written += data)),
				input: port => new FakeInput(port),
			},
			() => renderer.stop(),
		);
		renderer.stop = () => driver.writeRaw("<surface-close>");
		await driver.start();
		driver.restoreNow();
		expect(written).toContain("<surface-close>");
	});

	it.skipIf(process.platform === "win32")(
		"writes none of a frame's unsent remainder once a driver started since claims the terminal",
		async () => {
			const held = heldFileSink();
			try {
				const first = await setup({}, held.sink);
				await held.sink.flush();
				// The input half's start wrote its modes before the hold.
				const started = held.size();
				const submitted = held.holdNext();
				first.driver.writeRaw("F".repeat(256 * 1024));
				await submitted;
				const stopping = first.driver.stop();
				const second = await setup();
				const claimed = held.size();
				held.release();
				await stopping;
				await held.sink.flush();
				// The terminal took none of the frame before the claim, and gets none of it after.
				expect(claimed).toBe(started);
				expect(held.size()).toBe(claimed);
				expect(held.text()).not.toContain("F");
				expect(held.text()).not.toContain("<restore>");
				await second.driver.stop();
			} finally {
				held.cleanup();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"leaves no idle callback in its sink when its hand-back ends after a driver started since claimed",
		async () => {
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
				// The claim settles the hand-back's output wait while the terminal still reads nothing.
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
		},
	);

	it.skipIf(process.platform === "win32")("ends a driver's hold once its restoreNow drained", async () => {
		const held = heldFileSink();
		const counted = countedIdle(held.sink);
		try {
			const first = await setup({}, counted.sink);
			first.driver.writeRaw("F".repeat(256 * 1024));
			// restoreNow writes every accepted byte before it returns, so the sink is idle by then.
			first.driver.restoreNow();
			expect(counted.idle.ran).toBe(1);
			expect(first.driver.holdsTerminal()).toBe(false);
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
		expect(driver.holdsTerminal()).toBe(true);
		await driver.stop();
		expect(driver.holdsTerminal()).toBe(false);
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
			// The terminal read nothing: the hand-back waits for its tail, with the restore queued behind it.
			await step(() => unread.queued().includes("<restore>"), 40);
			expect(stopped).toBe(false);
			expect(unread.queued()).not.toBe("");
			const second = await setup();
			unread.drain();
			expect(unread.delivered()).toBe("");
			await stopping;
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it.skipIf(process.platform === "win32")(
		"keeps holding the terminal while its sink still writes a batch a drain callback queued",
		async () => {
			const held = heldFileSink();
			try {
				const first = await setup({}, held.sink);
				await held.sink.flush();
				const submitted = held.holdNext();
				first.driver.writeRaw("F".repeat(256 * 1024));
				await submitted;
				const stopping = first.driver.stop();
				// The hand-back waits for its restore behind the held bytes. Once they went out, the sink's owner queues
				// a batch larger than one 64 KiB write; the rest of the batch waits for the sink's next turn.
				let before = 0;
				held.sink.onDrain(() => {
					before = held.size();
					held.sink.write("Z".repeat(100 * 1024));
				});
				held.release();
				await stopping;
				const holding = first.driver.holdsTerminal();
				const second = await setup();
				await held.sink.flush();
				expect(holding).toBe(true);
				// Of the batch, only the write the sink made before the claim reached the terminal.
				expect(held.size() - before).toBe(64 * 1024);
				await second.driver.stop();
			} finally {
				held.cleanup();
			}
		},
	);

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
			// The hand-back waits for its tail: the tail goes out before the stop completes.
			await step(() => unread.queued().includes("<restore>"), 40);
			expect(stopped).toBe(false);
			unread.drain();
			await stopping;
			await first.driver.start();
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

	it.skipIf(process.platform === "win32")(
		"completes a stop pending at its replacement without waiting for a write the OS still holds",
		async () => {
			const held = heldFileSink();
			try {
				const first = await setup({}, held.sink);
				await held.sink.flush();
				const submitted = held.holdNext();
				first.driver.writeRaw("F".repeat(256 * 1024));
				await submitted;
				let stopped = false;
				const stopping = first.driver.stop().then(() => {
					stopped = true;
				});
				const second = await setup();
				expect(stopped).toBe(true);
				held.release();
				await stopping;
				await second.driver.stop();
			} finally {
				held.cleanup();
			}
		},
	);

	it("rejects a stop whose sink's flush rejects", async () => {
		const failure = new Error("EPIPE");
		const { driver } = await setup({}, { flush: () => Promise.reject(failure) });
		let outcome: unknown = "pending";
		void driver.stop().then(
			() => {
				outcome = "fulfilled";
			},
			(error: unknown) => {
				outcome = error;
			},
		);
		await turns(10);
		expect(outcome).toBe(failure);
	});

	it("returns no history id from a present once a driver started since claims the terminal", async () => {
		const first = await setup();
		expect(first.driver.present({ history: { id: 1, rows: ["one"] }, viewport: ["live"], cursor: null })).toBe(1);
		const second = await setup();
		const before = first.output().length;
		expect(
			first.driver.present({ history: { id: 2, rows: ["two"] }, viewport: ["live"], cursor: null }),
		).toBeUndefined();
		expect(first.output().slice(before)).toBe("");
		await second.driver.stop();
	});

	it("maps no pointer row once a driver started since claims the terminal", async () => {
		const first = await setup();
		first.driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		expect(first.driver.viewportRow?.(0)).toBe(0);
		const second = await setup();
		expect(first.driver.viewportRow?.(0)).toBeNull();
		await second.driver.stop();
	});

	it("writes none of the bytes its input half sends once a driver started since claims the terminal", async () => {
		const first = await setup();
		const second = await setup();
		const before = first.output().length;
		first.input.send("<late-input>");
		expect(first.output().slice(before)).toBe("");
		await second.driver.stop();
	});

	it("writes nothing its sink's drain callbacks send while a claim drops its queue", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		first.driver.present({ viewport: ["inline"], cursor: null });
		unread.sink.onDrain(() => first.input.send("<from-drain>"));
		const second = await setup();
		expect(unread.queued()).toBe("");
		expect(unread.delivered()).toBe("");
		await second.driver.stop();
	});

	it("notifies no listener from its pending resize settlement once a driver started since claims the terminal", async () => {
		vi.useFakeTimers();
		try {
			const first = await setup({}, {}, { PI_TUI_RESIZE_SCROLLBACK: "rebuild" });
			let replays = 0;
			let resizes = 0;
			first.driver.onReplay(() => replays++);
			first.driver.onResize(() => resizes++);
			first.driver.present({ viewport: ["live"], cursor: null });
			first.input.resize(30, 6);
			expect(resizes).toBe(1);
			replays = 0;
			resizes = 0;
			const second = await setup();
			vi.advanceTimersByTime(1000);
			await turns(5);
			expect(replays).toBe(0);
			expect(resizes).toBe(0);
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves a claim made from inside a claim last in the terminal and lease registries", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		first.driver.present({ viewport: ["inline"], cursor: null });
		let starting: Promise<ProcessTerminalDriver> | undefined;
		unread.sink.onDrain(() => {
			starting ??= setup().then(({ driver }) => driver);
		});
		const second = await setup();
		const third = await starting!;
		expect(activeTerminalDriver()).toBe(third);
		expect(third.holdsTerminal()).toBe(true);
		expect(second.driver.holdsTerminal()).toBe(false);
		expect(first.driver.holdsTerminal()).toBe(false);
		await third.stop();
		await second.driver.stop();
	});

	it("calls no listener for output it deferred once it stopped, and its restart neither holds frames for it nor watches it for a stall", async () => {
		vi.useFakeTimers();
		try {
			const unread = unreadSink();
			const first = await setup({}, unread.sink);
			let repaints = 0;
			first.driver.onResize(() => repaints++);
			const reasons: string[] = [];
			first.driver.onDisconnect(reason => reasons.push(reason));
			first.driver.writeRaw("x".repeat(64 * 1024 + 1));
			expect(first.driver.present({ viewport: ["deferred"], cursor: null })).toBeUndefined();
			const stopping = first.driver.stop();
			expect(repaints).toBe(0);
			unread.drain();
			expect(repaints).toBe(0);
			await stopping;
			await first.driver.start();
			first.driver.present({ viewport: ["after restart"], cursor: null });
			expect(unread.queued()).toContain("after restart");
			vi.advanceTimersByTime(61_000);
			expect(reasons).toEqual([]);
			expect(repaints).toBe(0);
			const restopping = first.driver.stop();
			unread.drain();
			await restopping;
		} finally {
			vi.useRealTimers();
		}
	});

	it("re-emits a native surface close its sink had not delivered when its hand-back drops the queue", async () => {
		vi.useFakeTimers();
		try {
			const unread = unreadSink();
			const first = await setup({}, unread.sink, {}, (_driver, input) => {
				input.drainInput = async flush => {
					void flush();
				};
			});
			const close = `\x1b_${TSP_APC_ID};x;s1\x1b\\`;
			first.driver.writeRaw("x".repeat(9 * 1024));
			first.driver.writeRaw(close);
			let stopped = false;
			const stopping = first.driver.stop().then(() => {
				stopped = true;
			});
			// The hand-back drops the queue, writes the close again and waits for it and the restore, without a bound.
			await step(() => unread.queued().includes("<restore>"), 40);
			expect(stopped).toBe(false);
			unread.drain();
			await stopping;
			// The restore puts the cursor on the viewport's first row: start's cursor report fixed the viewport's top.
			expect(unread.delivered()).toEndWith(`${close}\x1b[1;1H${AUTOWRAP_ON}${CURSOR_SHOW}<restore>`);
		} finally {
			vi.useRealTimers();
		}
	});

	it("re-emits a native surface close its sink had not delivered when restoreNow drops the queue", async () => {
		const unread = unreadSink();
		const renderer = { stop: () => {} };
		const driver = createTerminalDriver({ env: {}, sink: unread.sink, input: port => new FakeInput(port) }, () =>
			renderer.stop(),
		);
		const close = `\x1b_${TSP_APC_ID};x;s1\x1b\\`;
		renderer.stop = () => driver.writeRaw(close);
		await driver.start();
		driver.writeRaw("x".repeat(9 * 1024));
		driver.restoreNow();
		expect(unread.delivered()).toContain(close);
	});

	it("arms no timer for an output wait that starts after restoreNow interrupted its hand-back", async () => {
		vi.useFakeTimers();
		try {
			const gate = Promise.withResolvers<void>();
			const fence = Promise.withResolvers<void>();
			const { driver } = await setup({}, { flush: () => gate.promise }, {}, (_driver, input) => {
				input.drainInput = async flush => {
					await fence.promise;
					void flush();
				};
			});
			const stopping = driver.stop();
			await turns(5);
			const armed = vi.getTimerCount();
			driver.restoreNow();
			fence.resolve();
			await turns(5);
			expect(vi.getTimerCount()).toBe(armed);
			await stopping;
		} finally {
			vi.useRealTimers();
		}
	});

	it("delivers no input-driven resize to its listeners once a driver started since claims the terminal", async () => {
		const first = await setup();
		let resizes = 0;
		first.driver.onResize(() => resizes++);
		const second = await setup();
		first.input.resize(30, 8);
		expect(resizes).toBe(0);
		await second.driver.stop();
	});

	it("runs no repaint from its deferred frame's drain once a driver started since claims the terminal", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		let repaints = 0;
		first.driver.onResize(() => repaints++);
		first.driver.writeRaw("x".repeat(64 * 1024 + 1));
		first.driver.present({ viewport: ["deferred"], cursor: null });
		const second = await setup();
		unread.drain();
		expect(repaints).toBe(0);
		await second.driver.stop();
	});

	it("delivers no input event to its listeners once a driver started since claims the terminal", async () => {
		const first = await setup();
		let events = 0;
		first.driver.onInput(() => events++);
		const second = await setup();
		first.input.input({ type: "osc", raw: "\x1b]late\x07" });
		expect(events).toBe(0);
		await second.driver.stop();
	});

	it("delivers no capability update to its listeners once a driver started since claims the terminal", async () => {
		const first = await setup();
		let updates = 0;
		first.driver.onCapabilities(() => updates++);
		const second = await setup();
		first.input.emitCapabilities();
		expect(updates).toBe(0);
		await second.driver.stop();
	});

	it("delivers no hello settlement to its listeners once a driver started since claims the terminal", async () => {
		const first = await setup();
		let settled = 0;
		first.driver.onHelloSettled(() => settled++);
		const second = await setup();
		first.input.settleHello();
		expect(settled).toBe(0);
		await second.driver.stop();
	});

	it("hands nothing back and delivers no disconnect once a driver started since claims the terminal", async () => {
		const first = await setup();
		const reasons: string[] = [];
		first.driver.onDisconnect(reason => reasons.push(reason));
		const second = await setup();
		first.input.disconnect("stdin closed");
		expect(reasons).toEqual([]);
		expect(first.input.log).toEqual(["start"]);
		await second.driver.stop();
	});

	it("reports no stall of output it left queued once a driver started since claims the terminal", async () => {
		vi.useFakeTimers();
		try {
			// More than the stall watchdog's 64 MiB arm: the backlogged frame's sample arms it.
			const first = await setup(
				{},
				{ pending: () => 65 * 1024 * 1024, onDrain: () => {}, discardQueued: undefined },
			);
			const reasons: string[] = [];
			first.driver.onDisconnect(reason => reasons.push(reason));
			expect(first.driver.present({ viewport: ["stalled"], cursor: null })).toBeUndefined();
			const second = await setup();
			vi.advanceTimersByTime(61_000);
			expect(reasons).toEqual([]);
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	const stoppedDeliveries: [
		string,
		(driver: ProcessTerminalDriver, listener: () => void) => void,
		(driver: ProcessTerminalDriver, input: FakeInput) => void,
		number,
	][] = [
		[
			"input event, from its input half or injected,",
			(driver, listener) => driver.onInput(listener),
			(driver, input) => {
				const event: InputEvent = { type: "osc", raw: "\x1b]late\x07" };
				input.input(event);
				driver.inject(event);
			},
			0,
		],
		[
			"input-driven resize",
			(driver, listener) => driver.onResize(listener),
			(_driver, input) => input.resize(30, 8),
			0,
		],
		[
			"capability update after the reset its input sends inside release()",
			(driver, listener) => driver.onCapabilities(listener),
			(_driver, input) => input.emitCapabilities(),
			1,
		],
		[
			"hello settlement",
			(driver, listener) => driver.onHelloSettled(listener),
			(_driver, input) => input.settleHello(),
			0,
		],
		[
			"disconnect",
			(driver, listener) => driver.onDisconnect(listener),
			(_driver, input) => input.disconnect("stdin closed"),
			0,
		],
	];
	it.each(stoppedDeliveries)(
		"delivers no %s to its listeners once its hand-back's release() is over",
		async (_, subscribe, emit, delivered) => {
			const { driver, input } = await setup();
			let count = 0;
			subscribe(driver, () => count++);
			await driver.stop();
			expect(count).toBe(delivered);
			emit(driver, input);
			expect(count).toBe(delivered);
		},
	);

	it("delivers resizes while its hand-back runs, none once its release() is over, and again once restarted, and stops its input again when stopped after the restart", async () => {
		const fence = fenceDrain();
		const { driver, input } = await setup({}, {}, {}, (_driver, fakeInput) => {
			fakeInput.drainInput = fence.drain;
		});
		let resizes = 0;
		driver.onResize(() => resizes++);
		let stopped = false;
		const stopping = driver.stop().then(() => {
			stopped = true;
		});
		input.resize(30, 8);
		expect(resizes).toBe(1);
		expect(stopped).toBe(false);
		fence.release();
		await stopping;
		input.resize(31, 8);
		expect(resizes).toBe(1);
		await driver.start();
		input.resize(32, 8);
		expect(resizes).toBe(2);
		await driver.stop();
		expect(input.log).toEqual(["start", "stop", "start", "stop"]);
	});

	it("stops its input once when a capability listener calls restoreNow from the reset that stop sends", async () => {
		const { driver, input } = await setup();
		let calls = 0;
		driver.onCapabilities(() => {
			if (calls++ === 0) driver.restoreNow();
		});
		await driver.stop();
		expect(input.log).toEqual(["start", "stop"]);
	});

	it("writes none of a replaced driver's queue when the process exits during its hand-back", async () => {
		const never = neverDrainingSink();
		let delivered = "";
		const first = await setup(
			{},
			{
				...never.sink,
				flushSync: () => {
					never.seen.flushSync++;
					delivered += never.seen.written;
				},
				discardQueued: undefined,
			},
		);
		first.driver.present({ viewport: ["inline"], cursor: null });
		const successor = createTerminalDriver({
			env: {},
			sink: landingSink(() => {}),
			input: port => new FakeInput(port),
		});
		// Without drainInput the hand-back registers its exit drain before its first await, and waits for its flush.
		const stopping = first.driver.stop();
		// No await between the claim and the exit: the claim's settle must not let the hand-back remove its drain first.
		const started = successor.start();
		emergencyTerminalRestore();
		expect(never.seen.flushSync).toBe(0);
		expect(delivered).toBe("");
		await started;
		await successor.stop();
		await stopping;
	});

	it("drains none of its queue once a driver its renderer teardown starts claims the terminal", async () => {
		const never = neverDrainingSink();
		const restoring = await restoreStartsSuccessor({ sink: never.sink });
		restoring.driver.restoreNow();
		expect(never.seen.flushSync).toBe(0);
		await restoring.finish();
	});

	it("writes no teardown once a driver its renderer teardown starts claims the terminal", async () => {
		const never = neverDrainingSink();
		let mark = 0;
		const restoring = await restoreStartsSuccessor({
			sink: never.sink,
			teardown: () => {
				mark = never.seen.written.length;
			},
		});
		restoring.driver.restoreNow();
		expect(never.seen.written.slice(mark)).toBe("");
		await restoring.finish();
	});

	it("drops nothing from settleOutput once a driver started since claims the terminal", async () => {
		vi.useFakeTimers();
		try {
			const never = neverDrainingSink();
			const first = await setup({}, { ...never.sink, discardQueued: undefined });
			const settling = first.driver.settleOutput();
			const second = await setup();
			vi.advanceTimersByTime(1000);
			expect(await settling).toBe(false);
			expect(never.seen.dropQueued).toBe(0);
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("flushes nothing for a stalled settle once a driver its renderer teardown starts claims the terminal", async () => {
		vi.useFakeTimers();
		try {
			const never = neverDrainingSink();
			const restoring = await restoreStartsSuccessor({ sink: never.sink });
			// The settle runs out without a drain: later drops must keep the restores behind it.
			const settling = restoring.driver.settleOutput();
			vi.advanceTimersByTime(1000);
			expect(await settling).toBe(false);
			restoring.driver.restoreNow();
			expect(never.seen.syncWrites).toBe(0);
			await restoring.finish();
		} finally {
			vi.useRealTimers();
		}
	});

	it("writes nothing through the shared stream once a driver started since claims the terminal", async () => {
		await onSharedStream(async written => {
			let input: FakeInput | undefined;
			const first = createTerminalDriver({ env: {}, input: port => (input = new FakeInput(port)) });
			await first.start();
			const second = await setup();
			const before = written().length;
			input!.send("<late-input>");
			expect(written().slice(before)).toBe("");
			await second.driver.stop();
		});
	});

	it("writes no teardown through the shared stream once a driver its renderer teardown starts claims the terminal", async () => {
		await onSharedStream(async written => {
			let mark = 0;
			const restoring = await restoreStartsSuccessor({
				teardown: () => {
					mark = written().length;
				},
			});
			restoring.driver.restoreNow();
			expect(written().slice(mark)).toBe("");
			await restoring.finish();
		});
	});

	it("writes nothing its input half sends once its own hand-back ended", async () => {
		const first = await setup();
		await first.driver.stop();
		const before = first.output().length;
		first.input.send("<late>");
		expect(first.output().slice(before)).toBe("");
	});

	it("writes a history batch it held when restoreNow reached it replaced, once it presents that batch again after a restart", async () => {
		const unread = unreadSink();
		const first = await setup({}, unread.sink);
		// A backlog past the 64 KiB a frame may wait behind: the frame is held.
		first.driver.writeRaw("x".repeat(64 * 1024 + 1));
		const frame = { history: { id: 1, rows: ["one"] }, viewport: ["live"], cursor: null };
		expect(first.driver.present(frame)).toBeUndefined();
		const second = await setup();
		first.driver.restoreNow();
		await second.driver.stop();
		await first.driver.start();
		unread.drain();
		const mark = unread.delivered().length;
		first.driver.present(frame);
		unread.drain();
		expect(unread.delivered().slice(mark)).toContain("one");
		const stopping = first.driver.stop();
		unread.drain();
		await stopping;
	});

	it("registers no drain wait and arms no stall watch for a raw write once a driver started since claims the terminal", async () => {
		let drains = 0;
		// More than the stall watchdog's 64 MiB arm: one sample arms it.
		const first = await setup(
			{},
			{
				pending: () => 65 * 1024 * 1024,
				onDrain: () => {
					drains++;
				},
			},
		);
		const second = await setup();
		vi.useFakeTimers();
		try {
			const armed = vi.getTimerCount();
			first.driver.writeRaw(`\x1b_${TSP_APC_ID};x;s1\x1b\\`);
			expect(drains).toBe(0);
			expect(vi.getTimerCount()).toBe(armed);
		} finally {
			vi.useRealTimers();
		}
		await second.driver.stop();
	});

	it("reads no backlog for its frame once a driver started since claims the terminal", async () => {
		let pending = 1024;
		let reads = 0;
		const first = await setup(
			{},
			{
				pending: () => {
					reads++;
					return pending;
				},
			},
		);
		const second = await setup();
		try {
			reads = 0;
			const accepted = first.driver.renderAccepted(() => {});
			expect(reads).toBe(0);
			await accepted;
		} finally {
			// A loop that reads the backlog ends on its next pass.
			pending = 0;
			await second.driver.stop();
		}
	});

	it("writes no restore left from a restoreNow that reached it replaced, when it restarts and is stopped and restored before its writer starts", async () => {
		const first = await setup({}, { pending: () => 0, syncWrites: () => "in-flight" });
		const second = await setup();
		first.driver.restoreNow();
		await second.driver.stop();
		const gate = Promise.withResolvers<void>();
		first.input.startGate = gate.promise;
		// It claims again and waits in its input's start, before its writer starts.
		const restarting = first.driver.start();
		// Its hand-back waits for its flush; no await may come between this stop and the restoreNow below.
		const stopping = first.driver.stop();
		try {
			const before = first.output().length;
			first.driver.restoreNow();
			expect(first.output().slice(before)).toBe("");
		} finally {
			gate.resolve();
			await restarting;
			await stopping;
		}
	});

	it("asks no cursor report for a resize that settles once a driver started since claims the terminal", async () => {
		vi.useFakeTimers();
		try {
			const first = await setup();
			first.driver.present({ viewport: ["live"], cursor: null });
			first.input.resize(30, 6);
			const second = await setup();
			let queries = 0;
			const query = first.input.queryCursor.bind(first.input);
			first.input.queryCursor = () => {
				queries++;
				return query();
			};
			vi.advanceTimersByTime(1000);
			await turns(5);
			expect(queries).toBe(0);
			await second.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("switches no screen in its teardown when restoreNow's renderer teardown starts a driver that claims the terminal", async () => {
		const never = neverDrainingSink();
		const restoring = await restoreStartsSuccessor({ sink: never.sink });
		restoring.driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		let switches = 0;
		const original = restoring.input.switchScreen.bind(restoring.input);
		restoring.input.switchScreen = alternate => {
			switches++;
			return original(alternate);
		};
		restoring.driver.restoreNow();
		expect(switches).toBe(0);
		await restoring.finish();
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

	it("releases input once when the terminal goes away, without writing a restore", async () => {
		const { driver, input, output } = await setup();
		const before = output();

		const reasons: string[] = [];
		driver.onDisconnect(reason => reasons.push(reason));
		input.disconnect("stdin ended");
		input.disconnect("stdin closed");
		expect(reasons).toEqual(["stdin ended"]);
		expect(input.log).toEqual(["start", "stop"]);
		expect(output()).toBe(before);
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
				// Idle once nothing is queued after its drain callbacks ran.
				onIdle: callback => {
					let waiting = true;
					const idle = (): void => {
						if (waiting && queued.length === 0) callback();
					};
					if (queued.length === 0) idle();
					else void gate.promise.then(idle);
					return () => {
						waiting = false;
					};
				},
				discardQueued: () => {
					queued = "";
				},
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

	it.skipIf(process.platform === "win32")(
		"emits STREAM_RESET, CURSOR_SHOW, and <restore> when restoreNow interrupts stop() over a real streamSink with a queued >64 KiB frame",
		async () => {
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
		},
	);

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
			onIdle: callback => {
				callback();
				return () => {};
			},
			discardQueued: () => {},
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

describe("accepting a row dismissal", () => {
	it("paints through backlog and waits for the dismissal's bytes, not later writes", async () => {
		vi.useFakeTimers();
		let pending = 0;
		const writes: string[] = [];
		const { driver } = await setup(
			{},
			{
				pending: () => pending,
				write: data => {
					writes.push(data);
					pending += Buffer.byteLength(data);
				},
				onDrain: () => {},
			},
		);
		try {
			pending = 100_000;
			let accepted = false;
			const wait = driver
				.renderAccepted(() => {
					driver.present({ viewport: [], cursor: null, fullscreen: ["dismissed"] });
				})
				.then(() => {
					accepted = true;
				});
			const mark = pending;
			driver.writeRaw("later");
			vi.advanceTimersByTime(10);
			await scheduler.yield();
			expect(accepted).toBe(false);
			pending -= mark;
			vi.advanceTimersByTime(10);
			await scheduler.yield();
			await wait;
			expect(pending).toBe(Buffer.byteLength("later"));
			expect(writes.join("")).toContain("dismissed");
		} finally {
			pending = 0;
			await driver.stop();
			vi.useRealTimers();
		}
	});

	it("bounds the acceptance wait when the writer never delivers", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { driver } = await setup({}, { pending: () => 1, onDrain: () => {} });
		try {
			let accepted = false;
			const wait = driver
				.renderAccepted(() => driver.writeRaw("dismissed"))
				.then(() => {
					accepted = true;
				});
			vi.advanceTimersByTime(4_990);
			await scheduler.yield();
			expect(accepted).toBe(false);
			vi.advanceTimersByTime(10);
			await scheduler.yield();
			await wait;
			expect(accepted).toBe(true);
			expect(warn).toHaveBeenCalledWith("Terminal did not take a frame within the accept span; continuing", {
				undelivered: 1,
			});
		} finally {
			await driver.stop();
			vi.useRealTimers();
			warn.mockRestore();
		}
	});
});
