import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { postmortem } from "@oh-my-pi/pi-utils";
import { signal } from "../src";
import { createTerminalDriver } from "../src/driver";
import type { InputEvent } from "../src/driver/contract";
import { ProcessTerminalInput } from "../src/driver/process";
import { startHost } from "../src/host";
import { jsx } from "../src/jsx-runtime";
import { createSurface } from "../src/surface";
import { memoryTerminal, MemoryStdin } from "../src/testing/memory-terminal";
import { createTestTerminal } from "../src/testing/terminal";
import { loadThemeSync } from "../src/theme/loader";
import { FakeClock } from "./driver-io/fake-clock";

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const inputValue = (event: InputEvent) => {
	if (event.type === "paste") return ["paste", event.paste.text];
	if (event.type === "key") return ["key", event.key.id, event.key.afterPaste === true];
	return [event.type];
};

function processInput(hello?: string) {
	const stdin = new MemoryStdin();
	const clock = new FakeClock();
	const input = new ProcessTerminalInput(
		{ write() {} },
		{
			stdin,
			stdout: Object.assign(new EventEmitter(), { columns: 100, rows: 30 }),
			events: new EventEmitter(),
			clock,
			env: {},
			platform: "darwin",
			conpty: false,
			tmux: () => null,
			windowsTerminalCell: async () => null,
			macAppearance: () => ({ stop() {} }),
			hello,
		},
	);
	return { input, clock, stdin, feed: (bytes: string) => stdin.emit("data", bytes) };
}

for (const withEnter of [true, false]) {
	test(`raw stdin paste preserves sibling dispatch and later input ${withEnter ? "with Enter" : "without Enter"}`, async () => {
		const { input, clock, feed } = processInput();
		const started = input.start();
		const events: unknown[][] = [];
		const first = input.onInput(event => {
			if (event.type === "paste") throw new Error("paste observer sentinel");
		});
		input.onInput(event => events.push(inputValue(event)));
		try {
			const text = "line 1\nline 2\nline 3";
			expect(() => {
				feed(`${text}${withEnter ? "\r" : ""}`);
				clock.advance(100);
			}).not.toThrow();
			first();
			feed("x");
			clock.advance(100);
			expect(events).toEqual([["paste", text], ...(withEnter ? [["key", "enter", true]] : []), ["key", "x", false]]);
		} finally {
			clock.advance(1000);
			await started;
			input.stop();
		}
	});
}

test("driver input keeps the snapshot, removal, and deduplication rules after a throw", async () => {
	const { input, clock, feed } = processInput();
	const driver = createTerminalDriver({
		input: () => input,
		sink: { write() {}, flush: async () => {} },
	});
	const started = input.start();
	const events: unknown[][] = [];
	const added = (event: InputEvent) => events.push(["added", ...inputValue(event)]);
	const duplicate = (event: InputEvent) => events.push(["duplicate", ...inputValue(event)]);
	const first = driver.onInput(event => {
		if (event.type !== "paste") return;
		events.push(["first", ...inputValue(event)]);
		first();
		removed();
		driver.onInput(added);
		throw new Error("paste observer sentinel");
	});
	const removed = driver.onInput(event => events.push(["removed", ...inputValue(event)]));
	driver.onInput(duplicate);
	driver.onInput(duplicate);
	try {
		expect(() => feed(`${paste("text")}\r\x1b[D`)).not.toThrow();
		clock.advance(100);
		feed(`${paste("next")}\x1b[C`);
		clock.advance(100);
		expect(events).toEqual([
			["first", "paste", "text"],
			["duplicate", "paste", "text"],
			["duplicate", "key", "enter", true],
			["added", "key", "enter", true],
			["duplicate", "key", "left", false],
			["added", "key", "left", false],
			["duplicate", "paste", "next"],
			["added", "paste", "next"],
			["duplicate", "key", "right", true],
			["added", "key", "right", true],
		]);
	} finally {
		clock.advance(1000);
		await started;
		input.stop();
	}
});

test("driver calls input observers with their own apply property", async () => {
	const { input, clock, feed } = processInput();
	const driver = createTerminalDriver({
		input: () => input,
		sink: { write() {}, flush: async () => {} },
	});
	const started = input.start();
	const events: unknown[][] = [];
	const decorated = (event: InputEvent) => events.push(["decorated", ...inputValue(event)]);
	Object.defineProperty(decorated, "apply", { value: null });
	driver.onInput(decorated);
	driver.onInput(event => events.push(["sibling", ...inputValue(event)]));
	try {
		feed(`${paste("body")}\r\x1b[D`);
		clock.advance(100);
		expect(events).toEqual([
			["decorated", "paste", "body"],
			["sibling", "paste", "body"],
			["decorated", "key", "enter", true],
			["sibling", "key", "enter", true],
			["decorated", "key", "left", false],
			["sibling", "key", "left", false],
		]);
	} finally {
		clock.advance(1000);
		await started;
		input.stop();
	}
});

test("process stdin observers preserve later data from the same read and a genuine stdin failure", async () => {
	const { input, feed, stdin } = processInput();
	const started = input.start();
	const events: unknown[][] = [];
	const disconnected: string[] = [];
	try {
		feed("z");
		const first = input.onInput(event => {
			events.push(["first", ...inputValue(event)]);
			first();
			throw new Error("data observer sentinel");
		});
		input.onInput(event => events.push(inputValue(event)));
		input.onDisconnect(reason => disconnected.push(reason));
		expect(() => feed("xy")).not.toThrow();
		expect(events).toEqual([
			["first", "key", "x", false],
			["key", "x", false],
			["key", "y", false],
		]);
		stdin.emit("error", new Error("stdin failed"));
		expect(disconnected).toEqual(["stdin failed"]);
	} finally {
		input.stop();
		await started;
	}
});

