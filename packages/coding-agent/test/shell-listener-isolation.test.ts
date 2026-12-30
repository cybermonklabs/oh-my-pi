import { expect, test } from "bun:test";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Shell } from "../src/ui/shell/shell";

const key = (id: string): InputEvent => ({ type: "key", key: { id, kind: "press", text: id, raw: id } });

for (const mode of ["terminal driver delivery", "Shell input replay"] as const) {
	test(`${mode} drops only a failing rewritten item and keeps the focus path`, async () => {
		const terminal = memoryTerminal({ columns: 80, rows: 24 });
		const shell = new Shell();
		const events: string[] = [];
		shell.interceptInput(event => {
			if (event.type === "key") events.push(`oldest:${event.key.id}`);
			return false;
		});
		shell.interceptInput(event => {
			if (event.type !== "key") return false;
			events.push(`older:${event.key.id}`);
			if (event.key.id === "a") throw new Error("older interceptor witness");
			return event.key.id === "b";
		});
		shell.interceptInput(event => {
			if (event.type !== "key" || event.key.id !== "r") return false;
			events.push("rewrite:r");
			return [key("a"), key("b"), key("c")];
		});
		await shell.start({
			theme: () => loadThemeSync("dark"),
			native: false,
			driver: terminal.options,
			onKey(event) {
				events.push(`host:${event.id}`);
				return true;
			},
		});
		events.length = 0;
		try {
			const dispatch = () => {
				if (mode === "terminal driver delivery") terminal.feed("r");
				else shell.input(key("r"));
			};
			expect(dispatch).not.toThrow();
			expect(events).toEqual(["rewrite:r", "older:a", "older:b", "older:c", "oldest:c", "host:c"]);
		} finally {
			await shell.stop();
		}
	});
}
