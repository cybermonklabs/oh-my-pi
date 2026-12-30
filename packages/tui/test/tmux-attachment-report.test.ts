/**
 * tmux attachment report parsing.
 *
 * The parser decides whether a pane may reduce its frame rate. Every row below was read
 * off a real tmux 3.8 server; the shapes are not invented.
 *
 * Contract this test defends: only a report that positively shows nobody
 * attached, for a pane this process owns, may answer `false`. Everything else
 * answers `undefined`, which the renderer treats as watched.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseTmuxAttachmentReport } from "../src/driver/mux/tmux";

const OWNED = () => true;
const FOREIGN = () => false;

describe("parseTmuxAttachmentReport", () => {
	it.each([
		["detached, ungrouped (group field empty)", "0\t\t/dev/pts/4", false],
		["own session attached", "1\t\t/dev/pts/4", true],
		["own session attached, resolved through a grouped sibling", "0\t1\t/dev/pts/4", true],
		["grouped, nobody attached", "0\t0\t/dev/pts/4", false],
		["only the grouped sibling attached", "1\t1\t/dev/pts/4", true],
		["several clients", "3\t3\t/dev/pts/4", true],
	])("%s", (_name, report, expected) => {
		expect(parseTmuxAttachmentReport(report, OWNED)).toBe(expected);
	});

	it.each([
		["a pane the server no longer has still exits 0, with empty fields", "\t\t"],
		["no counts at all", "\t\t/dev/pts/4"],
		["a tmux that printed nothing", ""],
		["an unparseable count with no pane tty", "yes"],
		["a report missing its pane tty", "0\t0"],
	])("cannot establish an empty audience: %s", (_name, report) => {
		expect(parseTmuxAttachmentReport(report, OWNED)).toBeUndefined();
	});

	it("refuses a pane that is not this process's terminal", () => {
		// `TMUX`/`TMUX_PANE` are inherited by anything a pane launches, so a GUI
		// terminal started from a detached pane must not read that pane's empty
		// audience as its own window's.
		expect(parseTmuxAttachmentReport("0\t0\t/dev/pts/4", FOREIGN)).toBeUndefined();
		expect(parseTmuxAttachmentReport("1\t1\t/dev/pts/4", FOREIGN)).toBeUndefined();
	});

	it("passes the reported pane tty to the ownership check, trimmed", () => {
		const seen: string[] = [];
		parseTmuxAttachmentReport("0\t0\t /dev/pts/9 ", tty => {
			seen.push(tty);
			return true;
		});
		expect(seen).toEqual(["/dev/pts/9"]);
	});
});

describe.skipIf(process.platform === "win32")("tmux attachment with guarded stdout", () => {
	it("detects an owned detached pane without claiming a foreign or missing terminal", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-audience-"));
		try {
			// Substitute only tmux's wire report; descriptor ownership and redirection stay real.
			const tmux = path.join(root, "tmux");
			await Bun.write(tmux, "#!/bin/sh\nprintf '%s\\n' \"$TMUX_ATTACHMENT_REPORT\"\n");
			fs.chmodSync(tmux, 0o755);

			// Keep a second PTY alive: inherited TMUX_PANE must not claim another terminal's audience.
			const foreignReady = Promise.withResolvers<string>();
			const foreignClosed = Promise.withResolvers<void>();
			let foreignOutput = "";
			const foreign = Bun.spawn(["sh", "-c", "tty && read -r line"], {
				terminal: {
					data(_terminal, data) {
						foreignOutput += Buffer.from(data).toString("utf8");
						if (foreignOutput.includes("\n")) foreignReady.resolve(foreignOutput.split("\n")[0]!.trim());
					},
					exit: () => foreignClosed.resolve(),
				},
				timeout: 20_000,
			});
			try {
				const foreignTty = await Promise.race([
					foreignReady.promise,
					foreign.exited.then(code => {
						throw new Error(`Foreign PTY exited before the probe (exit ${code}): ${foreignOutput}`);
					}),
				]);
				const chunks: Buffer[] = [];
				const terminalExited = Promise.withResolvers<void>();
				const proc = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						"--no-install",
						path.join(import.meta.dir, "fixtures/tmux-audience-probe.ts"),
						root,
						foreignTty,
					],
					{
						env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
						terminal: {
							data(_terminal, data) {
								chunks.push(Buffer.from(data));
							},
							exit: () => terminalExited.resolve(),
						},
						timeout: 10_000,
					},
				);
				try {
					const exitCode = await proc.exited;
					await terminalExited.promise;
					const output = Buffer.concat(chunks).toString("utf8").replaceAll("\r\n", "\n").trim();
					expect(exitCode, output).toBe(0);
					expect(JSON.parse(output)).toEqual({ guarded: true, owned: false, foreign: null, missing: null });
				} finally {
					if (proc.exitCode === null) proc.kill();
					await proc.exited;
					proc.terminal?.close();
				}
			} finally {
				if (foreign.exitCode === null) foreign.kill();
				await foreign.exited;
				foreign.terminal?.close();
				await foreignClosed.promise;
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
