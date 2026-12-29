/**
 * `--allow-unleased-resume[=<id>]` names exactly one session. Bare, it covers the session this command line opens;
 * with an id, that session alone. The id comes after `=`, or as the next argument when that argument is a whole
 * session id: read the same either way, so a session id never becomes prompt text that leaves the consent bare, and
 * a prompt after the bare flag stays the prompt. An empty id names none, and two flags that name different ids name
 * two: both are usage errors. The same id twice is one session. Given bare and with an id, the id decides, in either
 * order.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { flagConsumesValue, restartArgv } from "@oh-my-pi/pi-coding-agent/cli/flag-tables";
import { extractProfileFlags } from "@oh-my-pi/pi-coding-agent/cli/profile-bootstrap";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const A = "019ea530-5e55-7000-8000-00000000a0a0";
const B = "019ea530-5e55-7000-8000-00000000b0b0";

describe("--allow-unleased-resume names one session", () => {
	it("binds the bare flag to the session the command opens, and an id to that session alone", () => {
		expect(parseArgs(["--allow-unleased-resume"]).allowUnleasedResume).toBe(true);
		expect(parseArgs([`--allow-unleased-resume=${A}`]).allowUnleasedResume).toBe(A);
		// The control: without the flag there is no opt-in at all.
		expect(parseArgs([]).allowUnleasedResume).toBeUndefined();
	});

	it("reads a session id after a space as the flag's value, as the = form reads it", () => {
		const spaced = parseArgs(["--allow-unleased-resume", A]);
		expect({ consent: spaced.allowUnleasedResume, messages: spaced.messages }).toEqual({ consent: A, messages: [] });
		// Either case, as a whole id is taken: the value is the one the = form gives, not a lowercased copy.
		const upper = A.toUpperCase();
		expect(parseArgs(["--allow-unleased-resume", upper]).allowUnleasedResume).toBe(
			parseArgs([`--allow-unleased-resume=${upper}`]).allowUnleasedResume,
		);
		// After the id, the next argument is the prompt again.
		const thenPrompt = parseArgs(["--allow-unleased-resume", A, "fix the bug"]);
		expect({ consent: thenPrompt.allowUnleasedResume, messages: thenPrompt.messages }).toEqual({
			consent: A,
			messages: ["fix the bug"],
		});
	});

	it("leaves any other argument after the bare flag as the prompt", () => {
		for (const next of ["fix the bug", "cafe", A.slice(0, 8), `${A}x`, "./session.jsonl"]) {
			const parsed = parseArgs(["--allow-unleased-resume", next]);
			expect({ consent: parsed.allowUnleasedResume, messages: parsed.messages }).toEqual({
				consent: true,
				messages: [next],
			});
		}
		// A session id meant as the prompt goes after `--`.
		const literal = parseArgs(["--allow-unleased-resume", "--", A]);
		expect({ consent: literal.allowUnleasedResume, messages: literal.messages }).toEqual({
			consent: true,
			messages: [A],
		});
	});

	it("counts a spaced id and an = id as the session they name", () => {
		expect(() => parseArgs(["--allow-unleased-resume", A, `--allow-unleased-resume=${B}`])).toThrow(
			`--allow-unleased-resume names more than one session (${A}, ${B})`,
		);
		expect(parseArgs(["--allow-unleased-resume", A, `--allow-unleased-resume=${A}`]).allowUnleasedResume).toBe(A);
	});

	it("keeps the same boundary where the argv is read before or after the parse", () => {
		// The relaunch and subcommand readers take the spaced id with the flag, and nothing else.
		expect(flagConsumesValue("--allow-unleased-resume", A)).toBe(true);
		expect(flagConsumesValue("--allow-unleased-resume", "fix")).toBe(false);
		expect(restartArgv(["--allow-unleased-resume", A, "--model", "m"], "/s.jsonl")).toEqual([
			"--model",
			"m",
			"--restore",
			"/s.jsonl",
		]);
		// A profile taken out from between the flag and an id must not make the id the flag's: it was the prompt.
		const between = parseArgs(extractProfileFlags(["--allow-unleased-resume", "--profile", "work", A]).argv);
		expect({ consent: between.allowUnleasedResume, messages: between.messages }).toEqual({
			consent: true,
			messages: [A],
		});
		const after = parseArgs(extractProfileFlags(["--allow-unleased-resume", A, "--profile", "work"]).argv);
		expect({ consent: after.allowUnleasedResume, messages: after.messages }).toEqual({ consent: A, messages: [] });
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
