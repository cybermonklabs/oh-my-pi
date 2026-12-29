import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Synthetic values only.
const BEARER = "7c1e9a3f5b2d4e6a8c0b1d3f5e7a9c2b4d6f8e1a3c5b7d9f2e4a6c8b1d3f5e7a";
const NAMES = ["OMP_AUTH_BROKER_TOKEN", "PI_AUTH_BROKER_TOKEN", "SAMI_OMP_AUTH_BROKER_TOKEN"];
const SRC = path.join(import.meta.dir, "../src");
const UTILS_ENV = path.join(import.meta.dir, "../../utils/src/env.ts");

/** Where the probe reads which variables are set: omp itself, two real children, and four environment builders. */
const PLACES = ["self", "embedded", "pty", "childMap", "broker", "daemon", "worker"] as const;
/** What children of `Bun.spawn` and `Bun.spawnSync` saw, each a sorted list of names. */
interface SpawnReport {
	/** Bun's own function, taken before omp loaded, with no env: Bun's copy of the launch environment. */
	original: string[];
	array: string[];
	object: string[];
	syncArray: string[];
	syncObject: string[];
	/** A call with its own env. */
	own: string[];
	/** A Worker started after the removal, which loads omp's environment module. */
	thread: string[];
	wrapped: { spawn: boolean; spawnSync: boolean };
}
type Report = Record<(typeof PLACES)[number], string[]> & {
	exits: { embedded: unknown; pty: unknown };
	spawn: SpawnReport;
};

let root: string;
let home: string;
let project: string;
let agentDir: string;
let credentialFile: string;
let probe: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "auth-broker-bearer-child-"));
	home = path.join(root, "home");
	project = path.join(root, "project");
	agentDir = path.join(root, "agent");
	for (const dir of [home, project, agentDir, path.join(root, "bin")]) fs.mkdirSync(dir, { recursive: true });
	credentialFile = path.join(root, "broker-credential");
	fs.writeFileSync(credentialFile, JSON.stringify({ url: "http://127.0.0.1:9", token: "synthetic" }), { mode: 0o600 });
	// The user shell of a `!` command, named zsh so it runs on a PTY; it runs its last argument.
	fs.writeFileSync(path.join(root, "bin", "zsh"), '#!/bin/sh\nfor last; do :; done\nexec /bin/sh -c "$last"\n', {
		mode: 0o700,
	});
	// A real child of Bun.spawn: it prints the environment the kernel gave it.
	const environ = path.join(root, "environ.sh");
	fs.writeFileSync(environ, "tr '\\000' '\\n' < /proc/$$/environ\n");
	const childCmd = JSON.stringify(["/bin/sh", environ]);
	// A thread started after the removal, which loads omp's environment module as omp's threads do.
	fs.writeFileSync(
		path.join(root, "thread.ts"),
		[
			`await import(${JSON.stringify(UTILS_ENV)});`,
			`postMessage(Bun.spawnSync(${childCmd}).stdout.toString());`,
		].join("\n"),
	);
	probe = path.join(root, "probe.ts");
	fs.writeFileSync(
		probe,
		[
			// Bun's own spawn functions, taken before any omp module loads.
			"const originalSpawn = Bun.spawn;",
			"const originalSpawnSync = Bun.spawnSync;",
			// A name that something deleted from process.env before omp loaded: the C environment keeps it.
			"if (process.env.PROBE_DELETE_FIRST) delete process.env[process.env.PROBE_DELETE_FIRST];",
			`const { Settings } = await import(${JSON.stringify(path.join(SRC, "config/settings.ts"))});`,
			`const { executeBash } = await import(${JSON.stringify(path.join(SRC, "exec/bash-executor.ts"))});`,
			"const { brokerEnvFromParent, managedDaemonEnv, workerEnvFromParent } = await import(" +
				`${JSON.stringify(path.join(SRC, "subprocess/worker-client.ts"))});`,
			`const { filterChildShellEnv } = await import(${JSON.stringify(UTILS_ENV)});`,
			"await Settings.init({ inMemory: true, cwd: process.cwd() });",
			// A real child: /bin/sh prints the environment the kernel gave it, and whether it has a terminal.
			`const read = "/bin/sh -c '[ -t 1 ] && echo PROBE_TTY=1; tr \\"\\\\000\\" \\"\\\\n\\" < /proc/$$/environ'";`,
			"const names = (text: string) => text.split(/\\r?\\n/).flatMap(line => (line.includes('=') ? [line.slice(0, line.indexOf('='))] : [])).sort();",
			"const keys = (env: Record<string, string | undefined>) => Object.keys(env).filter(key => env[key] !== undefined);",
			"const embedded = await executeBash(read, { cwd: process.cwd(), timeout: 30_000 });",
			"const pty = await executeBash(read, { cwd: process.cwd(), timeout: 30_000, useUserShell: true, pty: { cols: 400, rows: 100, onChunk: () => {} } });",
			// Each form of a spawn call that gives no env: with options, without, with `env: undefined`.
			`const spawned = originalSpawn(${childCmd}, { stdout: "pipe" });`,
			`const spawnArray = Bun.spawn(${childCmd}, { stdout: "pipe" });`,
			`const spawnObject = Bun.spawn({ cmd: ${childCmd}, stdout: "pipe" });`,
			"const thread = new Worker(" + JSON.stringify(path.join(root, "thread.ts")) + ");",
			"const threadOutput = Promise.withResolvers<string>();",
			"thread.onmessage = event => threadOutput.resolve(event.data);",
			"thread.onerror = event => threadOutput.reject(new Error(event.message));",
			"console.log(JSON.stringify({",
			"	exits: { embedded: embedded.exitCode ?? null, pty: pty.exitCode ?? null },",
			"	self: keys(process.env),",
			"	embedded: names(embedded.output),",
			"	pty: names(pty.output),",
			"	childMap: keys(filterChildShellEnv(process.env)),",
			"	broker: keys(brokerEnvFromParent({})),",
			"	daemon: keys(managedDaemonEnv({})),",
			"	worker: keys(workerEnvFromParent()),",
			"	spawn: {",
			"		original: names(await new Response(spawned.stdout).text()),",
			"		array: names(await new Response(spawnArray.stdout).text()),",
			"		object: names(await new Response(spawnObject.stdout).text()),",
			`		syncArray: names(Bun.spawnSync(${childCmd}).stdout.toString()),`,
			`		syncObject: names(Bun.spawnSync({ cmd: ${childCmd}, env: undefined }).stdout.toString()),`,
			`		own: names(Bun.spawnSync(${childCmd}, { env: { PROBE_OWN: "1", OMP_AUTH_BROKER_TOKEN: "own-synthetic" } }).stdout.toString()),`,
			"		thread: names(await threadOutput.promise),",
			"		wrapped: { spawn: Bun.spawn !== originalSpawn, spawnSync: Bun.spawnSync !== originalSpawnSync },",
			"	},",
			"}));",
			"thread.terminate();",
		].join("\n"),
	);
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/** What a fresh omp process started in `project` with `env`, after loading the dotenv files, and its children see. */
function run(env: Record<string, string>): Report {
	const result = Bun.spawnSync([process.execPath, probe], {
		cwd: project,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			PI_CODING_AGENT_DIR: agentDir,
			SHELL: path.join(root, "bin", "zsh"),
			PROBE_MARKER: "1",
			...env,
		},
		timeout: 90_000,
	});
	if (result.exitCode !== 0) throw new Error(`probe failed (${result.exitCode}): ${result.stderr.toString()}`);
	const lines = result.stdout.toString().trim().split("\n");
	return JSON.parse(lines[lines.length - 1]);
}

