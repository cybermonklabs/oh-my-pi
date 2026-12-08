import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import type { InputEvent } from "../src/driver/contract";
import { type ProcessInputOptions, ProcessTerminalInput } from "../src/driver/process";
import { FakeClock } from "./driver-io/fake-clock";

const DA1 = "\x1b[?62;22c";
const BASE = "\x1b]11;rgb:7777/7777/7777\x07";
const DARK = "\x1b]11;rgb:0000/0000/0000\x07";
const LIGHT = "\x1b]11;rgb:ffff/ffff/ffff\x07";
const TMUX = { KITTY_WINDOW_ID: "1", TMUX: "/legion/scratch/tmp/appearance,1,0" };

class Stdin extends EventEmitter {
	readonly isTTY = true;
	setRawMode(): void {}
	resume(): void {}
	pause(): void {}
}

const inputs: ProcessTerminalInput[] = [];
afterEach(() => {
	for (const input of inputs.splice(0)) input.stop();
});

async function setup(options: Partial<ProcessInputOptions> = {}, settleStartup = true) {
	const clock = new FakeClock();
	const stdin = new Stdin();
	const writes: string[] = [];
	const received: InputEvent[] = [];
	const backgrounds: number[] = [];
	const input = new ProcessTerminalInput(
		{ write: text => writes.push(text) },
		{
			clock,
			stdin,
			stdout: Object.assign(new EventEmitter(), { columns: 60, rows: 8 }),
			events: new EventEmitter(),
			// A fixed-width profile has exactly the three startup probe batches.
			env: { KITTY_WINDOW_ID: "1" },
			platform: "linux",
			conpty: false,
			tmux: () => null,
			...options,
		},
	);
	inputs.push(input);
	input.onInput(event => received.push(event));
	input.onCapabilities(caps => {
		if (caps.background) backgrounds.push(caps.background.r);
	});
	const feed = (...reads: string[]) => {
		for (const text of reads) stdin.emit("data", text);
	};
	const started = input.start();
	if (settleStartup) {
		feed(BASE, DA1, DA1, DA1);
		await started;
		backgrounds.length = 0;
	}
	return {
		input,
		clock,
		writes,
		received,
		backgrounds,
		feed,
		started,
		queryCount: () => writes.filter(text => text === "\x1b]11;?\x07\x1b[c").length,
		cacheCount: () => writes.filter(text => text.startsWith("\x1bPtmux;")).length,
	};
}

