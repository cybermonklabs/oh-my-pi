import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import type { InputEvent } from "../src/driver/contract";
import { ProcessTerminalInput } from "../src/driver/process";
import { FakeClock } from "./driver-io/fake-clock";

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

async function setup() {
	const clock = new FakeClock();
	const stdin = new Stdin();
	const writes: string[] = [];
	const received: InputEvent[] = [];
	const input = new ProcessTerminalInput(
		{ write: text => writes.push(text) },
		{
			clock,
			stdin,
			stdout: Object.assign(new EventEmitter(), { columns: 60, rows: 8 }),
			events: new EventEmitter(),
			env: {},
			platform: "linux",
			conpty: false,
		},
	);
	inputs.push(input);
	input.onInput(event => received.push(event));
	const feed = (text: string) => stdin.emit("data", text);
	const started = input.start();
	for (let i = 0; i < 3; i++) feed("\x1b[?62;22c");
	await started;
	return { input, clock, received, feed, queryCount: () => writes.filter(text => text.includes("\x1b]11;?")).length };
}

describe("ProcessTerminalInput appearance recovery", () => {
	it("releases a queued refresh when the DA1 sentinel that ends a cycle never arrives", async () => {
		const h = await setup();
		h.input.refreshAppearance();
		h.feed("\x1b]11;rgb:0000/0000/0000\x07");
		h.input.refreshAppearance();
		const stuck = h.queryCount();
		h.clock.advance(4_000);
		expect(h.queryCount()).toBe(stuck);
		h.clock.advance(1_000);
		expect(h.queryCount()).toBe(stuck + 1);
		h.feed("\x1b]11;rgb:ffff/ffff/ffff\x07");
		h.feed("\x1b[?62;22c");
		expect(h.input.capabilities.dark).toBe(false);
	});

	it("never hands an unowned OSC 11 report to the application", async () => {
		const h = await setup();
		h.feed("\x1b]11;rgb:ffff/ffff/ffff\x07");
		expect(h.received).toEqual([]);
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
			h.feed(i % 2 ? "\x1b]11;rgb:0000/0000/0000\x07" : "\x1b]11;rgb:ffff/ffff/ffff\x07");
			h.feed("\x1b[?62;22c");
			expect(h.input.capabilities.dark).toBe(i % 2 === 1);
		}
	});
});
