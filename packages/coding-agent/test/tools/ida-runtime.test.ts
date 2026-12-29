import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { resolveBasicShell } from "@oh-my-pi/pi-utils/procmgr";

const TRUE = $which("true");
const PROBE = path.resolve(import.meta.dir, "../fixtures/ida-runtime-env.ts");
const KEYS = ["PYTHONPATH", "VIRTUAL_ENV", "GH_CONFIG_DIR"] as const;
const STARTUP_VALUES = {
	PYTHONPATH: "startup-python-path",
	VIRTUAL_ENV: "startup-virtual-env",
	GH_CONFIG_DIR: "startup-gh-config-dir",
};
const ABSENT = { PYTHONPATH: null, VIRTUAL_ENV: null, GH_CONFIG_DIR: null };
const IDALIB = process.platform === "darwin" ? "libidalib.dylib" : "libidalib.so";

async function runProbe(dir: TempDir, env: Record<string, string | undefined>, ...args: string[]) {
	const child = Bun.spawn([process.execPath, "--no-env-file", PROBE, dir.join("install"), ...args], {
		cwd: dir.path(),
		env,
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(20_000),
	});
	const [out, err, exit] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	expect(exit, err).toBe(0);
	return JSON.parse(out) as {
		pythonPath: string;
		env: Record<string, string | null>;
		IDADIR: string;
		SHELL?: string;
		CI?: string;
		GIT_EDITOR?: string;
	};
}

it.skipIf(!TRUE || process.platform === "win32").each([
	["absent at startup", null, false, ABSENT],
	["from the launcher", null, true, STARTUP_VALUES],
	["from the profile dotenv", "agent/.env", false, STARTUP_VALUES],
	["from the project dotenv", ".env", false, ABSENT],
	["from both the project dotenv and the launcher", ".env", true, STARTUP_VALUES],
] as const)(
	"IDA uses startup provenance for values %s",
	async (_label, dotenvPath, exec, expected) => {
		await using dir = await TempDir.create("@ida-runtime-env-");
		await Bun.write(dir.join("install", IDALIB), "");
		await Bun.write(dir.join("agent", "config.yml"), "eval:\n  envPassthrough:\n    names: [GH_CONFIG_DIR]\n");
		if (dotenvPath) {
			await Bun.write(dir.join(dotenvPath), KEYS.map(key => `${key}=${STARTUP_VALUES[key]}\n`).join(""));
		}
		const env: Record<string, string | undefined> = {
			...process.env,
			PI_CODING_AGENT_DIR: dir.join("agent"),
			PI_TEST_RUNTIME: "1",
		};
		for (const key of KEYS) delete env[key];
		if (exec) Object.assign(env, STARTUP_VALUES);
		expect((await runProbe(dir, env, TRUE!)).env).toEqual(expected);
	},
	25_000,
);

it.skipIf(!TRUE || process.platform === "win32").each(["VIRTUAL_ENV", "PATH"] as const)(
	"IDA auto-discovery ignores a post-start %s",
	async name => {
		await using dir = await TempDir.create("@ida-runtime-discovery-");
		await Bun.write(dir.join("install", IDALIB), "");
		const startupBin = dir.join("startup");
		const liveVenv = dir.join("live");
		const liveBin = path.join(liveVenv, "bin");
		await fs.mkdir(startupBin);
		await fs.mkdir(liveBin, { recursive: true });
		const startupPython = path.join(startupBin, "python");
		await fs.symlink(TRUE!, startupPython);
		await fs.symlink(TRUE!, path.join(liveBin, "python"));
		const env = {
			...process.env,
			PATH: startupBin,
			VIRTUAL_ENV: undefined,
			CONDA_PREFIX: undefined,
			PI_CODING_AGENT_DIR: dir.join("agent"),
			OMP_DOWNLOAD_ROOT: dir.join("downloads"),
			PI_TEST_RUNTIME: "1",
		};
		const result = await runProbe(
			dir,
			env,
			"",
			name === "VIRTUAL_ENV" ? liveVenv : "",
			name === "PATH" ? liveBin : "",
		);
		expect(result).toMatchObject({ pythonPath: startupPython, env: { VIRTUAL_ENV: null } });
	},
	25_000,
);

it.skipIf(!TRUE || process.platform === "win32").each(["IDADIR", "IDAUSR"] as const)(
	"IDA install discovery ignores a post-start %s",
	async key => {
		await using dir = await TempDir.create("@ida-startup-install-");
		const startup = dir.join("install");
		const live = dir.join("live-install");
		await Bun.write(dir.join("install", IDALIB), "");
		await Bun.write(dir.join("live-install", IDALIB), "");
		await Bun.write(
			dir.join("startup-user", "ida-config.json"),
			JSON.stringify({ Paths: { "ida-install-dir": startup } }),
		);
		await Bun.write(dir.join("live-user", "ida-config.json"), JSON.stringify({ Paths: { "ida-install-dir": live } }));
		const result = await runProbe(
			dir,
			{
				...process.env,
				IDADIR: key === "IDADIR" ? startup : undefined,
				IDAUSR: key === "IDAUSR" ? dir.join("startup-user") : undefined,
				IDA_PROBE_LIVE_IDADIR: key === "IDADIR" ? live : undefined,
				IDA_PROBE_LIVE_IDAUSR: key === "IDAUSR" ? dir.join("live-user") : undefined,
				PI_CODING_AGENT_DIR: dir.join("agent"),
				PI_TEST_RUNTIME: "1",
			},
			TRUE!,
		);
		expect(result.IDADIR).toBe(startup);
	},
	25_000,
);

it.skipIf(!TRUE || process.platform === "win32")(
	"IDA keeps shell-generated values and discovers a project dotenv virtualenv",
	async () => {
		await using dir = await TempDir.create("@ida-startup-shell-");
		await Bun.write(dir.join("install", IDALIB), "");
		await Bun.write(
			dir.join("agent", "config.yml"),
			"eval:\n  envPassthrough:\n    names: [SHELL, CI, GIT_EDITOR]\n",
		);
		const venv = dir.join("project-venv");
		const python = path.join(venv, "bin", "python");
		await fs.mkdir(path.dirname(python), { recursive: true });
		await fs.symlink(TRUE!, python);
		await Bun.write(dir.join(".env"), `VIRTUAL_ENV=${venv}\n`);
		const env = {
			...process.env,
			VIRTUAL_ENV: undefined,
			CONDA_PREFIX: undefined,
			PI_BASH_NO_CI: undefined,
			CLAUDE_BASH_NO_CI: undefined,
			SHELL: undefined,
			CI: undefined,
			GIT_EDITOR: undefined,
			IDA_PROBE_PRESERVE_ENV: "1",
			PI_CODING_AGENT_DIR: dir.join("agent"),
			PI_TEST_RUNTIME: "1",
		};
		expect(await runProbe(dir, env, "")).toMatchObject({
			SHELL: resolveBasicShell() ?? "sh",
			CI: "true",
			GIT_EDITOR: "true",
			pythonPath: python,
			env: { VIRTUAL_ENV: venv },
		});
	},
	25_000,
);
