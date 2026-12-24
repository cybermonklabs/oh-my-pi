import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const DRIVER_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../../src/driver/index.ts"));
const GUARD_MODULE = JSON.stringify(Bun.resolveSync("@oh-my-pi/pi-utils/terminal-output-guard", import.meta.dir));

/** What a terminal answers to the driver's keyboard-protocol, DA1 and cursor queries. */
function answer(output: string): string {
	let reply = "";
	for (const [query] of output.matchAll(/\x1b\[(?:\?u|c|6n)/g)) {
		reply += query === "\x1b[?u" ? "\x1b[?0u" : query === "\x1b[c" ? "\x1b[?62;22c" : "\x1b[1;1R";
	}
	return reply;
}

describe("process terminal driver", () => {
	// The descriptor guard redirects POSIX descriptors; a Windows console keeps fd 1.
	it.skipIf(process.platform === "win32")(
		"keeps the descriptor guard of a driver that a capability listener starts inside the previous driver's release",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-guard-handoff-"));
			try {
				const probe = path.join(root, "probe.ts");
				// The terminal answered the keyboard query, so the first driver's input resets its capabilities when it
				// stops, inside its release(), and the listener starts the second driver there. The test adds the listener
				// only after the keyboard reply has landed: the stop's reset is then the one update left to call it.
				await Bun.write(
					probe,
					`
					import * as fs from "node:fs";
					import { createTerminalDriver } from ${DRIVER_MODULE};
					import { isTerminalOutputGuarded } from ${GUARD_MODULE};
					const first = createTerminalDriver();
					await first.start();
					if (!first.capabilities.kittyKeyboard) {
						const reported = Promise.withResolvers();
						const off = first.onCapabilities(next => {
							if (next.kittyKeyboard) reported.resolve();
						});
						await reported.promise;
						off();
					}
					let phase = "running";
					let listenerPhase;
					let second;
					let secondStarting;
					first.onCapabilities(() => {
						listenerPhase ??= phase;
						second ??= createTerminalDriver();
						secondStarting ??= second.start();
					});
					phase = "stopping";
					await first.stop();
					phase = "stopped";
					const guardedAfterFirst = isTerminalOutputGuarded("stderr");
					await secondStarting;
					const secondHolds = second?.holdsTerminal() ?? false;
					await second?.stop();
					const report = {
						listenerPhase,
						guardedAfterFirst,
						secondHolds,
						guardedAfterSecond: isTerminalOutputGuarded("stderr"),
					};
					fs.writeSync(1, "\\nREPORT " + JSON.stringify(report) + "\\n");
					`,
				);
				const chunks: string[] = [];
				const closed = Promise.withResolvers<void>();
				// The child's probes follow its environment (TERM, TMUX, TERM_PROGRAM): give it a fixed one.
				const child = Bun.spawn([process.execPath, probe], {
					env: { PATH: process.env.PATH ?? "", HOME: root, TERM: "xterm-256color" },
					timeout: 20_000,
					terminal: {
						cols: 80,
						rows: 24,
						data(terminal, data) {
							const text = Buffer.from(data).toString("latin1");
							chunks.push(text);
							const reply = answer(text);
							if (reply) terminal.write(reply);
						},
						exit() {
							closed.resolve();
						},
					},
				});
				expect(await child.exited).toBe(0);
				await closed.promise;
				child.terminal?.close();
				const report = chunks.join("").match(/REPORT (\{.*\})/)?.[1];
				expect(JSON.parse(report ?? "null")).toEqual({
					listenerPhase: "stopping",
					guardedAfterFirst: true,
					secondHolds: true,
					guardedAfterSecond: false,
				});
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
});
