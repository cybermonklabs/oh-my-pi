import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ForgeCliSpec, runForgeCli } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";

const spec: ForgeCliSpec = {
	bin: process.execPath,
	displayName: "fixture forge",
	installMessage: "fixture runtime unavailable",
	env: {},
	timeoutMs: 10_000,
};
const captureBytes = 8 * 1024 * 1024;

describe("forge stdout capture completeness", () => {
	it("reports truncated stdout even when the forge command succeeds", async () => {
		const result = await runForgeCli(
			spec,
			process.cwd(),
			["-e", `process.stdout.write("x".repeat(${captureBytes}) + "OMITTED_AFTER_CAP")`],
			undefined,
			false,
		);

		expect(result.exitCode).toBe(0);
		expect(result.stdoutTruncated).toBe(true);
		expect(result.stdout).not.toContain("OMITTED_AFTER_CAP");
		expect(result.stdout).toContain("subprocess output truncated after 8 MiB");
		expect(Buffer.byteLength(result.stdout)).toBeLessThan(captureBytes + 1024);
	});

	it("keeps an exact-cap stdout capture complete", async () => {
		const result = await runForgeCli(
			spec,
			process.cwd(),
			["-e", `process.stdout.write("x".repeat(${captureBytes}))`],
			undefined,
			true,
		);

		expect(result.stdoutTruncated).not.toBe(true);
		expect(Buffer.byteLength(result.stdout)).toBe(captureBytes);
	});

	it("does not mistake literal marker text for a truncated capture", async () => {
		const marker = `[${spec.bin} subprocess output truncated after 8 MiB]`;
		const result = await runForgeCli(
			spec,
			process.cwd(),
			["-e", `process.stdout.write(${JSON.stringify(marker)})`],
			undefined,
			true,
		);

		expect(result.stdout).toBe(marker);
		expect(result.stdoutTruncated).not.toBe(true);
	});
});

describe("forge spawn environment", () => {
	const saved = {
		PATH: process.env.PATH,
		OMP_SESSION_ID: process.env.OMP_SESSION_ID,
		GH_REPO: process.env.GH_REPO,
		GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
		GH_PROMPT_DISABLED: process.env.GH_PROMPT_DISABLED,
	};
	let tmp: string | undefined;

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
		tmp = undefined;
	});

	/** Put a `gh` on PATH that prints the named variable. */
	function fakeGhPrinting(variable: string): void {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "forge-env-"));
		fs.writeFileSync(path.join(tmp, "gh"), `#!/bin/sh\nprintf "%s" "$${variable}"\n`, { mode: 0o755 });
		process.env.PATH = `${tmp}${path.delimiter}${saved.PATH ?? ""}`;
	}

	it("gives gh the environment of the moment it runs, not of module load", async () => {
		// Set after `utils/github` loaded, as a session_start hook sets the session id.
		fakeGhPrinting("OMP_SESSION_ID");
		process.env.OMP_SESSION_ID = "session-set-after-load";

		const result = await github.run(process.cwd(), ["--version"]);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("session-set-after-load");
	});

	it("puts a call's own variables over the process environment", async () => {
		fakeGhPrinting("GH_REPO");
		process.env.GH_REPO = "process/repo";

		const result = await github.run(process.cwd(), ["--version"], undefined, { env: { GH_REPO: "call/repo" } });

		expect(result.stdout).toBe("call/repo");
	});

	it("keeps the shared and gh overrides over the process environment", async () => {
		fakeGhPrinting("GIT_TERMINAL_PROMPT");
		process.env.GIT_TERMINAL_PROMPT = "1";
		process.env.GH_PROMPT_DISABLED = "0";
		expect((await github.run(process.cwd(), ["--version"])).stdout).toBe("0");

		fs.writeFileSync(path.join(tmp!, "gh"), '#!/bin/sh\nprintf "%s" "$GH_PROMPT_DISABLED"\n', { mode: 0o755 });
		expect((await github.run(process.cwd(), ["--version"])).stdout).toBe("1");
	});
});
