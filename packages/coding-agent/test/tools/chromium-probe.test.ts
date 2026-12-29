import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { chromiumCdpAvailable, chromiumDevToolsListening } from "./chromium-probe";

// The same executable the gate probes; none resolving is the one reason to skip the real-browser case.
const REAL_EXECUTABLE = process.platform === "linux" ? await ensureChromiumExecutable() : undefined;

/**
 * Whether this host can load `executable` at all, read apart from the probe: `--version` exits 0 once the dynamic
 * loader has found every library Chrome links, and 127 with "error while loading shared libraries" when one is
 * missing (a runner without Chrome's system libraries). That refusal is the host the probe exists to count as
 * unavailable. Any other answer is no reading, so it throws with what Chrome printed.
 */
function hostLoads(executable: string): boolean {
	const result = Bun.spawnSync([executable, "--version"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 20_000,
	});
	if (result.exitCode === 0) return true;
	const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
	if (result.exitCode === 127 && output.includes("error while loading shared libraries")) return false;
	throw new Error(`${executable} --version ended with ${result.exitCode ?? result.signalCode}: ${output}`);
}

/**
 * A browser that answers its first `/json/version` as Chrome's DevTools endpoint does, marking that it answered
 * (`ANSWERED_MARKER`), and exits at any later request. A probe that missed the endpoint leaves no mark; one that
 * polls on past the answer finds the browser gone.
 */
const ANSWERING_BROWSER = `
const flag = process.argv.find(arg => arg.startsWith("--remote-debugging-port="));
const port = Number(flag?.slice("--remote-debugging-port=".length));
let answered = false;
Bun.serve({
	hostname: "127.0.0.1",
	port,
	fetch(request) {
		if (answered || new URL(request.url).pathname !== "/json/version") process.exit(0);
		answered = true;
		require("node:fs").writeFileSync(process.env.ANSWERED_MARKER, "");
		return Response.json({ Browser: "AnsweringBrowser/1.0" });
	},
});
`;

// What the browser suites' gate decides: skip only on evidence the browser cannot run here.
describe("chromium probe", () => {
	let dir = "";

	async function fakeExecutable(name: string, script: string): Promise<string> {
		const file = path.join(dir, name);
		await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		return file;
	}

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-chromium-probe-test-"));
	});

	afterAll(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"counts a browser that is still starting when the wait runs out as available",
		async () => {
			// Stays alive without ever answering CDP, as Chrome does on a host too loaded to start it in time.
			const starting = await fakeExecutable("starting-browser", "exec sleep 30");
			expect(await chromiumCdpAvailable(starting, 300)).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")(
		"counts a browser that exits before CDP answers as unavailable",
		async () => {
			// Chrome's exit when a system library such as libnspr4 is missing.
			const missingLibrary = await fakeExecutable("missing-library", "exit 127");
			expect(await chromiumCdpAvailable(missingLibrary, 300)).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")("counts an executable that cannot be spawned as unavailable", async () => {
		expect(await chromiumCdpAvailable(path.join(dir, "no-such-browser"), 300)).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"counts a browser whose CDP endpoint answers as available",
		async () => {
			const script = path.join(dir, "answering-browser.js");
			const marker = path.join(dir, "answering-browser.answered");
			await Bun.write(script, ANSWERING_BROWSER);
			const answering = await fakeExecutable(
				"answering-browser",
				`ANSWERED_MARKER="${marker}" exec "${process.execPath}" "${script}" "$@"`,
			);
			// The wait outlasts the fake's start on a loaded host; it ends at the answer, not at the wait's end.
			expect(await chromiumCdpAvailable(answering, 10_000)).toBe(true);
			expect(await Bun.file(marker).exists()).toBe(true);
		},
		30_000,
	);

	it.skipIf(!REAL_EXECUTABLE)(
		"counts this host's Chromium as available exactly when the host can load it",
		async () => {
			// A Chromium whose libraries are missing exists on disk and cannot run: the probe must say so, or the
			// browser suites fail at launch instead of skipping. One that loads must read as available.
			const executable = REAL_EXECUTABLE ?? "";
			expect(await chromiumCdpAvailable(executable)).toBe(hostLoads(executable));
		},
		30_000,
	);
});

// The wait a test makes for a Chromium it launched: Chromium's own report, or its exit.
describe.skipIf(process.platform === "win32")("chromium DevTools listening", () => {
	it("resolves with the endpoint once Chromium reports it is listening", async () => {
		const child = Bun.spawn(
			["/bin/sh", "-c", 'echo "DevTools listening on ws://127.0.0.1:9/devtools/browser/x" >&2; exec sleep 30'],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		try {
			expect(await chromiumDevToolsListening(child)).toBe("ws://127.0.0.1:9/devtools/browser/x");
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	});

	it("rejects with what Chromium printed when it exits first", async () => {
		const child = Bun.spawn(
			["/bin/sh", "-c", 'echo "error while loading shared libraries: libnspr4.so" >&2; exit 127'],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		const error = await chromiumDevToolsListening(child).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(String(error)).toContain("exited (code 127) before its DevTools endpoint was listening");
		expect(String(error)).toContain("libnspr4.so");
	});
});