test("interceptor throw ends only the item and consumption keeps its order", () => {
	const intercepted: string[] = [];
	const delivered: string[] = [];
	const terminal = createTestTerminal(() => ({}), {
		intercept: event => {
			if (event.type !== "key") return false;
			const { id } = event.key;
			intercepted.push(id);
			if (id === "a") throw Object.create(null);
			return id === "b";
		},
		onKey: key => {
			delivered.push(key.id);
			return true;
		},
	});
	try {
		for (const item of ["a", "b", "c"]) expect(() => terminal.press(item)).not.toThrow();
		expect(intercepted).toEqual(["a", "b", "c"]);
		expect(delivered).toEqual(["c"]);
	} finally {
		terminal.dispose();
	}
});

test("terminal interceptor retains its options receiver on healthy input", () => {
	const delivered: string[] = [];
	const terminal = createTestTerminal(() => ({}), {
		intercept(event) {
			if (typeof this?.onKey !== "function") throw new Error("terminal interceptor lost its options receiver");
			return event.type === "key" && event.key.id === "a";
		},
		onKey(key) {
			delivered.push(key.id);
			return true;
		},
	});
	try {
		terminal.press("a");
		terminal.press("b");
		expect(delivered).toEqual(["b"]);
	} finally {
		terminal.dispose();
	}
});

test("frame observers consume throws and rejected promises and preserve both rendered frames", async () => {
	const terminal = memoryTerminal({ columns: 20, rows: 4 });
	const text = signal("initial");
	const surface = createSurface(() => ({ main: jsx("text", { text }) }));
	const host = await startHost({
		surface,
		theme: () => loadThemeSync("dark"),
		native: false,
		driver: terminal.options,
	});
	const trace: string[] = [];
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const offFirst = host.onFrame(frame => {
			if (frame.viewport.some(line => line.includes("first"))) throw new Error("frame observer sentinel");
			return Promise.reject(new Error("frame rejection sentinel"));
		});
		const offSecond = host.onFrame(frame => {
			const label = frame.viewport.some(line => line.includes("first")) ? "first" : "second";
			expect(terminal.output.join("")).toContain(label);
			trace.push(label);
		});
		try {
			text.set("first");
			host.presentNow();
			text.set("second");
			host.presentNow();
			await setImmediate();
		} finally {
			offSecond();
			offFirst();
		}
		expect(trace).toEqual(["first", "second"]);
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await host.stop();
		surface.dispose();
	}
});

const hello = '\x1b_tsp;q;{"q":"hello","v":[1],"app":"omp"}\x1b\\';
const helloReply = '\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":["col","text"],"credits":3}\x1b\\';
const answerProbes = "\x1b[?62c\x1b[?62c\x1b[?62c";

for (const hasReply of [false, true]) {
	test(`terminal hello ${hasReply ? "reply" : "miss"} reaches the second subscriber and completes startup`, async () => {
		const { input, clock, feed } = processInput(hello);
		const results: boolean[] = [];
		input.onHelloSettled(() => {
			throw Object.create(null);
		});
		input.onHelloSettled(() => results.push(input.capabilities.tsp));
		const starting = input.start();
		try {
			if (hasReply) feed(helloReply);
			expect(() => {
				for (let i = 0; i < 3; i++) feed("\x1b[?62;22c");
			}).not.toThrow();
			await starting;
			expect(results).toEqual([hasReply]);
		} finally {
			clock.advance(1000);
			await starting;
			input.stop();
		}
	});
}

test("stdout EPIPE reaches later disconnect observers and the hangup after a throw", async () => {
	const changed = [
		[process.stdin, "isTTY"],
		[process.stdout, "isTTY"],
		[process.stdin, "setRawMode"],
	] as const;
	const descriptors = changed.map(([object, key]) => Object.getOwnPropertyDescriptor(object, key));
	const calls: string[] = [];
	const kill = spyOn(process, "kill").mockImplementation((_pid, name) => {
		calls.push(String(name));
		return true;
	});
	const declared = spyOn(postmortem, "declareTerminalDead").mockImplementation(() => {});
	const resume = spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
	const pause = spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
	const write = spyOn(process.stdout, "write").mockReturnValue(true);
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdin, "setRawMode", { value: () => process.stdin, configurable: true });
	const driver = createTerminalDriver({ env: {}, probeTimeoutMs: 1, platform: "linux" });
	try {
		driver.onDisconnect(() => {
			throw new Error("stdout observer sentinel");
		});
		driver.onDisconnect(reason => calls.push(reason));
		const starting = driver.start();
		process.stdin.emit("data", answerProbes);
		await Promise.resolve();
		process.stdin.emit("data", "\x1b[1;1R");
		await starting;
		const error = Object.assign(new Error("stdout pipe closed"), { code: "EPIPE" });
		const timer = spyOn(globalThis, "setTimeout");
		try {
			expect(() => process.stdout.emit("error", error)).not.toThrow();
			expect(calls).toEqual(["stdout failed", "SIGHUP"]);
		} finally {
			for (const result of timer.mock.results) {
				if (result.type === "return") clearTimeout(result.value);
			}
			timer.mockRestore();
		}
	} finally {
		await driver.stop();
		write.mockRestore();
		pause.mockRestore();
		resume.mockRestore();
		declared.mockRestore();
		kill.mockRestore();
		for (const [index, [object, key]] of changed.entries()) {
			const descriptor = descriptors[index];
			if (descriptor) Object.defineProperty(object, key, descriptor);
			else Reflect.deleteProperty(object, key);
		}
	}
});