const bearers = Object.fromEntries(NAMES.map(name => [name, BEARER]));
const bearerLines = `OMP_AUTH_BROKER_TOKEN=${BEARER}\nSAMI_OMP_AUTH_BROKER_TOKEN=${BEARER}\n`;

interface Case {
	name: string;
	launcher: () => Record<string, string>;
	/** The dotenv file to write, and its text. */
	dotenv?: () => [file: string, text: string];
	/** The bearer names every place keeps; none where omp reads its credential from the file. */
	kept: string[];
	/** The bearer names in Bun's copy of the launch environment: the launcher's, and the project .env's, which Bun loads. */
	inDefault: string[];
}

const CASES: Case[] = [
	{
		name: "the launcher names the file and sets the bearers",
		launcher: () => ({ OMP_AUTH_BROKER_TOKEN_FILE: credentialFile, ...bearers }),
		kept: [],
		inDefault: NAMES,
	},
	{
		name: "the launcher names the file and sets the bearers, and one left process.env before omp loaded",
		launcher: () => ({
			OMP_AUTH_BROKER_TOKEN_FILE: credentialFile,
			...bearers,
			PROBE_DELETE_FIRST: "OMP_AUTH_BROKER_TOKEN",
		}),
		kept: [],
		inDefault: NAMES,
	},
	{
		name: "the launcher names the file, $HOME/.env sets the bearers",
		launcher: () => ({ OMP_AUTH_BROKER_TOKEN_FILE: credentialFile }),
		dotenv: () => [path.join(home, ".env"), bearerLines],
		kept: [],
		inDefault: [],
	},
	{
		name: "the launcher names the file, the project .env sets the bearers",
		launcher: () => ({ OMP_AUTH_BROKER_TOKEN_FILE: credentialFile }),
		dotenv: () => [path.join(project, ".env"), bearerLines],
		kept: [],
		inDefault: ["OMP_AUTH_BROKER_TOKEN", "SAMI_OMP_AUTH_BROKER_TOKEN"],
	},
	{
		name: "the launcher names the file, the agent dir .env sets the bearers",
		launcher: () => ({ OMP_AUTH_BROKER_TOKEN_FILE: credentialFile }),
		dotenv: () => [path.join(agentDir, ".env"), bearerLines],
		kept: [],
		inDefault: [],
	},
	{
		name: "the project .env names the file, the launcher sets the bearers",
		launcher: () => bearers,
		dotenv: () => [path.join(project, ".env"), `OMP_AUTH_BROKER_TOKEN_FILE=${credentialFile}\n`],
		kept: [],
		inDefault: NAMES,
	},
	{
		// A dotenv OMP_ line sets its PI_ alias too.
		name: "$HOME/.env names the file, the launcher sets the bearers",
		launcher: () => bearers,
		dotenv: () => [path.join(home, ".env"), `OMP_AUTH_BROKER_TOKEN_FILE=${credentialFile}\n`],
		kept: [],
		inDefault: NAMES,
	},
	{
		name: "the agent dir .env names the file, the launcher sets the bearers",
		launcher: () => bearers,
		dotenv: () => [path.join(agentDir, ".env"), `OMP_AUTH_BROKER_TOKEN_FILE=${credentialFile}\n`],
		kept: [],
		inDefault: NAMES,
	},
	{
		name: "no file is named: the caller's bearer reaches the child (the control)",
		launcher: () => ({ OMP_AUTH_BROKER_TOKEN: BEARER }),
		kept: ["OMP_AUTH_BROKER_TOKEN"],
		inDefault: ["OMP_AUTH_BROKER_TOKEN"],
	},
	{
		// The resolver reads only OMP_AUTH_BROKER_TOKEN_FILE, so with this name alone omp uses the bearer.
		name: "only PI_AUTH_BROKER_TOKEN_FILE is named, which omp does not read: the bearers stay (the control)",
		launcher: () => ({ PI_AUTH_BROKER_TOKEN_FILE: credentialFile, ...bearers }),
		kept: NAMES,
		inDefault: NAMES,
	},
];

