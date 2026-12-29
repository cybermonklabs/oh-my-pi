import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("handing the terminal to another program", () => {
	const h = useModeHarness({ startTerminal: true, sessionManager: dir => SessionManager.inMemory(dir) });

	it("starts one program for two shortcuts replayed after a paste, and leaves the terminal to it", async () => {
		const mode = h.mode;
		const started: string[] = [];
		const refused: string[] = [];
		const running = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const handOver = (name: string): Promise<void> =>
			mode
				.suspend(async () => {
					started.push(name);
					running.resolve();
					await ended.promise;
				})
				.catch((error: Error) => {
					refused.push(`${name}: ${error.message}`);
				});
		const handoffs: Promise<void>[] = [];
		mode.addGlobalKeyHandler(key => {
			if (key.id !== "ctrl+g") return false;
			handoffs.push(handOver(`shortcut ${handoffs.length + 1}`));
			return true;
		});
		// Keys that a paste held back come through the shell, all in one go.
		const held: InputEvent = { type: "key", key: { id: "ctrl+g", kind: "press", raw: "\x07", text: "" } };
		mode.shell.input(held);
		mode.shell.input(held);
		await running.promise;
		const written = h.term.memory.output.length;
		await handOver("a third one");
		expect(h.term.memory.output.slice(written)).toEqual([]);
		ended.resolve();
		await Promise.all(handoffs);
		const busy = "the terminal is already handed to another program";
		expect({ started, refused }).toEqual({
			started: ["shortcut 1"],
			refused: [`shortcut 2: ${busy}`, `a third one: ${busy}`],
		});
	});
});
