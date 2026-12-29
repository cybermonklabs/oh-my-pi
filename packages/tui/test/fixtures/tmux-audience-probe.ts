/** Runs only in a PTY subprocess: the guard replaces this process's fd 1, never the test runner's. */
import * as fs from "node:fs";
import * as path from "node:path";
import * as tty from "node:tty";
import {
	guardTerminalOutput,
	isTerminalOutputGuarded,
	releaseTerminalOutput,
	terminalOutputFd,
} from "@oh-my-pi/pi-utils/terminal-output-guard";
import { tmuxSessionHasAttachedClients } from "../../src/driver/mux/tmux";

const directory = process.argv[2]!;
const foreignTty = process.argv[3]!;
const terminal = terminalOutputFd();
if (terminal === null) throw new Error("The audience probe needs a private terminal descriptor");
const named = Bun.spawnSync(["tty"], { stdin: "inherit" });
if (named.exitCode !== 0) throw new Error(`Cannot identify the probe's PTY: ${named.stderr.toString()}`);
const paneTty = named.stdout.toString().trim();
if (fs.statSync(paneTty).rdev === fs.statSync(foreignTty).rdev) {
	throw new Error("The foreign pane must belong to a different PTY");
}

const probe = (reportedTty: string) =>
	tmuxSessionHasAttachedClients({
		PATH: directory,
		TMUX_PANE: "%1",
		TMUX_ATTACHMENT_REPORT: `0\t0\t${reportedTty}`,
	});

// Match createTerminalDriver: open its private descriptor, then guard stdout before probing.
guardTerminalOutput({ stdout: true, redirectPath: path.join(directory, "redirect.log") });
try {
	const guarded = isTerminalOutputGuarded("stdout") && fs.fstatSync(1).isFile() && tty.isatty(terminal);
	const owned = await probe(paneTty);
	const foreign = await probe(foreignTty);
	const missing = await probe(path.join(directory, "missing-tty"));
	fs.writeSync(
		terminal,
		`${JSON.stringify({ guarded, owned: owned ?? null, foreign: foreign ?? null, missing: missing ?? null })}\n`,
	);
} finally {
	releaseTerminalOutput();
}