describe.skipIf(process.platform !== "linux")("an omp process with an auth-broker credential file", () => {
	it.each(CASES)(
		"$name",
		({ launcher, dotenv, kept }) => {
			if (dotenv) fs.writeFileSync(...dotenv());
			const report = run(launcher());
			// One comparison, so a failure shows every place. The controls of the instrument: both
			// children ran to exit 0, each shows a variable it got from the launcher, and only the
			// second ran on a terminal.
			const observed = {
				exits: report.exits,
				marker: { embedded: report.embedded.includes("PROBE_MARKER"), pty: report.pty.includes("PROBE_MARKER") },
				terminal: { embedded: report.embedded.includes("PROBE_TTY"), pty: report.pty.includes("PROBE_TTY") },
				bearers: Object.fromEntries(
					PLACES.map(place => [place, NAMES.filter(name => report[place].includes(name))]),
				),
			};
			expect(observed).toEqual({
				exits: { embedded: 0, pty: 0 },
				marker: { embedded: true, pty: true },
				terminal: { embedded: false, pty: true },
				bearers: Object.fromEntries(PLACES.map(place => [place, kept])),
			});
		},
		120_000,
	);
});

describe.skipIf(process.platform !== "linux")("a Bun.spawn or Bun.spawnSync call that gives no env", () => {
	it.each(CASES)(
		"$name",
		({ launcher, dotenv, kept, inDefault }) => {
			if (dotenv) fs.writeFileSync(...dotenv());
			const { spawn } = run(launcher());
			const bearersIn = (names: string[]) => NAMES.filter(name => names.includes(name));
			// Each form passes Bun's copy of the launch environment, less the bearers omp drops: the
			// same names as Bun's own function passes, so the copy omp took stands in for Bun's.
			const expected = spawn.original.filter(name => !NAMES.includes(name) || kept.includes(name));
			// The spawn functions change only where Bun's copy holds a bearer omp drops.
			const wraps = inDefault.some(name => !kept.includes(name));
			expect({
				// The controls of the instrument: Bun's own function passes the launcher's marker and
				// the bearers of Bun's copy.
				original: { marker: spawn.original.includes("PROBE_MARKER"), bearers: bearersIn(spawn.original) },
				array: spawn.array,
				object: spawn.object,
				syncArray: spawn.syncArray,
				syncObject: spawn.syncObject,
				thread: bearersIn(spawn.thread),
				own: spawn.own,
				wrapped: spawn.wrapped,
			}).toEqual({
				original: { marker: true, bearers: inDefault },
				array: expected,
				object: expected,
				syncArray: expected,
				syncObject: expected,
				thread: inDefault.filter(name => kept.includes(name)),
				// A call with its own env keeps exactly that env.
				own: ["OMP_AUTH_BROKER_TOKEN", "PROBE_OWN"],
				wrapped: { spawn: wraps, spawnSync: wraps },
			});
		},
		120_000,
	);
});
