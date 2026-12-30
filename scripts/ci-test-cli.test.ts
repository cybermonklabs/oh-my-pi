import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "../packages/utils/src/temp";
import { smokeEnv } from "./ci-test-cli";

const REPO_ROOT = path.join(import.meta.dir, "..");

describe("the source smoke's omp", () => {
	it("starts without the shell's names omp reads, in a home of its own", async () => {
		await using runtime = await TempDir.create("@omp-smoke-env-test-");
		// Made up, as a developer's shell names an auth broker, a profile, omp's directories, and Bun
		// options that load a file of theirs into every Bun process.
		const env = smokeEnv(
			{
				PATH: "/usr/bin:/bin",
				HOME: "/home/developer",
				OMP_AUTH_BROKER_URL: "http://127.0.0.1:9/not-a-broker",
				OMP_AUTH_BROKER_TOKEN: "not-a-secret",
				OMP_PROFILE: "work",
				PI_PROFILE: "work",
				PI_CONFIG_DIR: ".omp-developer",
				OMP_CONFIG_ROOT: "/home/developer/.omp-root",
				PI_NATIVES_DIR: "/home/developer/natives",
				PI_TEST_RUNTIME: "1",
				BUN_OPTIONS: "--env-file=/home/developer/.env",
				BUN_INSPECT_PRELOAD: "/home/developer/preload.ts",
			},
			runtime,
		);
		expect(env).toEqual({
			// The control: a name omp does not read is kept.
			PATH: "/usr/bin:/bin",
			HOME: runtime.path(),
			USERPROFILE: runtime.path(),
			PI_CODING_AGENT_DIR: runtime.join("agent"),
			XDG_CACHE_HOME: runtime.join("xdg"),
			XDG_CONFIG_HOME: runtime.join("xdg"),
			XDG_DATA_HOME: runtime.join("xdg"),
			XDG_STATE_HOME: runtime.join("xdg"),
		});
	});

	it("starts without them on Windows in whatever case the shell spells them", async () => {
		await using runtime = await TempDir.create("@omp-smoke-env-case-test-");
		// Windows reads `oMp_Auth_Broker_Url` as OMP_AUTH_BROKER_URL, and lists it as spelled.
		const shell = {
			Path: "C:\\bin",
			oMp_Auth_Broker_Url: "http://127.0.0.1:9/not-a-broker",
			pi_test_runtime: "1",
			bun_options: "--env-file=C:\\Users\\developer\\.env",
			Omp_Test_Shard: "1",
		};
		const kept = (platform: NodeJS.Platform) =>
			Object.keys(smokeEnv(shell, runtime, platform)).filter(name => name in shell);
		expect({ win32: kept("win32"), linux: kept("linux") }).toEqual({
			// A test runner's own control is kept, as in upper case.
			win32: ["Path", "Omp_Test_Shard"],
			// The control: elsewhere a name in another case is another name, which omp does not read.
			linux: ["Path", "oMp_Auth_Broker_Url", "pi_test_runtime", "bun_options", "Omp_Test_Shard"],
		});
	});
});

describe("the install smoke's omp", () => {
	// `smoke_cli` of scripts/install-tests/run-ci.sh, run with stand-ins for the installed omp and
	// for `bun`, each writing down what it was started with.
	it.skipIf(process.platform === "win32")(
		"starts without the shell's names omp reads, in a home and directory of its own",
		async () => {
			await using work = await TempDir.create("@omp-install-smoke-test-");
			const script = fs.readFileSync(path.join(REPO_ROOT, "scripts", "install-tests", "run-ci.sh"), "utf8");
			const smokeCli = script.slice(script.indexOf("smoke_cli() ("), script.indexOf("\nfind_tarball()"));
			expect(smokeCli).toStartWith("smoke_cli() (");
			const bin = work.join("bin");
			fs.mkdirSync(bin);
			const log = work.join("calls.log");
			const omp = work.join("omp");
			// The installed omp: its directory, home, data directory, the broker, the marker and the Bun
			// options it sees.
			fs.writeFileSync(
				omp,
				`#!/bin/sh\nprintf 'omp|%s|%s|%s|%s|%s|%s|%s\\n' "$*" "$PWD" "$HOME" "$XDG_DATA_HOME" "\${OMP_AUTH_BROKER_URL-unset}" "\${PI_TEST_RUNTIME-unset}" "\${BUN_OPTIONS-unset}" >> "$SMOKE_CALLS"\n`,
				{ mode: 0o755 },
			);
			// A file of the developer's that their Bun options name: a Bun-run omp would load it.
			const developerEnv = work.join("developer.env");
			fs.writeFileSync(developerEnv, "OMP_AUTH_BROKER_URL=http://127.0.0.1:9/from-a-named-file\n");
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
					ROOT_DIR: REPO_ROOT,
					WORK_DIR: work.path(),
					SMOKE_CALLS: log,
					SMOKE_REAL_BUN: process.execPath,
					// Made up, as a developer's shell holds them.
					HOME: work.join("developer"),
					XDG_DATA_HOME: work.join("developer", "xdg"),
					OMP_AUTH_BROKER_URL: "http://127.0.0.1:9/not-a-broker",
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
				["bun", `--no-env-file ${path.join(REPO_ROOT, "scripts", "install-tests", "settings-session.ts")} ${omp}`],
			]);
		},
		30_000,
	);
});
