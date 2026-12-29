import { afterEach, describe, expect, it, vi } from "bun:test";
import { EventEmitter } from "node:events";
import type { InputEvent } from "../src/driver/contract";
import { ProcessTerminalInput } from "../src/driver/process";
import { jsx } from "../src/jsx-runtime";
import { signal } from "../src/reactive";
import { createSurface, type Surface } from "../src/surface";
import { TermBackend } from "../src/term/backend";
import { PLAIN_THEME } from "../src/theme/plain";
import { FakeClock } from "./driver-io/fake-clock";
import { FakeDriver } from "./helpers/ttui1";

class Stdin extends EventEmitter {
	readonly isTTY = true;
	setRawMode(): void {}
	resume(): void {}
	pause(): void {}
}

/** Uses the real audience state and decoder so separate probe and frame fixtures cannot hide a break between them. */
class InputHalfDriver extends FakeDriver {
	readonly #input: ProcessTerminalInput;

	constructor(input: ProcessTerminalInput) {
		super();
		this.#input = input;
	}

	get hasAudience(): boolean | undefined {
		return this.#input.hasAudience;
	}

	override onInput(listener: (event: InputEvent) => void): () => void {
		return this.#input.onInput(listener);
	}
}

const inputs: ProcessTerminalInput[] = [];
const backends: Array<{ backend: TermBackend; surface: Surface }> = [];
afterEach(() => {
	for (const { backend, surface } of backends.splice(0)) {
		backend.stop();
		surface.dispose();
	}
	for (const input of inputs.splice(0)) input.stop();
	vi.useRealTimers();
	vi.restoreAllMocks();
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

	it("paints a re-attached client's keystroke and the next frame at the full rate despite a probe that saw the pane detached", async () => {
		vi.useFakeTimers({ now: 0 });
		vi.spyOn(performance, "now").mockImplementation(() => Date.now());
		const h = await setup();
		const elapse = (ms: number): void => {
			h.clock.advance(ms);
			vi.advanceTimersByTime(ms);
		};
		void h.input.hasAudience;
		h.answers[0]!(false);
		await flushAnswer();
		const label = signal("before");
		const surface = createSurface(() => ({ dock: jsx("text", { text: label }) }));
		const driver = new InputHalfDriver(h.input);
		const backend = new TermBackend({
			surface,
			driver,
			theme: () => PLAIN_THEME,
			frameInterval: 16,
			onKey: key => {
				label.set(label.peek() + (key.text ?? ""));
				return true;
			},
		});
		backends.push({ backend, surface });
		backend.start();

		// The pane must be held at the floor when the client arrives, and the frame two seconds on
		// has sent the probe that will answer for the pane as it was before the attach.
		elapse(2_000);
		backend.requestRender();
		expect(h.answers).toHaveLength(2);
		elapse(16);
		const painted = driver.frames.length;
		backend.requestRender();
		elapse(500);
		expect(driver.frames).toHaveLength(painted);

		// An attach need not resize, so the keystroke alone must reopen the audience question.
		h.stdin.emit("data", "X");
		h.answers[1]!(false);
		await flushAnswer();
		elapse(34);
		expect(driver.viewport).toEqual(["beforeX"]);

		// The keystroke's frame was armed before that answer landed, so only a later frame shows
		// whether the answer was trusted.
		label.set("beforeX done");
		backend.requestRender();
		elapse(34);
		expect(driver.viewport).toEqual(["beforeX done"]);
	});
});
