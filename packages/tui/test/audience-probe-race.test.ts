import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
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
	const stdout = Object.assign(new EventEmitter(), { columns: 60, rows: 8 });
	const answers: Array<(attached: boolean | undefined) => void> = [];
	const input = new ProcessTerminalInput(
		{ write() {} },
		{
			clock,
			stdin,
			stdout,
			events: new EventEmitter(),
			env: {},
			platform: "linux",
			conpty: false,
			audienceProbe: () => {
				const pending = Promise.withResolvers<boolean | undefined>();
				answers.push(pending.resolve);
				return pending.promise;
			},
		},
	);
	inputs.push(input);
	const started = input.start();
	for (let i = 0; i < 3; i++) stdin.emit("data", "\x1b[?62;22c");
	await started;
	return { clock, stdin, stdout, answers, input };
}

async function flushAnswer(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("audience probe races", () => {
	it("never publishes a false sampled before a keystroke re-opened the audience question", async () => {
		const h = await setup();
		void h.input.hasAudience;
		expect(h.answers).toHaveLength(1);
		h.answers[0]!(false);
		await flushAnswer();
		expect(h.input.hasAudience).toBe(false);
		h.clock.advance(2_000);
		void h.input.hasAudience;
		expect(h.answers).toHaveLength(2);
		h.stdin.emit("data", "X");
		h.answers[1]!(false);
		await flushAnswer();
		expect(h.input.hasAudience).toBeUndefined();
	});

	it("keeps publishing a false that nothing re-opened, so a quiet detached pane still throttles", async () => {
		const h = await setup();
		void h.input.hasAudience;
		h.answers[0]!(false);
		await flushAnswer();
		h.clock.advance(2_000);
		void h.input.hasAudience;
		expect(h.answers).toHaveLength(2);
		h.answers[1]!(false);
		await flushAnswer();
		expect(h.input.hasAudience).toBe(false);
	});

	it("makes a demoted probe pay for its own gap at the cost it measured", async () => {
		const h = await setup();
		void h.input.hasAudience;
		h.clock.advance(50);
		h.stdin.emit("data", "X");
		h.clock.advance(50);
		h.answers[0]!(false);
		await flushAnswer();
		expect(h.input.hasAudience).toBeUndefined();
		h.clock.advance(4_000);
		void h.input.hasAudience;
		expect(h.answers).toHaveLength(1);
		h.clock.advance(6_000);
		void h.input.hasAudience;
		expect(h.answers).toHaveLength(2);
	});
});
