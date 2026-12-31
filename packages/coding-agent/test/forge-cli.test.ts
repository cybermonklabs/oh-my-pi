import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { type ForgeCliSpec, runForgeCli } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { TempDir } from "@oh-my-pi/pi-utils";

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

const saved = { ...process.env };

afterEach(() => {
	for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
	Object.assign(process.env, saved);
});

it.skipIf(process.platform === "win32")(
	"gives gh the environment of the moment it runs, under gh's own overrides",
	async () => {
		using bin = TempDir.createSync("@pi-forge-env-");
		await Bun.write(
			bin.join("gh"),
			'#!/bin/sh\nprintf "%s" "$OMP_SESSION_ID $GIT_TERMINAL_PROMPT $GH_PROMPT_DISABLED ${LC_ALL-unset}"\n',
		);
		await Bun.$`chmod +x ${bin.join("gh")}`.quiet();
		// Set after `utils/github` loaded, as a session_start hook sets the session id.
		process.env.PATH = `${bin.path()}${path.delimiter}${saved.PATH ?? ""}`;
		process.env.OMP_SESSION_ID = "session-set-after-load";
		Object.assign(process.env, { GIT_TERMINAL_PROMPT: "1", GH_PROMPT_DISABLED: "0", LC_ALL: "de_DE" });

		const result = await github.run(process.cwd(), ["--version"]);

		expect(result.stdout).toBe("session-set-after-load 0 1 unset");
	},
);
