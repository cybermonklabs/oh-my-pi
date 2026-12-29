import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "../packages/utils/src/temp";
import { smokeEnv } from "./ci-test-cli";

test("source CLI smoke keeps PATH and replaces the developer's omp environment", () => {
	const runtime = path.resolve("smoke-runtime");
	const xdg = path.join(runtime, "xdg");
	const env = smokeEnv(
		{
			PATH: "fixture-path",
			HOME: "developer-home",
			XDG_CONFIG_HOME: "developer-xdg",
			GH_TOKEN: "fixture-token",
			AWS_PROFILE: "developer",
			OPENAI_API_KEY: "fixture-key",
			TERN_SOCKET: "developer-socket",
			OMP_AUTH_BROKER_URL: "http://not-a-secret.invalid",
			OMP_PROFILE: "developer",
			PI_CONFIG_DIR: "developer-config",
			PI_TEST_RUNTIME: "1",
			PI_NATIVES_DIR: "developer-natives",
			BUN_OPTIONS: "--env-file=/home/developer/.env",
			BUN_INSPECT_PRELOAD: "/home/developer/preload.ts",
			UNSET: undefined,
		},
		runtime,
	);

	expect(env).toEqual({
		PATH: "fixture-path",
		HOME: runtime,
		USERPROFILE: runtime,
		PI_CODING_AGENT_DIR: path.join(runtime, "agent"),
		XDG_CACHE_HOME: xdg,
		XDG_CONFIG_HOME: xdg,
		XDG_DATA_HOME: xdg,
		XDG_STATE_HOME: xdg,
	});
});

// `smoke_cli` of scripts/install-tests/run-ci.sh, run with stand-ins for the installed omp and for
// `bun`, each writing down what it was started with.
test.skipIf(process.platform === "win32")(
	"install CLI smoke starts omp without the developer's omp environment, in a home of its own",
	async () => {
		const repoRoot = path.join(import.meta.dir, "..");
		await using work = await TempDir.create("@omp-install-smoke-test-");
		const script = fs.readFileSync(path.join(repoRoot, "scripts", "install-tests", "run-ci.sh"), "utf8");
		const smokeCli = script.slice(script.indexOf("smoke_cli() ("), script.indexOf("\nfind_tarball()"));
		expect(smokeCli).toStartWith("smoke_cli() (");
		const bin = work.join("bin");
		fs.mkdirSync(bin);
		const log = work.join("calls.log");
		const omp = work.join("omp");
		// The installed omp: its directory, home, data directory, and the broker, marker and Bun
		// options it sees.
		fs.writeFileSync(
			omp,
			`#!/bin/sh\nprintf 'omp|%s|%s|%s|%s|%s|%s|%s\\n' "$*" "$PWD" "$HOME" "$XDG_DATA_HOME" "\${OMP_AUTH_BROKER_URL-unset}" "\${PI_TEST_RUNTIME-unset}" "\${BUN_OPTIONS-unset}" >> "$SMOKE_CALLS"\n`,
			{ mode: 0o755 },
		);
		// A file of the developer's that their Bun options name: a Bun-run omp would load it.
		const developerEnv = work.join("developer.env");
		fs.writeFileSync(developerEnv, "OMP_AUTH_BROKER_URL=http://from-a-named-file.invalid\n");
		// `bun`: this Bun for the smoke's own script, which lists the names to drop; a record otherwise.
		fs.writeFileSync(
			path.join(bin, "bun"),
			`#!/bin/sh\ncase "$*" in *ci-test-cli.ts*) exec "$SMOKE_REAL_BUN" "$@" ;; esac\nprintf 'bun|%s\\n' "$*" >> "$SMOKE_CALLS"\n`,
			{ mode: 0o755 },
		);
		const run = Bun.spawnSync(["/bin/bash", "-c", `set -euo pipefail\n${smokeCli}\nsmoke_cli "$1"`, "bash", omp], {
			cwd: work.path(),
			env: {
				PATH: `${bin}:/usr/bin:/bin`,
				ROOT_DIR: repoRoot,
				WORK_DIR: work.path(),
				SMOKE_CALLS: log,
				SMOKE_REAL_BUN: process.execPath,
				HOME: work.join("developer"),
				XDG_DATA_HOME: work.join("developer", "xdg"),
				OMP_AUTH_BROKER_URL: "http://not-a-secret.invalid",
				PI_TEST_RUNTIME: "1",
				BUN_OPTIONS: `--env-file=${developerEnv}`,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		const calls = fs
			.readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map(line => line.split("|"));
		const runtime = calls[0]![2]!;
		expect(path.dirname(runtime)).toBe(work.path());
		expect(calls).toEqual([
			...["--version", "--help", "stats --summary", "--smoke-test"].map(args => [
				"omp",
				args,
				runtime,
				runtime,
				path.join(runtime, "xdg"),
				"unset",
				"unset",
				"unset",
			]),
			["bun", `--no-env-file ${path.join(repoRoot, "scripts", "install-tests", "settings-session.ts")} ${omp}`],
		]);
	},
	30_000,
);
