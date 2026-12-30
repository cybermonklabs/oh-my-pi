import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	$envExact,
	$otelEnv,
	claimOmpOtelEnvFileEntry,
	filterChildShellEnv,
	filterProcessEnv,
	getDbBusyTimeoutMs,
	parseEnvFile,
	setInteractiveHost,
	stripGitRepoLocationEnv,
	withOmpOtelEnv,
} from "@oh-my-pi/pi-utils/env";
import { createProductionChildEnv } from "../../../scripts/test-env";

const tempDirs: string[] = [];

// Every variable `dirs.ts` consults to pick the profile, agent dir or config/state roots. A probe child
// must not inherit any of them from the developer's shell (e.g. OMP_PROFILE beats PI_PROFILE, and a
// named profile ignores PI_CODING_AGENT_DIR) or from the test preload (OMP_CONFIG_ROOT), or it would
// read a different agent dir or config root than its fixture home.
const DIR_RESOLUTION_ENV_RESET = {
	OMP_PROFILE: undefined,
	PI_PROFILE: undefined,
	PI_CONFIG_DIR: undefined,
	OMP_CONFIG_ROOT: undefined,
	OMP_DOWNLOAD_ROOT: undefined,
	XDG_DATA_HOME: undefined,
	XDG_STATE_HOME: undefined,
	XDG_CACHE_HOME: undefined,
};

const runtimeProbePath = path.join(import.meta.dir, "fixtures", "test-runtime-probe.ts");

// The probes' homes hold Bun's install cache, some 30 entries each, and a test makes up to a dozen
// of them: on a loaded disk, removing them took 8 to 10 seconds (measured), past Bun's 5-second
// default for a hook. The limit is that of the slowest tests here.
afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { force: true, recursive: true });
	}
}, 30_000);

function writeTempEnv(content: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-utils-env-"));
	tempDirs.push(dir);
	const filePath = path.join(dir, ".env");
	fs.writeFileSync(filePath, content);
	return filePath;
}

describe("getDbBusyTimeoutMs", () => {
	it("defaults to the bounded headless timeout", () => {
		const previous = setInteractiveHost(false);
		try {
			expect(getDbBusyTimeoutMs()).toBe(1000);
		} finally {
			setInteractiveHost(previous);
		}
	});

	it("keeps the interactive timeout for interactive hosts", () => {
		const previous = setInteractiveHost(true);
		try {
			expect(getDbBusyTimeoutMs()).toBe(5000);
		} finally {
			setInteractiveHost(previous);
		}
	});
});
/**
 * What `isBunTestRuntime()` answers in a child started as production, in a home of its own, with
 * `env` (the runner signals each case sets or removes) on top.
 */
