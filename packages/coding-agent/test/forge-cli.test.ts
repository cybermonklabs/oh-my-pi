import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ForgeCliSpec, runForgeCli } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { writeFakeExecutable } from "./helpers/fake-executable";

const spec: ForgeCliSpec = {
	bin: process.execPath,
	displayName: "fixture forge",
	installMessage: "fixture runtime unavailable",
	env: {},
	timeoutMs: 10_000,
};
const captureBytes = 8 * 1024 * 1024;

function write(expression: string, check = true) {
	return runForgeCli(spec, process.cwd(), ["-e", `process.stdout.write(${expression})`], undefined, check);
}

it("reports truncated stdout even when the forge exits successfully", async () => {
	const result = await write(`"x".repeat(${captureBytes}) + "OMITTED_AFTER_CAP"`, false);
	expect(result).toMatchObject({ exitCode: 0, stdoutTruncated: true });
	expect(result.stdout).not.toContain("OMITTED_AFTER_CAP");
	expect(result.stdout).toContain("subprocess output truncated after 8 MiB");
	expect(Buffer.byteLength(result.stdout)).toBeLessThan(captureBytes + 1024);
});

it("keeps stdout at the exact cap and does not interpret literal marker text as truncation", async () => {
	const exact = await write(`"x".repeat(${captureBytes})`);
	expect(exact.stdoutTruncated).not.toBe(true);
	expect(Buffer.byteLength(exact.stdout)).toBe(captureBytes);
	const marker = `[${spec.bin} subprocess output truncated after 8 MiB]`;
	const literal = await write(JSON.stringify(marker));
	expect(literal.stdoutTruncated).not.toBe(true);
	expect(literal.stdout).toBe(marker);
});

describe("forge spawn environment", () => {
	const names = [
		"PATH",
		"OMP_SESSION_ID",
		"GH_REPO",
		"FORGE_FIXTURE_PROCESS",
		"FORGE_FIXTURE_SPEC",
		"FORGE_FIXTURE_CALL",
	];
	const saved = new Map(names.map(name => [name, process.env[name]]));
	let dir: string | undefined;

	afterEach(async () => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		if (dir) await removeWithRetries(dir);
		dir = undefined;
	});

	it("builds each child's environment when it spawns: the process, then the spec, then the call", async () => {
		process.env.FORGE_FIXTURE_PROCESS = "process";
		process.env.FORGE_FIXTURE_SPEC = "process";
		process.env.FORGE_FIXTURE_CALL = "process";
		const print = ["PROCESS", "SPEC", "CALL"]
			.map(name => `process.env.FORGE_FIXTURE_${name} ?? "<unset>"`)
			.join(", ");

		const result = await runForgeCli(
			{ ...spec, env: { FORGE_FIXTURE_SPEC: "spec", FORGE_FIXTURE_CALL: "spec" } },
			process.cwd(),
			["-e", `process.stdout.write([${print}].join("|"))`],
			undefined,
			true,
			{ FORGE_FIXTURE_CALL: "call" },
		);

		expect(result.stdout).toBe("process|spec|call");
	});

	it("gives gh the session id set after it loaded, and the call's own repository", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "forge-env-"));
		writeFakeExecutable(
			dir,
			"gh",
			'process.stdout.write([process.env.OMP_SESSION_ID, process.env.GH_REPO].join("|"));',
		);
		process.env.PATH = `${dir}${path.delimiter}${saved.get("PATH") ?? ""}`;
		// Set after `utils/github` loaded, as a session hook sets the session id.
		process.env.OMP_SESSION_ID = "session-set-after-load";
		process.env.GH_REPO = "process/repo";

		const result = await github.run(process.cwd(), ["--version"], undefined, { env: { GH_REPO: "call/repo" } });

		expect(result.stdout).toBe("session-set-after-load|call/repo");
	});
});
