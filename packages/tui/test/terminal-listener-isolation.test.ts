import { expect, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { TUI } from "@oh-my-pi/pi-tui";
import { registerStdoutErrorHandler } from "@oh-my-pi/pi-tui/active-terminal";
import type { TspHello } from "@oh-my-pi/pi-tui/native/encode";
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START, StdinBuffer } from "@oh-my-pi/pi-tui/stdin-buffer";
import { ProcessTerminal } from "@oh-my-pi/pi-tui/terminal";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "./virtual-terminal";

const paste = (content: string) => `${BRACKETED_PASTE_START}${content}${BRACKETED_PASTE_END}`;

test("bracketed paste preserves Enter, receiver, once, snapshot and trailing input after a throw", () => {
	const input = new StdinBuffer();
	const events: unknown[][] = [];
	const removed = (text: string) => events.push(["removed", text]);
	const added = (text: string) => events.push(["added", text]);
	function duplicate(this: StdinBuffer, text: string, enter?: string) {
		events.push(["duplicate", text, enter, this === input]);
	}
	input.on("paste", removed);
	input.prependOnceListener("paste", function (this: StdinBuffer, text: string, enter?: string) {
		events.push(["once", text, enter, this === input]);
		input.off("paste", removed);
		input.on("paste", added);
		throw new Error("paste observer sentinel");
	});
	input.on("paste", duplicate);
	input.on("paste", duplicate);
	input.on("data", key => events.push(["key", key]));
	try {
		expect(() => input.process(`${paste("text")}\rx`)).not.toThrow();
		input.process(`${paste("next")}y`);
		expect(events).toEqual([
			["once", "text", "\r", true],
			["removed", "text"],
			["duplicate", "text", "\r", true],
			["duplicate", "text", "\r", true],
			["key", "x"],
			["duplicate", "next", undefined, true],
			["duplicate", "next", undefined, true],
			["added", "next"],
			["key", "y"],
		]);
	} finally {
		input.destroy();
	}
});

test("bracketed paste calls a listener with its own apply property", () => {
	const input = new StdinBuffer();
	const events: unknown[][] = [];
	function decorated(this: StdinBuffer, text: string, enter?: string) {
		events.push(["decorated", text, enter, this === input]);
	}
	Object.defineProperty(decorated, "apply", { value: null });
	input.on("paste", decorated);
	input.on("paste", text => events.push(["sibling", text]));
	input.on("data", key => events.push(["key", key]));
	try {
		input.process(`${paste("body")}\rx`);
		expect(events).toEqual([
			["decorated", "body", "\r", true],
			["sibling", "body"],
			["key", "x"],
		]);
	} finally {
		input.destroy();
	}
});

for (const withEnter of [false, true]) {
	test(`raw paste continues delivery ${withEnter ? "with Enter" : "without Enter"}`, () => {
		const input = new StdinBuffer();
		const trace: unknown[][] = [];
		const text = "line 1\nline 2\nline 3";
		input.on("paste", () => {
			throw new Error("raw paste observer sentinel");
		});
		input.on("paste", (...args: unknown[]) => trace.push(args));
		input.on("data", data => trace.push(["key", data]));
		try {
			expect(() => input.process(`${text}${withEnter ? "\r" : ""}`)).not.toThrow();
			input.process("x");
			expect(trace).toEqual([withEnter ? [text, "\r"] : [text], ["key", "x"]]);
		} finally {
			input.destroy();
		}
	});
}

test("data observer throw preserves the remaining sequences and unhandled EventEmitter errors", () => {
	const input = new StdinBuffer();
	const events: string[] = [];
	try {
		input.process("z");
		input.once("data", data => {
			events.push(`first:${data}`);
			throw new Error("data observer sentinel");
		});
		input.on("data", data => events.push(`second:${data}`));
		expect(() => input.process("xy")).not.toThrow();
		expect(events).toEqual(["first:x", "second:x", "second:y"]);
		const genuine = new Error("genuine emitter error");
		expect(() => input.emit("error", genuine)).toThrow(genuine);
	} finally {
		input.destroy();
	}
});

const renderScheduler = {
	now: () => 0,
	scheduleImmediate(callback: () => void) {
		callback();
		return { cancel() {} };
	},
	scheduleRender(callback: () => void) {
		callback();
		return { cancel() {} };
	},
};

test("interceptor throw ends only the item while rewrites, consumption and focus keep their order", () => {
	const tui = new TUI(new VirtualTerminal(20, 4), undefined, { renderScheduler });
	const captured: string[] = [];
	const first: string[] = [];
	const second: string[] = [];
	const focused = {
		render: () => ["focus"],
		invalidate() {},
		capturesInput: (data: string) => data === "capture",
		handleInput: (data: string) => captured.push(data),
	};
	tui.setFocus(focused);
	tui.addInputListener(data => {
		first.push(data);
		if (data === "throw") throw Object.create(null);
		if (data === "consume") return { consume: true };
		if (data === "rewrite") return { data: "rewritten" };
	});
	tui.addInputListener(data => {
		second.push(data);
	});
	try {
		for (const item of ["capture", "throw", "consume", "rewrite", "next"]) {
			expect(() => tui.injectDebugInput(item)).not.toThrow();
		}
		expect([first, second, captured]).toEqual([
			["throw", "consume", "rewrite", "next"],
			["rewritten", "next"],
			["capture", "rewritten", "next"],
		]);
	} finally {
		tui.stop();
	}
});