async function runRuntimeProbe(
	env: Record<string, string | undefined>,
	probePath = runtimeProbePath,
): Promise<boolean> {
	const cwd = path.dirname(writeTempEnv(""));
	const proc = Bun.spawn([process.execPath, probePath], {
		cwd,
		env: { ...createProductionChildEnv(), ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as boolean;
}

describe("parseEnvFile", () => {
	it("ignores malformed names and nul-containing values", () => {
		const filePath = writeTempEnv(
			[
				"GOOD=value",
				"_ALSO_GOOD='quoted value'",
				"1BAD=value",
				"BAD-NAME=value",
				"BAD NAME=value",
				"BAD_VALUE=before\0after",
				"# comment",
				"NO_EQUALS",
			].join("\n"),
		);

		expect(parseEnvFile(filePath)).toEqual({
			GOOD: "value",
			_ALSO_GOOD: "quoted value",
		});
	});

	it("mirrors valid OMP_ variables to PI_ variables", () => {
		const filePath = writeTempEnv("OMP_FEATURE=enabled\nOMP_BAD=before\0after\n");

		expect(parseEnvFile(filePath)).toEqual({
			OMP_FEATURE: "enabled",
			PI_FEATURE: "enabled",
		});
	});

	it("matches Bun dotenv syntax for export prefixes and inline comments", () => {
		const filePath = writeTempEnv(
			[
				"export EXPORTED=value",
				"COMMENTED=secret # trailing comment",
				'QUOTED_HASH="keep # this"',
				"NO_SPACE=http://host/path#frag",
			].join("\n"),
		);

		expect(parseEnvFile(filePath)).toEqual({
			EXPORTED: "value",
			COMMENTED: "secret",
			QUOTED_HASH: "keep # this",
			NO_SPACE: "http://host/path",
		});
	});

	it("keeps escaped quotes inside quoted values literal, matching Bun", () => {
		const filePath = writeTempEnv(['JSON="{\\"a\\":1}"', "SINGLE='it\\'s'"].join("\n"));

		expect(parseEnvFile(filePath)).toEqual({
			JSON: '{\\"a\\":1}',
			SINGLE: "it\\'s",
		});
	});

	it("parses quoted multiline and escaped-newline values across the whole file", () => {
		const filePath = writeTempEnv(
			['MULTILINE="first', 'second"', 'ESCAPED_NEWLINE="first\\nsecond"', "BACKTICK=`first", "second`"].join("\n"),
		);

		expect(parseEnvFile(filePath)).toEqual({
			MULTILINE: "first\nsecond",
			ESCAPED_NEWLINE: "first\nsecond",
			BACKTICK: "first\nsecond",
		});
	});
});

describe("filterProcessEnv", () => {
	it("drops entries that cannot be passed to process spawn env", () => {
		expect(
			filterProcessEnv({
				GOOD: "value",
				EMPTY: "",
				"BAD=NAME": "value",
				BAD_VALUE: "before\0after",
				MISSING: undefined,
			}),
		).toEqual({
			GOOD: "value",
			EMPTY: "",
		});
	});

	it("drops macOS malloc stack logging toggles instead of forwarding disabled values", () => {
		expect(
			filterProcessEnv({
				GOOD: "value",
				MallocStackLogging: "0",
				MallocStackLoggingNoCompact: "0",
			}),
		).toEqual({
			GOOD: "value",
		});
	});

	it("preserves Windows-style variable names containing parentheses", () => {
		// `ProgramFiles(x86)` and friends are standard on Windows and must
		// survive the scrub so Git Bash discovery in procmgr.ts can resolve
		// 32-bit Program Files installations.
		expect(
			filterProcessEnv({
				"ProgramFiles(x86)": "C:\\Program Files (x86)",
				"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
			}),
		).toEqual({
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
		});
	});
});

describe("filterChildShellEnv", () => {
	it("removes quoted multiline project values without a launch snapshot", () => {
		const cwd = path.dirname(
			writeTempEnv(['MULTILINE="first', 'second"', 'ESCAPED_NEWLINE="first\\nsecond"'].join("\n")),
		);

		expect(
			filterChildShellEnv(
				{
					MULTILINE: "first\nsecond",
					ESCAPED_NEWLINE: "first\nsecond",
					UNCHANGED: "parent-value",
				},
				cwd,
			),
		).toEqual({ UNCHANGED: "parent-value" });
	});

	it("uses the supplied mode for an isolated environment and cwd", async () => {
		const cwd = path.dirname(writeTempEnv(""));
		fs.writeFileSync(
			path.join(cwd, ".env.development.local"),
			"OMP_DOTENV_REPRO_MARKER=synthetic-mode-local-value\n",
		);
		const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
		const script = [
			`import { filterChildShellEnv } from ${JSON.stringify(envModulePath)};`,
			"const child = filterChildShellEnv(",
			'  { OMP_DOTENV_REPRO_MARKER: "synthetic-mode-local-value", UNCHANGED: "parent-value" },',
			`  ${JSON.stringify(cwd)},`,
			");",
			"process.stdout.write(JSON.stringify(child));",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			env: { ...process.env, NODE_ENV: "test", OMP_DOTENV_REPRO_MARKER: undefined },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({ UNCHANGED: "parent-value" });
	});

	it("drops inherited git repo-location overrides", () => {
		const cwd = path.dirname(writeTempEnv(""));
		// A bash call with `cwd` in a secondary worktree must not mutate the
		// primary one: forwarding the agent's own repo-location variables makes
		// child `git` ignore the command's cwd (issue #11082).
		expect(
			filterChildShellEnv(
				{
					GIT_DIR: "/primary/.git",
					GIT_COMMON_DIR: "/primary/.git",
					GIT_WORK_TREE: "/primary",
					GIT_INDEX_FILE: "/primary/.git/index",
					GIT_OBJECT_DIRECTORY: "/primary/.git/objects",
					GIT_ALTERNATE_OBJECT_DIRECTORIES: "/primary/.git/objects",
					GIT_EDITOR: "true",
					GIT_AUTHOR_NAME: "Agent",
				},
				cwd,
			),
		).toEqual({ GIT_EDITOR: "true", GIT_AUTHOR_NAME: "Agent" });
	});

	it("uses the launch mode when dotenv changes NODE_ENV", async () => {
		const cwd = path.dirname(writeTempEnv("NODE_ENV=production\n"));
		fs.writeFileSync(
			path.join(cwd, ".env.development.local"),
			"OMP_DOTENV_REPRO_MARKER=synthetic-mode-local-value\n",
		);
		const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
		const script = [
			`import { filterChildShellEnv } from ${JSON.stringify(envModulePath)};`,
			"const child = filterChildShellEnv(process.env, process.cwd());",
			"process.stdout.write(JSON.stringify({",
			"  processValue: process.env.OMP_DOTENV_REPRO_MARKER ?? null,",
			"  childValue: child.OMP_DOTENV_REPRO_MARKER ?? null,",
			"  nodeEnv: process.env.NODE_ENV ?? null,",
			"}));",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			cwd,
			env: { ...process.env, NODE_ENV: undefined, OMP_DOTENV_REPRO_MARKER: undefined },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			processValue: "synthetic-mode-local-value",
			childValue: null,
			nodeEnv: "production",
		});
	});

	it.skipIf(process.platform === "win32")(
		"keeps filtering after the process working directory is deleted",
		async () => {
			const cwd = path.dirname(writeTempEnv(""));
			const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
			const dirsModulePath = path.join(import.meta.dir, "..", "src", "dirs.ts");
			const script = [
				'import * as fs from "node:fs";',
				`import { filterChildShellEnv } from ${JSON.stringify(envModulePath)};`,
				`import { getProjectDir } from ${JSON.stringify(dirsModulePath)};`,
				"getProjectDir();",
				"fs.rmSync(process.cwd(), { recursive: true });",
				'const child = filterChildShellEnv({ UNCHANGED: "parent-value" });',
				"process.stdout.write(JSON.stringify(child));",
			].join("\n");
			const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
				cwd,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({ UNCHANGED: "parent-value" });
		},
	);
});

describe("stripGitRepoLocationEnv", () => {
	it("matches case-insensitively on win32 and exactly on POSIX", () => {
		// Windows env lookups are case-insensitive, so a `git_dir` block binds
		// there; POSIX names are case-sensitive and must not be over-stripped.
		const win32Env: Record<string, string> = { GIT_DIR: "a", git_dir: "b", GIT_WORK_TREE: "c", KEEP: "d" };
		stripGitRepoLocationEnv(win32Env, "win32");
		expect(win32Env).toEqual({ KEEP: "d" });

		const posixEnv: Record<string, string> = { GIT_DIR: "a", git_dir: "b", KEEP: "d" };
		stripGitRepoLocationEnv(posixEnv, "linux");
		expect(posixEnv).toEqual({ git_dir: "b", KEEP: "d" });
	});
});

describe("isBunTestRuntime", () => {
	it("does not treat shared application env names as a test runner signal", async () => {
		expect(await runRuntimeProbe({ NODE_ENV: "test", BUN_ENV: undefined, PI_TEST_RUNTIME: undefined })).toBe(false);
		expect(await runRuntimeProbe({ NODE_ENV: undefined, BUN_ENV: "test", PI_TEST_RUNTIME: undefined })).toBe(false);
	});

	it("honors the private test runner signal", async () => {
		expect(await runRuntimeProbe({ NODE_ENV: undefined, BUN_ENV: undefined, PI_TEST_RUNTIME: "1" })).toBe(true);
	});

	it("recognizes Bun's underscore test entrypoints", async () => {
		const dir = path.dirname(writeTempEnv(""));
		const underscoreProbePath = path.join(dir, "runtime_test.ts");
		const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
		fs.writeFileSync(
			underscoreProbePath,
			`import { isBunTestRuntime } from ${JSON.stringify(envModulePath)};\nprocess.stdout.write(JSON.stringify(isBunTestRuntime()));\n`,
		);
		expect(
			await runRuntimeProbe(
				{ NODE_ENV: "test", BUN_ENV: undefined, PI_TEST_RUNTIME: undefined },
				underscoreProbePath,
			),
		).toBe(true);
	});
});

// A process marked as a test's (`PI_TEST_RUNTIME`) reads the agent directory's `.env` only where an
// environment name chose that directory: the test environment names its own (`OMP_CONFIG_ROOT`),
// and the default under the home is the developer's (a Worker given only the marker names none).
describe("the agent directory's .env in a test process", () => {
	// `late` is set in the probe after the directory resolver started, before env.ts loads.
	async function readAgentValue(
		env: Record<string, string | undefined>,
		late: Record<string, string> = {},
	): Promise<string | null> {
		const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-agent-env-"));
		tempDirs.push(home);
		for (const [dir, value] of [
			[path.join(home, ".omp", "agent"), "default-agent"],
			[path.join(home, "named-agent"), "named-agent"],
			[path.join(home, "config-root", "agent"), "config-root-agent"],
			[path.join(home, "config-root", "profiles", "work", "agent"), "config-root-profile-agent"],
			[path.join(home, ".omp", "profiles", "work", "agent"), "profile-agent"],
		] as const) {
			await Bun.write(path.join(dir, ".env"), `AGENT_DOTENV_PROBE=${value}\n`);
		}
		fs.mkdirSync(path.join(home, "project"));
		const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
		const dirsModulePath = path.join(import.meta.dir, "..", "src", "dirs.ts");
		const lateValues = Object.fromEntries(
			Object.entries(late).map(([name, value]) => [name, value.replace("<home>", home)]),
		);
		const script = [
			`await import(${JSON.stringify(dirsModulePath)});`,
			`Object.assign(process.env, ${JSON.stringify(lateValues)});`,
			`await import(${JSON.stringify(envModulePath)});`,
			"process.stdout.write(JSON.stringify(Bun.env.AGENT_DOTENV_PROBE ?? null));",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--eval", script], {
			cwd: path.join(home, "project"),
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				...DIR_RESOLUTION_ENV_RESET,
				PI_CODING_AGENT_DIR: undefined,
				PI_TEST_RUNTIME: undefined,
				AGENT_DOTENV_PROBE: undefined,
				...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value?.replace("<home>", home)])),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	}

	it.skipIf(process.platform === "win32")(
		"reads a named agent directory's, and not the developer's under the home",
		async () => {
			expect({
				// The control: a process that is no test's reads the default under the home.
				production: await readAgentValue({}),
				markerOnly: await readAgentValue({ PI_TEST_RUNTIME: "1" }),
				namedAgentDir: await readAgentValue({ PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: "<home>/named-agent" }),
				namedConfigRoot: await readAgentValue({ PI_TEST_RUNTIME: "1", OMP_CONFIG_ROOT: "<home>/config-root" }),
				// A profile under the named config root resolves there, not under the home.
				namedConfigRootProfile: await readAgentValue({
					PI_TEST_RUNTIME: "1",
					OMP_CONFIG_ROOT: "<home>/config-root",
					OMP_PROFILE: "work",
				}),
				// Set after the resolver started, the root names a directory it does not use: the
				// directory in effect is still the home's.
				lateConfigRoot: await readAgentValue({ PI_TEST_RUNTIME: "1" }, { OMP_CONFIG_ROOT: "<home>/config-root" }),
				// Set after the resolver started to the very root, or directory, it resolved: the value
				// equals the directory in effect, but no name chose it; it is still the developer's default.
				lateDefaultConfigRoot: await readAgentValue({ PI_TEST_RUNTIME: "1" }, { OMP_CONFIG_ROOT: "<home>/.omp" }),
				lateDefaultAgentDir: await readAgentValue(
					{ PI_TEST_RUNTIME: "1" },
					{ PI_CODING_AGENT_DIR: "<home>/.omp/agent" },
				),
				// The control: a named profile's agent directory is this one under the home.
				profile: await readAgentValue({ OMP_PROFILE: "work" }),
				// A named profile ignores PI_CODING_AGENT_DIR: the directory in effect is the home's.
				namedAgentDirUnderProfile: await readAgentValue({
					PI_TEST_RUNTIME: "1",
					PI_CODING_AGENT_DIR: "<home>/named-agent",
					OMP_PROFILE: "work",
				}),
				// The profile's own directory, as a parent's setProfile passes it on, is still the home's.
				profileDirPassedOn: await readAgentValue({
					PI_TEST_RUNTIME: "1",
					PI_CODING_AGENT_DIR: "<home>/.omp/profiles/work/agent",
					OMP_PROFILE: "work",
				}),
				// The default profile chosen over PI_PROFILE ignores that profile's directory: the home's default is in effect.
				profileDirBypassed: await readAgentValue({
					PI_TEST_RUNTIME: "1",
					PI_CODING_AGENT_DIR: "<home>/.omp/profiles/work/agent",
					OMP_PROFILE: "default",
					PI_PROFILE: "work",
				}),
			}).toEqual({
				production: "default-agent",
				markerOnly: null,
				namedAgentDir: "named-agent",
				namedConfigRoot: "config-root-agent",
				namedConfigRootProfile: "config-root-profile-agent",
				lateConfigRoot: null,
				lateDefaultConfigRoot: null,
				lateDefaultAgentDir: null,
				profile: "profile-agent",
				namedAgentDirUnderProfile: null,
				profileDirPassedOn: null,
				profileDirBypassed: null,
			});
		},
		30_000,
	);
});

// A child that takes the test's directory starts in the repository's root or a package, whose
// `.env` is the developer's. A marked process reads no project `.env` inside the checkout it runs
// from, reached through a symbolic link or not; one in a project of its own, and an unmarked one
// anywhere, read theirs.
describe("a project's .env in a test's child", () => {
	const checkout = fs.realpathSync(path.join(import.meta.dir, "..", "..", ".."));

	/** A new directory outside the checkout: in the temporary directory, or beside the checkout where that one is inside it. */
	function dirOutsideCheckout(prefix: string): string {
		for (const base of [os.tmpdir(), path.dirname(checkout)]) {
			const relative = path.relative(checkout, fs.realpathSync(base));
			if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
				const dir = fs.mkdtempSync(path.join(base, prefix));
				tempDirs.push(dir);
				return dir;
			}
		}
		throw new Error(`no temporary directory outside ${checkout}`);
	}

	// `projectDir` is given to the directory resolver (`setProjectDir`) before env.ts loads, as omp's
	// `--cwd` does, in the spelling it has. `home` is the probe's home: a new one by default.
	async function readProjectValue(
		cwd: string,
		env: Record<string, string | undefined>,
		projectDir?: string,
		home: string = dirOutsideCheckout("pi-utils-project-env-home-"),
	): Promise<string | null> {
		const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
		const dirsModulePath = path.join(import.meta.dir, "..", "src", "dirs.ts");
		const script = [
			projectDir === undefined
				? ""
				: `(await import(${JSON.stringify(dirsModulePath)})).setProjectDir(${JSON.stringify(projectDir)});`,
			`await import(${JSON.stringify(envModulePath)});`,
			"process.stdout.write(JSON.stringify(Bun.env.PROJECT_DOTENV_PROBE ?? null));",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--eval", script], {
			cwd,
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				...DIR_RESOLUTION_ENV_RESET,
				PI_CODING_AGENT_DIR: undefined,
				PI_TEST_RUNTIME: undefined,
				PROJECT_DOTENV_PROBE: undefined,
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	}

	it("is not read inside the checkout by a marked process", async () => {
		// Inside the checkout, in a directory git ignores (`*.tmp`).
		const insideCheckout = path.join(import.meta.dir, `project-env-${crypto.randomUUID()}.tmp`);
		fs.mkdirSync(insideCheckout);
		tempDirs.push(insideCheckout);
		fs.writeFileSync(path.join(insideCheckout, ".env"), "PROJECT_DOTENV_PROBE=inside-checkout\n");
		const outside = dirOutsideCheckout("pi-utils-own-project-");
		const ownProject = path.join(outside, "project");
		fs.mkdirSync(ownProject);
		fs.writeFileSync(path.join(ownProject, ".env"), "PROJECT_DOTENV_PROBE=own-project\n");
		// Outside the checkout, a link to the directory inside it.
		const link = path.join(outside, "link-into-checkout");
		fs.symlinkSync(insideCheckout, link, process.platform === "win32" ? "junction" : "dir");

		expect({
			markedInsideCheckout: await readProjectValue(insideCheckout, { PI_TEST_RUNTIME: "1" }),
			markedThroughLink: await readProjectValue(ownProject, { PI_TEST_RUNTIME: "1" }, link),
			// The controls: an unmarked process reads it, through the link too, and a marked one
			// reads a project of its own.
			productionInsideCheckout: await readProjectValue(insideCheckout, {}),
			productionThroughLink: await readProjectValue(ownProject, {}, link),
			markedOwnProject: await readProjectValue(ownProject, { PI_TEST_RUNTIME: "1" }),
		}).toEqual({
			markedInsideCheckout: null,
			markedThroughLink: null,
			productionInsideCheckout: "inside-checkout",
			productionThroughLink: "inside-checkout",
			markedOwnProject: "own-project",
		});
	}, 30_000);

	// The developer's own files are no project's: a marked child whose directory is the home, a
	// config root (the home's, or one `OMP_CONFIG_ROOT` names) or a directory below it would read the
	// home's, the config root's, the agent directory's or a profile's `.env` as its project's.
	it.skipIf(process.platform === "win32")(
		"is not read in the developer's home or config directory by a marked process",
		async () => {
			const home = dirOutsideCheckout("pi-utils-developer-home-");
			const dirs = {
				home,
				configRoot: path.join(home, ".omp"),
				agentDir: path.join(home, ".omp", "agent"),
				profileDir: path.join(home, ".omp", "profiles", "work"),
				namedRoot: path.join(home, "named-root"),
				namedRootProfileDir: path.join(home, "named-root", "profiles", "work"),
				projectInHome: path.join(home, "project"),
			};
			for (const [name, dir] of Object.entries(dirs)) {
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, ".env"), `PROJECT_DOTENV_PROBE=${name}\n`);
			}
			const marked = { PI_TEST_RUNTIME: "1" };
			const markedNamedRoot = { PI_TEST_RUNTIME: "1", OMP_CONFIG_ROOT: dirs.namedRoot };
			expect({
				markedHome: await readProjectValue(dirs.home, marked, undefined, home),
				markedConfigRoot: await readProjectValue(dirs.configRoot, marked, undefined, home),
				markedAgentDir: await readProjectValue(dirs.agentDir, marked, undefined, home),
				markedProfileDir: await readProjectValue(dirs.profileDir, marked, undefined, home),
				markedNamedRoot: await readProjectValue(dirs.namedRoot, markedNamedRoot, undefined, home),
				markedNamedRootProfileDir: await readProjectValue(dirs.namedRootProfileDir, markedNamedRoot, undefined, home),
				// The controls: a project of its own in the home is read, and an unmarked process reads
				// the home's `.env` in the home and a directory below the named root as its project's.
				markedProjectInHome: await readProjectValue(dirs.projectInHome, marked, undefined, home),
				productionHome: await readProjectValue(dirs.home, {}, undefined, home),
				productionNamedRootProfileDir: await readProjectValue(
					dirs.namedRootProfileDir,
					{ OMP_CONFIG_ROOT: dirs.namedRoot },
					undefined,
					home,
				),
			}).toEqual({
				markedHome: null,
				markedConfigRoot: null,
				markedAgentDir: null,
				markedProfileDir: null,
				markedNamedRoot: null,
				markedNamedRootProfileDir: null,
				markedProjectInHome: "projectInHome",
				productionHome: "home",
				productionNamedRootProfileDir: "namedRootProfileDir",
			});
		},
		30_000,
	);
});

