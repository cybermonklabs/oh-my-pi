/**
 * A stop request (SIGTERM) that comes while a resumed transcript still retires into terminal history, a few blocks
 * per frame: the process exits through its real signal handlers under a real pty, and the terminal must hold every
 * block once, in order, as after a graceful exit (the renderer writes what it still owes before handing back).
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { KittyTerminal } from "kitty-vt-wasm";

const BLOCKS = 120;
const COLUMNS = 80;
const ROWS = 24;

it.skipIf(process.platform === "win32")(
	"writes every block into terminal history when SIGTERM stops the host mid catch-up",
	async () => {
		using home = TempDir.createSync("@pi-tui-signal-exit-");
		const session = new PtySession();
		let output = "";
		let pid = 0;
		/** The output when the signal went: sent as soon as the first block reached the terminal. */
		let atSignal: string | undefined;
		const run = session.startArgv(
			{
				application: process.execPath,
				args: [path.join(import.meta.dir, "signal-exit-host.tsx"), String(BLOCKS)],
				cwd: path.resolve(import.meta.dir, "../.."),
				env: {
					HOME: home.path(),
					XDG_CONFIG_HOME: path.join(home.path(), "config"),
					XDG_DATA_HOME: path.join(home.path(), "data"),
					XDG_STATE_HOME: path.join(home.path(), "state"),
					XDG_CACHE_HOME: path.join(home.path(), "cache"),
					PI_CODING_AGENT_DIR: path.join(home.path(), "agent"),
					TERM: "xterm-256color",
					TMUX: "",
				},
				cols: COLUMNS,
				rows: ROWS,
				timeoutMs: 30_000,
			},
			(error, chunk) => {
				if (error || !chunk) return;
				output += chunk;
				if (atSignal === undefined && pid > 0 && output.includes("block 0 end")) {
					atSignal = output;
					process.kill(pid, "SIGTERM");
				}
			},
			(error, child) => {
				if (!error) pid = child;
			},
		);
		const result = await run;

		if (atSignal === undefined) throw new Error(`the host wrote no block: ${JSON.stringify(output.slice(-400))}`);

		// The signal came while blocks still waited for their frame: only the oldest ones had reached the terminal.
		expect(atSignal).not.toContain(`block ${BLOCKS / 2} end`);
		expect(result.exitCode).toBe(143);
		const term = KittyTerminal.createSync({ columns: COLUMNS, rows: ROWS, scrollback: 10_000 });
		term.write(output);
		const shown = [
			...Array.from({ length: term.scrollbackLength }, (_, i) => term.scrollbackLine(i) ?? ""),
			...Array.from({ length: ROWS }, (_, y) => term.line(y)),
		]
			.map(line => line.trimEnd())
			.filter(line => line.startsWith("block "));
		expect(shown).toEqual(
			Array.from({ length: BLOCKS }, (_, i) => [`block ${i} start`, `block ${i} body`, `block ${i} end`]).flat(),
		);
	},
	40_000,
);