test("paint and frame write observers consume rejected promises and preserve both rendered frames", async () => {
	const terminal = new VirtualTerminal(20, 4);
	const tui = new TUI(terminal, undefined, { renderScheduler });
	let text = "first";
	const trace: string[] = [];
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		tui.addFrameWriteListener(async () => {
			throw new Error("frame write observer sentinel");
		});
		tui.addFrameWriteListener(() => trace.push(`write:${terminal.getViewport()[0].trim()}`));
		tui.addPaintListener(async () => {
			throw new Error("paint observer sentinel");
		});
		tui.addPaintListener(paint => trace.push(`paint:${Bun.stripANSI(paint.viewport[0])}`));
		tui.setFrameProvider({ renderFrame: () => ({ viewport: [text] }), acknowledgeHistory() {} });
		text = "second";
		tui.requestRender();
		await setImmediate();
		expect(trace).toEqual(["write:first", "paint:first", "write:second", "paint:second"]);
		expect(tui.getDebugPaint()?.lines.map(line => Bun.stripANSI(line))).toEqual(["second"]);
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		tui.stop();
	}
});

function withProcessTerminal(native: string, drive: (terminal: ProcessTerminal, hangups: string[]) => void): void {
	const previous = setTerminalHeadless(false);
	const changed = [
		[process.stdin, "isTTY"],
		[process.stdout, "isTTY"],
		[process.stdin, "setRawMode"],
	] as const;
	const descriptors = changed.map(([object, key]) => Object.getOwnPropertyDescriptor(object, key));
	const priorNative = Bun.env.PI_TUI_NATIVE;
	const priorTmux = Bun.env.TMUX;
	const priorPane = Bun.env.TMUX_PANE;
	Bun.env.PI_TUI_NATIVE = native;
	delete Bun.env.TMUX;
	delete Bun.env.TMUX_PANE;
	const hangups: string[] = [];
	const kill = spyOn(process, "kill").mockImplementation((_pid, signal) => {
		hangups.push(String(signal));
		return true;
	});
	const resume = spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
	const pause = spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
	const encoding = spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
	const write = spyOn(process.stdout, "write").mockReturnValue(true);
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdin, "setRawMode", { value: () => process.stdin, configurable: true });
	const terminal = new ProcessTerminal();
	try {
		drive(terminal, hangups);
	} finally {
		terminal.stop();
		kill.mockRestore();
		resume.mockRestore();
		pause.mockRestore();
		encoding.mockRestore();
		write.mockRestore();
		for (const [index, [object, key]] of changed.entries()) {
			const descriptor = descriptors[index];
			if (descriptor) Object.defineProperty(object, key, descriptor);
			else Reflect.deleteProperty(object, key);
		}
		for (const [key, value] of [
			["PI_TUI_NATIVE", priorNative],
			["TMUX", priorTmux],
			["TMUX_PANE", priorPane],
		] as const) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		setTerminalHeadless(previous);
	}
}

test("terminal capability skip still reaches the second pre-start subscriber", () => {
	withProcessTerminal("0", terminal => {
		const results: (TspHello | null)[] = [];
		terminal.onTspHello(() => {
			throw new Error("TSP skip observer sentinel");
		});
		terminal.onTspHello(hello => results.push(hello));
		expect(() =>
			terminal.start(
				() => {},
				() => {},
			),
		).not.toThrow();
		expect(results).toEqual([null]);
	});
});

test("terminal hello reply reaches the second subscriber after a hostile thrown value", () => {
	withProcessTerminal("1", terminal => {
		const replies: (TspHello | null)[] = [];
		terminal.onTspHello(() => {
			throw Object.create(null);
		});
		terminal.onTspHello(hello => replies.push(hello));
		terminal.start(
			() => {},
			() => {},
		);
		expect(terminal.tspProbePending).toBe(true);
		expect(() =>
			process.stdin.emit(
				"data",
				'\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":["col","text"],"credits":3}\x1b\\',
			),
		).not.toThrow();
		expect(replies).toEqual([expect.objectContaining({ term: "tern", credits: 3 })]);
		expect(terminal.tspProbePending).toBe(false);
	});
});

test("stdout EPIPE still disconnects the ProcessTerminal after an earlier observer throws", () => {
	const err = Object.assign(new Error("stdout pipe closed"), { code: "EPIPE" });
	const calls: unknown[] = [];
	const first = registerStdoutErrorHandler(() => {
		throw new Error("stdout observer sentinel");
	});
	const second = registerStdoutErrorHandler(reason => calls.push(reason));
	try {
		withProcessTerminal("0", (terminal, hangups) => {
			terminal.start(
				() => {},
				() => {},
				() => calls.push("disconnected"),
			);
			expect(() => process.stdout.emit("error", err)).not.toThrow();
			expect(calls).toEqual([err, "disconnected"]);
			expect(hangups).toContain("SIGHUP");
		});
	} finally {
		second();
		first();
	}
});