// A Worker made with an `env` of its own has no test marker: in a process marked as a test's it is
// still a thread of that test, and reads none of the developer's `.env` files, as the process does.
describe("a Worker of a process marked as a test's", () => {
	it.skipIf(process.platform === "win32")(
		"reads no developer `.env` when its env drops the marker",
		async () => {
			const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-worker-home-"));
			tempDirs.push(home);
			for (const [dir, name] of [
				[home, "HOME"],
				[path.join(home, ".omp"), "CONFIG"],
				[path.join(home, ".omp", "agent"), "AGENT"],
			] as const) {
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, ".env"), `WORKER_DOTENV_${name}=${name.toLowerCase()}\n`);
			}
			// The test's directory: inside the checkout, in a directory git ignores (`*.tmp`).
			const insideCheckout = path.join(import.meta.dir, `worker-env-${crypto.randomUUID()}.tmp`);
			fs.mkdirSync(insideCheckout);
			tempDirs.push(insideCheckout);
			fs.writeFileSync(path.join(insideCheckout, ".env"), "WORKER_DOTENV_PROJECT=project\n");
			const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
			const workerFile = path.join(home, "worker.ts");
			fs.writeFileSync(
				workerFile,
				[
					`await import(${JSON.stringify(envModulePath)});`,
					"const { WORKER_DOTENV_HOME: home, WORKER_DOTENV_CONFIG: config, WORKER_DOTENV_AGENT: agent, WORKER_DOTENV_PROJECT: project } = Bun.env;",
					"postMessage({ home: home ?? null, config: config ?? null, agent: agent ?? null, project: project ?? null });",
				].join("\n"),
			);
			// The process loads env.ts, then makes a Worker whose env holds the home and no marker.
			const script = [
				`await import(${JSON.stringify(envModulePath)});`,
				`const worker = new Worker(${JSON.stringify(workerFile)}, { env: { HOME: ${JSON.stringify(home)}, USERPROFILE: ${JSON.stringify(home)} } });`,
				"const values = await new Promise(resolve => { worker.onmessage = event => resolve(event.data); });",
				"worker.terminate();",
				"process.stdout.write(JSON.stringify(values));",
			].join("\n");
			const readWorkerValues = async (env: Record<string, string | undefined>): Promise<unknown> => {
				const proc = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--eval", script], {
					cwd: insideCheckout,
					env: {
						...process.env,
						HOME: home,
						USERPROFILE: home,
						...DIR_RESOLUTION_ENV_RESET,
						PI_CODING_AGENT_DIR: undefined,
						PI_TEST_RUNTIME: undefined,
						...env,
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(exitCode, stderr).toBe(0);
				return JSON.parse(stdout);
			};
			expect({
				marked: await readWorkerValues({ PI_TEST_RUNTIME: "1" }),
				// The control: the Worker of a process that is no test's reads all four.
				production: await readWorkerValues({}),
			}).toEqual({
				marked: { home: null, config: null, agent: null, project: null },
				production: { home: "home", config: "config", agent: "agent", project: "project" },
			});
		},
		30_000,
	);
});

