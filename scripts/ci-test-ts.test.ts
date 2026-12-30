import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Every test file in the repository runs in exactly one of the commands ci.yml
// runs, and every test file of packages/coding-agent runs in exactly one chunk of
// that package's `bun run test` (the command a pod runs). A file no command
// collects reports its failures nowhere.

const repoRoot = path.join(import.meta.dir, "..");

// The names `bun test` collects when it walks a directory. The first test below
// checks this against bun itself, so a bun that collects another shape fails here
// rather than leaving those files out of the census.
const BUN_TEST_FILE_RE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
// Directories the census does not walk: dependencies, VCS and tool state, and
// build output (the root bunfig.toml ignores dist and target for the same reason).
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".jj", ".codegraph", "target", "dist"]);

interface Command {
	label: string;
	cwd: string;
	argv: string[];
}

function walkTests(dir: string, options: { skipDotDirs: boolean }): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith("bazel-")) continue;
			if (options.skipDotDirs && entry.name.startsWith(".")) continue;
			out.push(...walkTests(full, options));
		} else if (entry.isFile() && BUN_TEST_FILE_RE.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

function rel(file: string): string {
	return path.relative(repoRoot, file).split(path.sep).join("/");
}

// `pathIgnorePatterns` of the bunfig.toml in `dir`, if any: `bun test` started in
// `dir` reads only that file.
const ignoreGlobsByDir = new Map<string, Bun.Glob[]>();
function ignoredIn(dir: string, file: string): boolean {
	let globs = ignoreGlobsByDir.get(dir);
	if (!globs) {
		const bunfig = path.join(dir, "bunfig.toml");
		const text = fs.existsSync(bunfig) ? fs.readFileSync(bunfig, "utf8") : "";
		const list = /^\s*pathIgnorePatterns\s*=\s*\[([^\]]*)\]/m.exec(text)?.[1] ?? "";
		globs = [...list.matchAll(/"([^"]+)"/g)].map(m => new Bun.Glob(m[1]));
		ignoreGlobsByDir.set(dir, globs);
	}
	const relative = path.relative(dir, file).split(path.sep).join("/");
	return globs.some(glob => glob.match(relative));
}

// The workspace package a file belongs to: the deepest root workspace (package.json
// `workspaces`) that holds it, else the repository root. A fixture repository with
// a package.json of its own inside a package is still that package's file.
function workspaceDirs(): string[] {
	const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
	const patterns: string[] = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces.packages;
	return patterns.flatMap(pattern =>
		[...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: repoRoot })].map(file =>
			path.join(repoRoot, path.dirname(file)),
		),
	);
}

// The repository's test files: every name bun collects, minus what the bunfig.toml
// of the file's own workspace package (or of the root) tells `bun test` there to
// ignore: declared fixtures, such as metaharness's scope-benchmark task suites.
function repositoryTests(): string[] {
	const owners = workspaceDirs().sort((a, b) => b.length - a.length);
	return walkTests(repoRoot, { skipDotDirs: false })
		.filter(file => !ignoredIn(owners.find(dir => file.startsWith(dir + path.sep)) ?? repoRoot, file))
		.map(rel)
		.sort();
}

function dryRun(args: string[]): Command[] {
	const result = Bun.spawnSync([process.execPath, "scripts/ci-test-ts.ts", ...args, "--dry-run"], {
		cwd: repoRoot,
		env: { ...process.env, OMP_TEST_SHARD: "" },
		stdout: "pipe",
		stderr: "pipe",
	});
	expect({ args, exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
		args,
		exitCode: 0,
		stderr: "",
	});
	const commands: Command[] = [];
	let current: Partial<Command> = {};
	for (const line of result.stdout.toString().split("\n")) {
		if (line.startsWith("==> ")) current = { label: line.slice(4) };
		else if (line.startsWith("$ ")) current.argv = line.slice(2).split(" ");
		else if (line.startsWith("  in ") && current.label && current.argv) {
			commands.push({ label: current.label, cwd: line.slice(5), argv: current.argv });
			current = {};
		}
	}
	expect(commands.length).toBeGreaterThan(0);
	return commands;
}

function ciTestTsArgs(script: string | undefined): string[] | undefined {
	const argv = script?.split(/\s+/) ?? [];
	return argv[0] === "bun" && argv[1]?.endsWith("scripts/ci-test-ts.ts") ? argv.slice(2) : undefined;
}

function packageScript(dir: string, name: string): string | undefined {
	return JSON.parse(fs.readFileSync(path.join(repoRoot, dir, "package.json"), "utf8")).scripts?.[name];
}