describe("ProcessTerminalInput appearance recovery", () => {
	it("releases a queued refresh when the DA1 sentinel that ends a cycle never arrives", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.feed(DARK, "\x1b[?997;2n");
		h.clock.advance(100);
		const stuck = h.queryCount();
		h.clock.advance(4_000);
		expect(h.queryCount()).toBe(stuck);
		h.clock.advance(900);
		expect(h.queryCount()).toBe(stuck + 1);
		h.feed(LIGHT, DA1);
		expect(h.input.capabilities.dark).toBe(false);
	});

	it("gives a late DA1 to the abandoned cycle without releasing a further queued refresh", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		expect(h.queryCount()).toBe(2);
		h.clock.advance(5_000);
		expect(h.queryCount()).toBe(3);
		h.input.refreshAppearance();
		h.feed(DA1);
		expect(h.queryCount()).toBe(3);
		h.feed(LIGHT);
		expect(h.backgrounds).toEqual([255]);
		expect(h.queryCount()).toBe(3);
		h.feed(DA1);
		expect(h.queryCount()).toBe(4);
	});

	it("swallows an abandoned cycle's late colour before publishing its replacement's answer", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		h.clock.advance(5_000);
		h.feed(DARK, DA1);
		expect(h.backgrounds).toEqual([]);
		expect(h.input.capabilities.background?.r).toBe(119);
		h.feed(LIGHT, DA1);
		expect(h.backgrounds).toEqual([255]);
		expect(h.received).toEqual([]);
	});

	it("retires a surrendered published cycle's marker without transferring its lost sentinel debt", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.feed(DARK);
		h.clock.advance(15_000);
		for (let i = 0; i < 4; i++) {
			const before = h.queryCount();
			h.input.refreshAppearance();
			expect(h.queryCount()).toBe(before + 1);
			h.feed(i % 2 ? DARK : LIGHT, DA1);
		}
		expect(h.backgrounds).toEqual([0, 255, 0, 255, 0]);
	});

	it("keeps swallowing a retired owner's answer before accepting the live answer", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.clock.advance(15_000);
		h.input.refreshAppearance();
		h.feed(DARK, DA1);
		expect(h.backgrounds).toEqual([]);
		h.feed(LIGHT, DA1);
		expect(h.backgrounds).toEqual([255]);
		expect(h.received).toEqual([]);
	});

	it("never hands an unowned OSC 11 report to the application or publishes its colour", async () => {
		const h = await setup({}, false);
		h.feed(DARK, DA1.repeat(8));
		await h.started;
		h.backgrounds.length = 0;
		h.feed(LIGHT);
		expect(h.received).toEqual([]);
		expect(h.backgrounds).toEqual([]);
		expect(h.input.capabilities.background?.r).toBe(0);
	});

	it.each([
		["an echoed query", "\x1b]11;?\x07"],
		["a hex colour", "\x1b]11;#ffffff\x07"],
		["an unparseable rgb body", "\x1b]11;rgb:zz/zz/zz\x1b\\"],
	])("keeps the keyboard alive after %s", async (_name, sequence) => {
		const h = await setup();
		h.feed(sequence);
		h.feed("ordinary\rafter");
		h.clock.advance(30_000);
		const keys = h.received.flatMap(event => (event.type === "key" ? [event.key.id] : []));
		expect(keys).toEqual(["o", "r", "d", "i", "n", "a", "r", "y", "enter", "a", "f", "t", "e", "r"]);
	});

	it("keeps publishing after a lost cycle, one answer per query", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.clock.advance(15_000);
		for (let i = 0; i < 5; i++) {
			const before = h.queryCount();
			h.input.refreshAppearance();
			expect(h.queryCount()).toBe(before + 1);
			h.feed(i % 2 ? DARK : LIGHT, DA1);
			h.clock.advance(5_000);
		}
		// One lost cycle costs one update; it cannot renew its debt forever.
		expect(h.backgrounds).toEqual([0, 255, 0, 255]);
		expect(h.input.capabilities.dark).toBe(false);
	});

	it("does not let two independently retired cycles collapse into one claim", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		h.clock.advance(20_100);
		h.input.refreshAppearance();
		h.feed(DARK, DA1, DARK, DA1);
		expect(h.backgrounds).toEqual([]);
		h.feed(LIGHT, DA1);
		expect(h.backgrounds).toEqual([255]);
		expect(h.received).toEqual([]);
	});

	it.each([25_001, 30_000, 120_000])("still consumes a retired cycle's answer %i ms later", async age => {
		const h = await setup();
		h.input.refreshAppearance();
		h.clock.advance(age);
		h.input.refreshAppearance();
		h.feed(DARK, DA1);
		expect(h.backgrounds).toEqual([]);
		h.feed(LIGHT, DA1);
		expect(h.backgrounds).toEqual([255]);
		expect(h.received).toEqual([]);
	});

	it("caps retired claims at two so a hundred lost cycles recover on the third good refresh", async () => {
		const h = await setup();
		for (let i = 0; i < 100; i++) {
			h.input.refreshAppearance();
			h.clock.advance(15_000);
		}
		for (let i = 0; i < 3; i++) {
			const before = h.queryCount();
			h.input.refreshAppearance();
			expect(h.queryCount()).toBe(before + 1);
			h.feed(LIGHT, DA1);
			expect(h.backgrounds).toEqual(i < 2 ? [] : [255]);
			h.clock.advance(5_000);
		}
	});

	it("charges a surrendered cycle's late answer to itself, not its successor", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.clock.advance(5_100);
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		h.feed(DARK, DA1);
		h.clock.advance(5_000);
		expect(h.queryCount()).toBe(4);
		h.feed(DARK, DA1);
		expect(h.backgrounds).toEqual([]);
		h.feed(LIGHT, DA1);
		expect(h.backgrounds).toEqual([255]);
		expect(h.received).toEqual([]);
	});

	it("keeps a published cycle's sentinel even when an older claim took its first turn", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.clock.advance(15_100);
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		h.feed(DARK, DA1, DARK);
		expect(h.backgrounds).toEqual([0]);
		h.clock.advance(5_100);
		expect(h.queryCount()).toBe(4);
		h.input.refreshAppearance();
		h.feed(DA1);
		expect(h.queryCount()).toBe(4);
		h.feed(LIGHT, DA1);
		expect(h.backgrounds).toEqual([0, 255]);
		expect(h.queryCount()).toBe(5);
		expect(h.received).toEqual([]);
	});

	it("releases a queued tmux refresh when a colour ends its predecessor during cache settlement", async () => {
		const h = await setup({ env: TMUX });
		h.input.refreshAppearance();
		h.clock.advance(15_100);
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		h.feed(DARK, DA1);
		h.clock.advance(5_100);
		h.input.refreshAppearance();
		const before = h.queryCount();
		const caches = h.cacheCount();
		// The preceding query's turn was absorbed. Its late answer reaches the
		// live cache-settlement cycle before that cycle has a direct sentinel.
		h.feed(DARK, DA1);
		expect(h.cacheCount()).toBe(caches + 1);
		h.clock.advance(99);
		expect(h.queryCount()).toBe(before);
		h.clock.advance(1);
		expect(h.queryCount()).toBe(before + 1);
		h.feed(LIGHT, DA1);
		h.clock.advance(120_000);
		expect(h.queryCount()).toBe(before + 1);
		expect(h.input.capabilities.dark).toBe(false);
	});

	it("cancels the obsolete tmux settle timer when its colour releases a queued cache refresh", async () => {
		const h = await setup({ env: TMUX });
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		expect(h.cacheCount()).toBe(1);
		h.feed(DARK);
		expect(h.cacheCount()).toBe(2);
		h.clock.advance(100);
		expect(h.queryCount()).toBe(2);
		h.feed(LIGHT, DA1);
		h.clock.advance(5_000);
		expect(h.queryCount()).toBe(2);
	});

	it("keeps keyboard, background and mode sentinels ordered when startup queues a refresh", async () => {
		const h = await setup({ hello: "\x1b_tsp;q;{}\x1b\\", env: { KITTY_WINDOW_ID: "1", PI_TUI_NATIVE: "1" } }, false);
		let helloSettled = 0;
		h.input.onHelloSettled(() => helloSettled++);
		h.input.refreshAppearance();
		h.feed(BASE, DA1);
		expect(h.queryCount()).toBe(1);
		expect(helloSettled).toBe(0);
		h.feed(DA1);
		expect(h.queryCount()).toBe(2);
		expect(helloSettled).toBe(0);
		h.input.refreshAppearance();
		h.feed(DA1);
		expect(helloSettled).toBe(1);
		expect(h.queryCount()).toBe(2);
		h.feed(LIGHT, DA1);
		expect(h.queryCount()).toBe(3);
		await h.started;
	});

	it("does not give an abandoned startup background DA1 to the still-live glyph confirmation", async () => {
		const h = await setup({}, false);
		h.feed(DA1);
		h.clock.advance(100);
		h.feed("\x1b_25a1;s;fmt=glyf\x1b\\");
		h.input.refreshAppearance();
		h.clock.advance(4_900);
		expect(h.queryCount()).toBe(2);
		h.input.refreshAppearance();
		h.feed(DA1);
		expect(h.queryCount()).toBe(2);
		h.feed("\x1b_25a1;q;cp=f0d57;status=glossary\x1b\\", DA1);
		expect(h.input.capabilities.glyphs).toBe(true);
		expect(h.queryCount()).toBe(2);
		h.feed(LIGHT, DA1);
		expect(h.queryCount()).toBe(3);
		await h.started;
	});

	it.each([
		["direct", { KITTY_WINDOW_ID: "1" }],
		["tmux", TMUX],
	] as const)("clears %s appearance timers, owners and claims across stop and restart", async (_name, env) => {
		const h = await setup({ env });
		for (const age of [0, 5_000, 15_000]) {
			h.input.refreshAppearance();
			if (env === TMUX) h.clock.advance(100);
			h.clock.advance(age);
			h.input.refreshAppearance();
			h.input.refreshAppearance();
			h.feed("\x1b[?997;2n");
			h.input.stop();
			const stoppedWrites = h.writes.length;
			h.clock.advance(120_000);
			h.feed(LIGHT, DA1);
			expect(h.writes.length).toBe(stoppedWrites);
			const started = h.input.start();
			h.feed(BASE, DA1, DA1, DA1);
			await started;
			h.backgrounds.length = 0;
			h.input.refreshAppearance();
			if (env === TMUX) h.clock.advance(100);
			h.feed(LIGHT, DA1);
			expect(h.backgrounds).toEqual([255]);
		}
	});

	it.each([
		["direct", { KITTY_WINDOW_ID: "1" }, true],
		["Zellij", { KITTY_WINDOW_ID: "1", ZELLIJ: "0" }, false],
	] as const)("accepts one still-owed forwarded colour after DA1, not a second (%s)", async (_name, env, dark) => {
		const h = await setup({ env }, false);
		h.feed(DA1, DA1, "\x1b[?997;2n", DARK);
		expect(h.input.capabilities).toMatchObject({ dark, background: { r: 0, g: 0, b: 0 } });
		expect(h.backgrounds).toEqual([0]);
		h.feed(LIGHT);
		expect(h.backgrounds).toEqual([0]);
		expect(h.input.capabilities.dark).toBe(dark);
		h.feed(DA1);
		await h.started;
	});

	it("does not spend a newer query's colour or sentinel on an older forwarded colour", async () => {
		const h = await setup({}, false);
		h.input.refreshAppearance();
		h.feed(DA1, DA1);
		expect(h.queryCount()).toBe(2);
		h.input.refreshAppearance();
		h.feed(DARK, DA1);
		expect(h.backgrounds).toEqual([0]);
		expect(h.queryCount()).toBe(2);
		h.feed(LIGHT);
		expect(h.backgrounds).toEqual([0, 255]);
		expect(h.queryCount()).toBe(2);
		h.feed(DA1);
		expect(h.queryCount()).toBe(3);
		await h.started;
	});

	it("bounds colour-only obligations when a hundred answered DA1s have no colour", async () => {
		const h = await setup();
		for (let i = 0; i < 100; i++) {
			h.input.refreshAppearance();
			h.feed(DA1);
		}
		expect(h.queryCount()).toBe(101);
		h.feed(DARK, LIGHT, DARK);
		expect(h.backgrounds).toEqual([0, 255]);
		expect(h.input.capabilities.background?.r).toBe(255);
		expect(h.received).toEqual([]);
	});

	it("clears still-owed forwarded colours when stopped and restarted", async () => {
		const h = await setup({}, false);
		h.feed(DA1.repeat(3));
		await h.started;
		h.input.stop();
		const started = h.input.start();
		h.feed(BASE, DA1.repeat(3));
		await started;
		h.backgrounds.length = 0;
		h.feed(LIGHT);
		expect(h.backgrounds).toEqual([]);
		expect(h.input.capabilities.background?.r).toBe(119);
	});

	it.each([true, false])("orders colour claims (forwarded first: %s)", async forwardedFirst => {
		const h = await setup();
		h.input.refreshAppearance();
		if (forwardedFirst) h.feed(DA1);
		else h.clock.advance(15_000);
		h.input.refreshAppearance();
		if (forwardedFirst) h.clock.advance(15_000);
		else h.feed(DA1);
		h.input.refreshAppearance();
		h.feed(DARK);
		expect(h.backgrounds).toEqual(forwardedFirst ? [0] : []);
		if (!forwardedFirst) h.feed(DA1);
		h.feed(LIGHT);
		expect(h.backgrounds).toEqual(forwardedFirst ? [0] : [255]);
		if (forwardedFirst) h.feed(DA1);
		h.feed(BASE, DA1);
		expect(h.backgrounds).toEqual(forwardedFirst ? [0, 119] : [255, 119]);
	});

	it("caps published cycles' retired sentinel claims at two", async () => {
		const h = await setup();
		for (let i = 0; i < 100; i++) {
			h.input.refreshAppearance();
			h.feed(DARK);
			h.clock.advance(15_000);
		}
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		const before = h.queryCount();
		h.feed(DA1, DA1);
		expect(h.queryCount()).toBe(before);
		h.feed(DA1);
		expect(h.queryCount()).toBe(before + 1);
	});

	it("drains actual outstanding DA1 replies rather than ownership markers and cancels their timers", async () => {
		const h = await setup();
		h.feed('\x1b_tsp;r;{"r":"hello"}\x1b\\');
		h.input.refreshAppearance();
		h.clock.advance(15_000);
		h.input.refreshAppearance();
		let drained = false;
		const done = h.input
			.drainInput(async () => {})
			.then(() => {
				drained = true;
			});
		await Promise.resolve();
		h.feed(DA1, DA1);
		h.clock.advance(50);
		expect(drained).toBe(false);
		h.feed(DA1);
		h.clock.advance(49);
		expect(drained).toBe(false);
		h.clock.advance(1);
		await done;
		expect(drained).toBe(true);
		const writes = h.writes.length;
		h.clock.advance(120_000);
		expect(h.writes.length).toBe(writes);
	});
});