/**
 * Faithful model of Windows `process.env`: case-insensitive reads, but
 * enumeration (`ownKeys`) preserves the real key casing — exactly Node
 * (`uv_os_getenv` + `uv_os_environ`) and Bun (`CaseInsensitiveASCIIStringArrayHashMap`).
 */
function windowsLikeEnv(backing: Record<string, string>): Record<string, string | undefined> {
	return new Proxy(backing, {
		get(target, prop) {
			if (typeof prop !== "string") return Reflect.get(target, prop);
			for (const key in target) {
				if (key.toLowerCase() === prop.toLowerCase()) return target[key];
			}
			return undefined;
		},
		has(target, prop) {
			if (typeof prop !== "string") return Reflect.has(target, prop);
			for (const key in target) {
				if (key.toLowerCase() === prop.toLowerCase()) return true;
			}
			return false;
		},
	}) as Record<string, string | undefined>;
}

describe("$envExact", () => {
	it("does not hijack a literal via a case-differing Windows system var", () => {
		// Windows ships PUBLIC=C:\Users\Public and reads are case-insensitive, so
		// a bare `env["public"]` returns it — the /login #7361 401 root cause.
		const env = windowsLikeEnv({ PUBLIC: "C:\\Users\\Public" });
		expect(env.public).toBe("C:\\Users\\Public");
		expect($envExact("public", env)).toBeUndefined();
	});

	it("still resolves a genuine exact-case reference on a case-insensitive env", () => {
		const env = windowsLikeEnv({ MY_KEY: "secret" });
		expect($envExact("MY_KEY", env)).toBe("secret");
		expect($envExact("my_key", env)).toBeUndefined();
	});

	it("reads process.env by default", () => {
		const name = `PI_ENVEXACT_TEST_${Date.now()}`;
		process.env[name] = "value";
		try {
			expect($envExact(name)).toBe("value");
		} finally {
			delete process.env[name];
		}
		expect($envExact(name)).toBeUndefined();
	});
});