// The commands ci.yml runs that run tests: each `bun run ci:test:*` that is a
// scripts/ci-test-ts.ts mode, and each `bun test` line as written.
function ciCommands(): Command[] {
	const commands: Command[] = [];
	for (const raw of fs.readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8").split("\n")) {
		const line = raw
			.split("#")[0]
			.trim()
			.replace(/^run:\s*/, "");
		const script = /^bun run (ci:test:[\w:-]+)$/.exec(line)?.[1];
		const args = script ? ciTestTsArgs(packageScript(".", script)) : undefined;
		if (args) commands.push(...dryRun(args).map(c => ({ ...c, label: `${script}: ${c.label}` })));
		else if (/^bun test\b/.test(line)) commands.push({ label: `ci.yml: ${line}`, cwd: ".", argv: line.split(/\s+/) });
	}
	return commands;
}

// The repository test files one `bun test` command runs. A `./` or absolute
// argument is a path: a file runs alone, a directory is walked. A bare argument
// is a substring filter: bun runs every file it walks from the command's
// directory whose path holds it. Each bare argument is also reported, since it
// can run a file another command owns.
function filesRunBy(command: Command, tests: Set<string>): { files: string[]; bareFilters: string[] } {
	const cwd = path.join(repoRoot, command.cwd);
	const walk = (root: string) =>
		walkTests(root, { skipDotDirs: true }).filter(file => !ignoredIn(cwd, file) && tests.has(rel(file)));
	const paths = command.argv.slice(2).filter(arg => !arg.startsWith("-"));
	const bareFilters = paths.filter(arg => !arg.startsWith("./") && !path.isAbsolute(arg));
	const files: string[] = [];
	for (const root of paths.length === 0 ? ["."] : paths.filter(arg => !bareFilters.includes(arg))) {
		const target = path.resolve(cwd, root);
		if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) files.push(rel(target));
		else files.push(...walk(target).map(rel));
	}
	if (bareFilters.length > 0) {
		for (const file of walk(cwd)) {
			const relative = path.relative(cwd, file).split(path.sep).join("/");
			if (bareFilters.some(filter => relative.includes(filter))) files.push(rel(file));
		}
	}
	return { files: [...new Set(files)], bareFilters };
}

// Each test file with the commands that run it, and every bare filter seen.
function census(commands: Command[], tests: string[]) {
	const testSet = new Set(tests);
	const runs = new Map<string, string[]>(tests.map(test => [test, []]));
	const bareFilters: string[] = [];
	for (const command of commands) {
		const result = filesRunBy(command, testSet);
		bareFilters.push(...result.bareFilters.map(arg => `${command.label}: ${arg}`));
		for (const file of result.files) runs.get(file)?.push(command.label);
	}
	return {
		bareFilters,
		notRun: tests.filter(test => runs.get(test)?.length === 0),
		runTwice: tests.filter(test => (runs.get(test)?.length ?? 0) > 1).map(test => `${test}: ${runs.get(test)}`),
	};
}

describe("test collection", () => {
	it("names the files bun collects as tests", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-collect-shapes-"));
		try {
			const stub = 'import { test } from "bun:test";\ntest("x", () => {});\n';
			for (const sep of [".", "_", "-"]) {
				for (const kind of ["test", "spec", "tests"]) {
					for (const ext of ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs", "json", "ts.snap"]) {
						fs.writeFileSync(path.join(dir, `a${sep}${kind}.${ext}`), stub);
					}
				}
			}
			fs.mkdirSync(path.join(dir, ".hidden"));
			fs.writeFileSync(path.join(dir, ".hidden", "b.test.ts"), stub);
			const junit = path.join(dir, "junit.xml");
			const result = Bun.spawnSync([process.execPath, "test", "--reporter=junit", `--reporter-outfile=${junit}`], {
				cwd: dir,
				env: { PATH: process.env.PATH, HOME: dir },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(result.exitCode).toBe(0);
			const collected = [...fs.readFileSync(junit, "utf8").matchAll(/<testsuite name="[^"]*" file="([^"]+)"/g)]
				.map(m => m[1])
				.sort();
			expect(collected).toEqual(
				walkTests(dir, { skipDotDirs: true })
					.map(f => path.relative(dir, f))
					.sort(),
			);
			// `.` or `_`, `test` or `spec`, eight extensions; no `-`, no `tests`, no dot directory.
			expect(collected.length).toBe(32);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs every test file in exactly one ci.yml command, each named by path", () => {
		const tests = repositoryTests();
		expect(tests.length).toBeGreaterThan(0);
		expect(census(ciCommands(), tests)).toEqual({ bareFilters: [], notRun: [], runTwice: [] });
	});

	it("runs every packages/coding-agent test file in exactly one chunk of its `bun run test`", () => {
		const tests = repositoryTests().filter(test => test.startsWith("packages/coding-agent/"));
		expect(tests.length).toBeGreaterThan(0);
		const args = ciTestTsArgs(packageScript("packages/coding-agent", "test"));
		expect(args).toBeDefined();
		expect(census(dryRun(args ?? []), tests)).toEqual({ bareFilters: [], notRun: [], runTwice: [] });
	});
});
