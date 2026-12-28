/**
 * `--allow-unleased-resume[=<id>]` names exactly one session. Bare, it covers the session this command line opens;
 * with an id, that session alone. An empty id names none, and two flags that name different ids name two: both are
 * usage errors. The same id twice is one session. Given bare and with an id, the id decides, in either order.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const A = "019ea530-5e55-7000-8000-00000000a0a0";
const B = "019ea530-5e55-7000-8000-00000000b0b0";

describe("--allow-unleased-resume names one session", () => {
	it("binds the bare flag to the session the command opens, and an id to that session alone", () => {
		expect(parseArgs(["--allow-unleased-resume"]).allowUnleasedResume).toBe(true);
		expect(parseArgs([`--allow-unleased-resume=${A}`]).allowUnleasedResume).toBe(A);
		// The id travels inline only: a token after the bare flag is the message, not an id.
		const spaced = parseArgs(["--allow-unleased-resume", A]);
		expect(spaced.allowUnleasedResume).toBe(true);
		expect(spaced.messages).toEqual([A]);
		// The control: without the flag there is no opt-in at all.
		expect(parseArgs([]).allowUnleasedResume).toBeUndefined();
	});

	it("refuses an empty id as a usage error", () => {
		expect(() => parseArgs(["--allow-unleased-resume="])).toThrow(CliUsageError);
		expect(() => parseArgs(["--allow-unleased-resume="])).toThrow("--allow-unleased-resume= names no session");
		expect(() => parseArgs(["--allow-unleased-resume=  "])).toThrow(CliUsageError);
	});

	it("refuses two flags that name different sessions, and takes the same id twice as one", () => {
		expect(() => parseArgs([`--allow-unleased-resume=${A}`, `--allow-unleased-resume=${B}`])).toThrow(CliUsageError);
		expect(() => parseArgs([`--allow-unleased-resume=${A}`, `--allow-unleased-resume=${B}`])).toThrow(
			`--allow-unleased-resume names more than one session (${A}, ${B})`,
		);
		expect(parseArgs([`--allow-unleased-resume=${A}`, `--allow-unleased-resume=${A}`]).allowUnleasedResume).toBe(A);
	});

	it("lets the id decide when the flag also comes bare, in either order", () => {
		expect(parseArgs([`--allow-unleased-resume=${A}`, "--allow-unleased-resume"]).allowUnleasedResume).toBe(A);
		expect(parseArgs(["--allow-unleased-resume", `--allow-unleased-resume=${A}`]).allowUnleasedResume).toBe(A);
	});
});

describe("--allow-unleased-resume on the command line", () => {
	async function launch(args: string[]): Promise<{ exitCode: number; stderr: string }> {
		using home = TempDir.createSync("@omp-unleased-consent-home-");
		const root = home.path();
		const proc = Bun.spawn([process.execPath, cliEntry, "--no-extensions", ...args], {
			cwd: root,
			env: {
				...process.env,
				HOME: root,
				PI_CODING_AGENT_DIR: path.join(root, "agent"),
				XDG_CONFIG_HOME: path.join(root, "config"),
				XDG_DATA_HOME: path.join(root, "data"),
				XDG_STATE_HOME: path.join(root, "state"),
				XDG_CACHE_HOME: path.join(root, "cache"),
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		return { exitCode, stderr };
	}

	it("exits with a usage error for an empty id and for two different ids, before it opens anything", async () => {
		const empty = await launch(["--allow-unleased-resume=", "-p", "hi"]);
		expect(empty.stderr).toContain("--allow-unleased-resume= names no session");
		expect(empty.exitCode).toBe(2);
		const two = await launch([`--allow-unleased-resume=${A}`, `--allow-unleased-resume=${B}`, "-p", "hi"]);
		expect(two.stderr).toContain("--allow-unleased-resume names more than one session");
		expect(two.exitCode).toBe(2);
	}, 120_000);
});