describe("OTEL_* from omp's own .env files", () => {
	interface ProbeResult {
		bunEnv: Record<string, string | null>;
		otelEnv: Record<string, string | null>;
		insideWindow: Record<string, string | null>;
		afterWindow: Record<string, string | null>;
		bashChildEnv: Record<string, string>;
	}

	// The dotenv loader runs at module load, so each case needs a fresh process
	// whose agent dir and HOME are temp dirs. It runs as production (no
	// PI_TEST_RUNTIME): a test process never reads the home or config-root .env.
	async function runProbe(shellEnv: Record<string, string>): Promise<ProbeResult> {
		const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-otel-home-"));
		const agentDir = path.join(home, "agent");
		const cwd = path.join(home, "project");
		tempDirs.push(home);
		await Bun.write(
			path.join(agentDir, ".env"),
			[
				"OTEL_PROBE_AGENT=agent",
				"OTEL_PROBE_SHELL=agent-file",
				"OTEL_PROBE_BOTH=agent",
				"PLAIN_PROBE_AGENT=plain",
			].join("\n"),
		);
		await Bun.write(
			path.join(home, ".env"),
			["OTEL_PROBE_HOME=home", "OTEL_PROBE_AGENT=home-loses", "OTEL_PROBE_CONFIG=home-loses"].join("\n"),
		);
		await Bun.write(path.join(home, ".omp", ".env"), ["OTEL_PROBE_CONFIG=config-root"].join("\n"));
		await Bun.write(path.join(cwd, ".env"), ["OTEL_PROBE_PROJECT=project", "OTEL_PROBE_BOTH=project"].join("\n"));
		const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
		const names = [
			"OTEL_PROBE_AGENT",
			"OTEL_PROBE_HOME",
			"OTEL_PROBE_SHELL",
			"OTEL_PROBE_BOTH",
			"OTEL_PROBE_PROJECT",
			"OTEL_PROBE_CONFIG",
			"PLAIN_PROBE_AGENT",
		];
		const script = [
			`import { $otelEnv, withOmpOtelEnv } from ${JSON.stringify(envModulePath)};`,
			`const names = ${JSON.stringify(names)};`,
			"const pick = read => Object.fromEntries(names.map(name => [name, read(name) ?? null]));",
			"const insideWindow = withOmpOtelEnv(() => pick(name => process.env[name]));",
			"const bash = Bun.spawn(['bash', '-c', 'env'], { env: process.env, stdout: 'pipe' });",
			"const bashText = await new Response(bash.stdout).text();",
			"const bashChildEnv = Object.fromEntries(bashText.split('\\n').filter(line => line.startsWith('OTEL_PROBE_') || line.startsWith('PLAIN_PROBE_')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));",
			"process.stdout.write(JSON.stringify({",
			"  bunEnv: pick(name => Bun.env[name]),",
			"  otelEnv: pick(name => $otelEnv(name)),",
			"  insideWindow,",
			"  afterWindow: pick(name => process.env[name]),",
			"  bashChildEnv,",
			"}));",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--eval", script], {
			cwd,
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				...DIR_RESOLUTION_ENV_RESET,
				PI_TEST_RUNTIME: undefined,
				OTEL_PROBE_CONFIG: undefined,
				OTEL_PROBE_AGENT: undefined,
				OTEL_PROBE_HOME: undefined,
				OTEL_PROBE_SHELL: undefined,
				OTEL_PROBE_BOTH: undefined,
				OTEL_PROBE_PROJECT: undefined,
				PLAIN_PROBE_AGENT: undefined,
				...shellEnv,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	}

	it.skipIf(process.platform === "win32")(
		"keeps agent/home .env OTEL_* out of Bun.env and any child, but readable through $otelEnv",
		async () => {
			const result = await runProbe({});
			// Neither the agent nor the home file reaches the process environment;
			// the project .env keeps its existing behavior (loaded into Bun.env), and
			// non-OTEL names from the agent file are untouched.
			expect(result.bunEnv).toEqual({
				OTEL_PROBE_AGENT: null,
				OTEL_PROBE_HOME: null,
				OTEL_PROBE_SHELL: null,
				OTEL_PROBE_BOTH: "project",
				OTEL_PROBE_PROJECT: "project",
				OTEL_PROBE_CONFIG: null,
				PLAIN_PROBE_AGENT: "plain",
			});
			// agent beats home; config root beats home; project beats agent.
			expect(result.otelEnv).toEqual({
				OTEL_PROBE_AGENT: "agent",
				OTEL_PROBE_HOME: "home",
				OTEL_PROBE_SHELL: "agent-file",
				OTEL_PROBE_BOTH: "project",
				OTEL_PROBE_PROJECT: "project",
				OTEL_PROBE_CONFIG: "config-root",
				PLAIN_PROBE_AGENT: "plain",
			});
			// The SDK-facing window exposes the file values, then removes them.
			expect(result.insideWindow).toMatchObject({
				OTEL_PROBE_AGENT: "agent",
				OTEL_PROBE_HOME: "home",
				OTEL_PROBE_SHELL: "agent-file",
				OTEL_PROBE_BOTH: "project",
			});
			expect(result.afterWindow).toEqual(result.bunEnv);
			// A bash child handed the live environment sees none of the file-owned values.
			expect(result.bashChildEnv).toEqual({
				OTEL_PROBE_BOTH: "project",
				OTEL_PROBE_PROJECT: "project",
				PLAIN_PROBE_AGENT: "plain",
			});
		},
		20_000,
	);

	it.skipIf(process.platform === "win32")(
		"lets a shell-exported OTEL_* win in Bun.env and $otelEnv",
		async () => {
			const result = await runProbe({ OTEL_PROBE_SHELL: "from-shell" });
			expect(result.bunEnv.OTEL_PROBE_SHELL).toBe("from-shell");
			expect(result.otelEnv.OTEL_PROBE_SHELL).toBe("from-shell");
			expect(result.insideWindow.OTEL_PROBE_SHELL).toBe("from-shell");
			expect(result.afterWindow.OTEL_PROBE_SHELL).toBe("from-shell");
			// Still visible to children, as any exported variable is.
			expect(result.bashChildEnv.OTEL_PROBE_SHELL).toBe("from-shell");
			// The agent-file-only names stay private.
			expect(result.bashChildEnv.OTEL_PROBE_AGENT).toBeUndefined();
		},
		20_000,
	);

	describe("claimOmpOtelEnvFileEntry", () => {
		it("claims only OTEL_* names and applies the live value first", () => {
			expect(claimOmpOtelEnvFileEntry("PLAIN_CLAIM_PROBE", "x", "linux")).toBe(false);
			expect(claimOmpOtelEnvFileEntry("otel_lower_claim_probe", "x", "linux")).toBe(false);
			expect($otelEnv("PLAIN_CLAIM_PROBE")).toBeUndefined();

			process.env.OTEL_CLAIM_LIVE_PROBE = "live";
			try {
				expect(claimOmpOtelEnvFileEntry("OTEL_CLAIM_LIVE_PROBE", "file", "linux")).toBe(true);
				expect($otelEnv("OTEL_CLAIM_LIVE_PROBE")).toBe("live");
			} finally {
				delete process.env.OTEL_CLAIM_LIVE_PROBE;
			}
			// The file value was dropped, not deferred.
			expect($otelEnv("OTEL_CLAIM_LIVE_PROBE")).toBeUndefined();
		});

		it("keeps the first non-empty value across files", () => {
			claimOmpOtelEnvFileEntry("OTEL_CLAIM_ORDER_PROBE", "first", "linux");
			claimOmpOtelEnvFileEntry("OTEL_CLAIM_ORDER_PROBE", "second", "linux");
			expect($otelEnv("OTEL_CLAIM_ORDER_PROBE")).toBe("first");
		});

		it("folds a lowercase name to its upper-case form on win32 only", () => {
			expect(claimOmpOtelEnvFileEntry("otel_claim_win_probe", "win", "win32")).toBe(true);
			expect(Bun.env.otel_claim_win_probe).toBeUndefined();
			expect(Bun.env.OTEL_CLAIM_WIN_PROBE).toBeUndefined();
			withOmpOtelEnv(() => {
				expect(process.env.OTEL_CLAIM_WIN_PROBE).toBe("win");
			});
			expect(process.env.OTEL_CLAIM_WIN_PROBE).toBeUndefined();
		});
	});

	describe("withOmpOtelEnv", () => {
		it("exposes file values only inside the callback and returns its result", () => {
			claimOmpOtelEnvFileEntry("OTEL_WINDOW_PROBE_A", "a", "linux");
			expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
			const result = withOmpOtelEnv(() => {
				expect(process.env.OTEL_WINDOW_PROBE_A).toBe("a");
				return 42;
			});
			expect(result).toBe(42);
			expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
		});

		it("removes the values when the callback throws", () => {
			claimOmpOtelEnvFileEntry("OTEL_WINDOW_PROBE_THROW", "t", "linux");
			expect(() =>
				withOmpOtelEnv(() => {
					expect(process.env.OTEL_WINDOW_PROBE_THROW).toBe("t");
					throw new Error("boom");
				}),
			).toThrow("boom");
			expect(process.env.OTEL_WINDOW_PROBE_THROW).toBeUndefined();
		});

		it("restores a name that was set to the empty string instead of deleting it", () => {
			claimOmpOtelEnvFileEntry("OTEL_WINDOW_PROBE_EMPTY", "file", "linux");
			process.env.OTEL_WINDOW_PROBE_EMPTY = "";
			try {
				withOmpOtelEnv(() => {
					expect(process.env.OTEL_WINDOW_PROBE_EMPTY).toBe("file");
				});
				expect(process.env.OTEL_WINDOW_PROBE_EMPTY).toBe("");
			} finally {
				delete process.env.OTEL_WINDOW_PROBE_EMPTY;
			}
		});

		it("never overwrites or deletes a name that is already set", () => {
			claimOmpOtelEnvFileEntry("OTEL_WINDOW_PROBE_SET", "file", "linux");
			process.env.OTEL_WINDOW_PROBE_SET = "live";
			try {
				withOmpOtelEnv(() => {
					expect(process.env.OTEL_WINDOW_PROBE_SET).toBe("live");
				});
				expect(process.env.OTEL_WINDOW_PROBE_SET).toBe("live");
			} finally {
				delete process.env.OTEL_WINDOW_PROBE_SET;
			}
		});
	});
});
