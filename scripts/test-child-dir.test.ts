import { type ParserPlugin, parse } from "@babel/parser";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTestChildDir } from "./test-env";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

/** `path.join` or `path.resolve` of the file's own directory and string segments, as a test writes it. */
const DIR_CALL = String.raw`path\.(?:join|resolve)\(\s*(?:import\.meta\.dirname|import\.meta\.dir|__dirname)((?:\s*,\s*"[^"]*")+)\s*,?\s*\)`;

/** What may come just before a call a test makes: the start of an expression or the text. */
const CALL_START = String.raw`(?<![^\s(=,[:?!&|;>{])`;

/**
 * A call that starts a child, Bun's or `node:child_process`'s (by name or through its module), as
 * code or in a probe's source. A declaration is not one, nor another object's `exec` (a RegExp's).
 */
const SPAWN_CALL = new RegExp(
	String.raw`(?:${CALL_START}(?<!function\s+)(?:Bun\.)?(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)|\.(?:spawn|spawnSync|execFile|execFileSync|execSync))\(`,
	"g",
);

/** A Bun Shell command (`$` and its template), whose directory a `.cwd(...)` in its chain names. */
const SHELL_CALL = new RegExp(String.raw`${CALL_START}(?:Bun\.)?\$` + "`", "g");

/** The directory a {@link DIR_CALL} names: `segments` (its string arguments, as written) from `file`'s directory. */
function resolveDirCall(file: string, segments: string): string {
	return path.resolve(path.dirname(file), ...[...segments.matchAll(/"([^"]*)"/g)].map(match => match[1]!));
}

/** Whether `bun test` runs `file` from the repository's root: each package's tests run from the package. */
function runsFromRoot(file: string): boolean {
	return path.relative(REPO_ROOT, file).split(path.sep)[0] !== "packages";
}

/** The directory `bun test` runs `file` from: the repository's root, or the file's package. */
function launchDir(file: string): string {
	if (runsFromRoot(file)) return REPO_ROOT;
	return path.join(REPO_ROOT, ...path.relative(REPO_ROOT, file).split(path.sep).slice(0, 2));
}

/**
 * The index of the quote that closes the string literal whose opening quote is at `start`. A
 * template's `${...}` is code, which may hold strings and templates of its own.
 */
function stringEnd(text: string, start: number): number {
	for (let at = start + 1; at < text.length; at++) {
		if (text[at] === "\\") at++;
		else if (text[at] === text[start]) return at;
		else if (text[start] === "`" && text.startsWith("${", at)) at = bracketEnd(text, at + 2) - 1;
	}
	return text.length;
}

/** The index past the bracket that closes the one just before `start`, over strings and comments. */
function bracketEnd(text: string, start: number): number {
	let depth = 1;
	for (let at = start; at < text.length; at++) {
		const char = text[at]!;
		if (char === "\\") at++;
		else if (char === '"' || char === "'" || char === "`") at = stringEnd(text, at);
		else if (text.startsWith("//", at)) at = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
		else if (text.startsWith("/*", at)) at = text.indexOf("*/", at) < 0 ? text.length : text.indexOf("*/", at) + 1;
		else if ("([{".includes(char)) depth++;
		else if (")]}".includes(char) && --depth === 0) return at + 1;
	}
	return text.length;
}

/** `text` with each string literal emptied and each comment removed: what a call writes as code, not what it passes as words. */
function codeOf(text: string): string {
	let code = "";
	for (let at = 0; at < text.length; at++) {
		const char = text[at]!;
		if (char === "\\") {
			code += text.slice(at, at + 2);
			at++;
		} else if (char === '"' || char === "'" || char === "`") {
			code += char + char;
			at = stringEnd(text, at);
		} else if (text.startsWith("//", at)) {
			at = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at) - 1;
		} else if (text.startsWith("/*", at)) {
			at = text.indexOf("*/", at) < 0 ? text.length : text.indexOf("*/", at) + 1;
		} else {
			code += char;
		}
	}
	return code;
}

/**
 * `code` (a call, as {@link codeOf} leaves it) without what is nested deeper than the call's own
 * arguments: the options object is read, an object inside it is not, so `env: { cwd }` or an
 * argument of an argument names no directory for the child.
 */
function withoutNestedGroups(code: string): string {
	let kept = "";
	let depth = 0;
	for (const char of code) {
		const bracket = "([{)]}".includes(char);
		if ("([{".includes(char)) depth++;
		// Brackets stay at every depth, so that an empty call reads as one (`cwd: process.cwd()`).
		if (depth <= 2 || bracket) kept += char;
		if (")]}".includes(char)) depth--;
	}
	return kept;
}

/** The argument of each method chained onto the expression that ends just before `end`, by name. */
function chainedMethods(text: string, end: number): Map<string, string> {
	const methods = new Map<string, string>();
	const method = /\s*\.(\w+)\(/y;
	for (let at = end; ;) {
		method.lastIndex = at;
		const match = method.exec(text);
		if (!match) return methods;
		at = bracketEnd(text, method.lastIndex);
		methods.set(match[1]!, text.slice(method.lastIndex, at - 1).trim());
	}
}

/**
 * Each child in `text` (the source of `file`) that starts in the repository's root, as `file:line`.
 * One names the root as its directory: a {@link DIR_CALL} reaching the root, in place or through a
 * constant of the file, or a path written as a string that reaches it from the directory the test
 * runs from (`"."` in a root test, `"../.."` in a package's), as a `cwd` option or a Bun Shell
 * `.cwd(...)`, written as code or into the source of a probe the test runs
 * (`cwd: ${JSON.stringify(repoRoot)}`). In a test that runs from
 * the root, so does a child that names `process.cwd()`, or no directory: it takes the test's. A
 * Glob scan's `cwd` names where it looks, not where a child starts, and is left out.
 */
function rootStarts(file: string, text: string): string[] {
	const rootNames = new Set<string>();
	for (const match of text.matchAll(new RegExp(String.raw`\bconst\s+(\w+)\s*=\s*${DIR_CALL}`, "g"))) {
		if (resolveDirCall(file, match[2]!) === REPO_ROOT) rootNames.add(match[1]!);
	}
	const starts = new Set<number>();
	const cwd = String.raw`(?:\bcwd\s*:\s*|\.cwd\(\s*)(?:\$\{\s*JSON\.stringify\(\s*)?(?:${DIR_CALL}|(\w+)\b(?!\s*[.([])|"([^"\\]*)"|'([^'\\]*)')`;
	for (const match of text.matchAll(new RegExp(cwd, "g"))) {
		const literal = match[3] ?? match[4];
		const isRoot =
			match[1] !== undefined
				? resolveDirCall(file, match[1]) === REPO_ROOT
				: literal !== undefined
					? path.resolve(launchDir(file), literal) === REPO_ROOT
					: rootNames.has(match[2]!);
		const lineStart = text.lastIndexOf("\n", match.index) + 1;
		if (isRoot && !/\.scan(?:Sync)?\(/.test(text.slice(lineStart, match.index))) starts.add(match.index);
	}
	if (runsFromRoot(file)) {
		for (const match of text.matchAll(SPAWN_CALL)) {
			// A `cwd` option of the call itself, written as code: a child whose arguments, comments
			// or nested objects (`env: { cwd }`) mention `cwd` takes the directory of the test all
			// the same.
			const call = withoutNestedGroups(
				codeOf(text.slice(match.index, bracketEnd(text, match.index + match[0].length))),
			);
			if (!/(?<![.\w$])cwd\s*[:,}]/.test(call) || /\bcwd\s*:\s*process\.cwd\(\)/.test(call)) {
				starts.add(match.index);
			}
		}
		for (const match of text.matchAll(SHELL_CALL)) {
			const directory = chainedMethods(text, stringEnd(text, match.index + match[0].length - 1) + 1).get("cwd");
			if (directory === undefined || directory === "process.cwd()") starts.add(match.index);
		}
	}
	const lines = [...starts].map(index => text.slice(0, index).split("\n").length);
	return [...new Set(lines)].sort((a, b) => a - b).map(line => `${path.relative(REPO_ROOT, file)}:${line}`);
}

/** The glob of each group of test sources: each package's tests and fixtures, tests beside the source, and the root's tests. */
const TEST_SOURCE_PATTERNS = [
	"packages/*/test/**/*.{ts,tsx}",
	"packages/*/src/**/*.test.{ts,tsx}",
	"scripts/**/*.test.ts",
	".omp/tests/**/*.test.ts",
] as const;

/** The files of each pattern of {@link TEST_SOURCE_PATTERNS}, by pattern, with no file of `node_modules`. */
function testSourcesByPattern(): Record<string, string[]> {
	const byPattern: Record<string, string[]> = {};
	for (const pattern of TEST_SOURCE_PATTERNS) {
		const files = [...new Bun.Glob(pattern).scanSync({ cwd: REPO_ROOT })]
			.filter(file => !file.split("/").includes("node_modules"))
			.map(file => path.join(REPO_ROOT, file));
		byPattern[pattern] = [...new Set(files)].sort();
	}
	return byPattern;
}

/** Every test source, each once. */
function testSources(): string[] {
	return [...new Set(Object.values(testSourcesByPattern()).flat())].sort();
}

describe("a child a test starts", () => {
	// In the root a child reads the developer's own files: Bun loads the root's `.env` into it,
	// and omp loads the `.env` of the directory it starts in. `createTestChildDir` says more.
	it("starts outside the repository's root", () => {
		const byPattern = testSourcesByPattern();
		// An empty scan finds no site and would pass, and so would one that lost a group of
		// sources: each glob brings files of its own, and one file known in each group is scanned
		// (a package's tests, a test beside the source, the scripts', the project's tools').
		expect(
			Object.fromEntries(Object.entries(byPattern).map(([pattern, files]) => [pattern, files.length > 0])),
		).toEqual(Object.fromEntries(TEST_SOURCE_PATTERNS.map(pattern => [pattern, true])));
		const files = testSources();
		expect(files).toEqual(
			expect.arrayContaining(
				[
					"packages/coding-agent/test/utils/changelog.test.ts",
					"packages/coding-agent/src/edit/auto-repair.test.ts",
					"scripts/test-child-dir.test.ts",
					".omp/tests/tui.test.ts",
				].map(file => path.join(REPO_ROOT, file)),
			),
		);
		expect(files.length).toBeGreaterThan(1000);
		expect(files.filter(runsFromRoot).length).toBeGreaterThan(10);
		expect(files.flatMap(file => rootStarts(file, fs.readFileSync(file, "utf8")))).toEqual([]);
	}, 60_000);

	it("is found in the root whether the test names the root in place, through a constant or in a probe's source", () => {
		const file = path.join(REPO_ROOT, "packages", "example", "test", "nested", "example.test.ts");
		const text = [
			'const repoRoot = path.resolve(import.meta.dir, "../../../..");',
			'const packageRoot = path.join(import.meta.dir, "../..");',
			'Bun.spawn([process.execPath, "--eval", probe], { cwd: path.join(import.meta.dir, "../../../.."), stdout: "pipe" });',
			'Bun.spawn([process.execPath, "--eval", probe], { cwd: path.resolve(import.meta.dir, "..", "..", "..", "..") });',
			"Bun.spawn([process.execPath, probePath], { cwd: repoRoot });",
			"Bun.spawn([process.execPath, probePath], { cwd: packageRoot });",
			"Bun.spawn([process.execPath, probePath], { cwd: repoRoot.trim() });",
			'for (const entry of new Bun.Glob("**").scanSync({ cwd: repoRoot })) {}',
			// oxlint-disable-next-line no-template-curly-in-string -- a probe's source, as the census reads it
			"const probe = `Bun.spawn({ cmd: [process.execPath, cli], cwd: ${JSON.stringify(repoRoot)} });`;",
			// oxlint-disable-next-line no-template-curly-in-string -- a probe's source, as the census reads it
			"const other = `Bun.spawn({ cmd: [process.execPath, cli], cwd: ${JSON.stringify(packageRoot)} });`;",
			// A path written as a string, from the package the test runs from: two levels up is the
			// root. Written with stand-ins (UP, HERE, BELOW), so that the census of this file does not
			// find them here.
			"Bun.spawn([process.execPath, probePath], { cwd: UP });",
			"Bun.spawn([process.execPath, probePath], { cwd: HERE });",
			"Bun.spawn([process.execPath, probePath], { cwd: BELOW });",
		]
			.join("\n")
			.replaceAll("UP", '"../.."')
			.replaceAll("HERE", "'.'")
			.replaceAll("BELOW", '"./test"');
		expect(rootStarts(file, text)).toEqual([
			"packages/example/test/nested/example.test.ts:3",
			"packages/example/test/nested/example.test.ts:4",
			"packages/example/test/nested/example.test.ts:5",
			"packages/example/test/nested/example.test.ts:9",
			"packages/example/test/nested/example.test.ts:11",
		]);
	});

	it("is found in the root where a test that runs from the root names no directory, or its own", () => {
		// Written with stand-ins (SPAWN, CHILD, SHELL, HERE, UP), so that the census of this file
		// does not find them here.
		const text = [
			'SPAWN([process.execPath, "--eval", probe], { stdout: "pipe" });',
			'SPAWN([process.execPath, probePath], { cwd: createTestChildDir(), stdout: "pipe" });',
			"SPAWN([process.execPath, probePath], { cwd: HERE });",
			// The word `cwd` in what the child runs or in a comment is no directory for it: each of
			// these two starts in the directory of the test.
			'SPAWN([process.execPath, "-e", "console.log(process.cwd())"]);',
			'SPAWN([process.execPath, "-e", read], { /* cwd: the test\'s */ stdout: "pipe" });',
			// A `cwd` written as a shorthand property names a directory.
			'SPAWN([process.execPath, probePath], { cwd, stdout: "pipe" });',
			// A `cwd` inside another object is no directory for the child: this one starts in the test's.
			'SPAWN([process.execPath, probePath], { env: { cwd: "metadata" }, stdout: "pipe" });',
			'const probe = \'out(SPAWN(["git", "--version"], { stdout: "pipe" }))\';',
			"SPAWN(argv, {",
			"\t// the child's directory, if any, is in options",
			"\t...options,",
			"});",
			"await SHELL`bun x.ts`.quiet().nothrow();",
			"await SHELL`bun x.ts`.cwd(createTestChildDir()).quiet();",
			"await SHELL`bun x.ts`",
			"\t.cwd(HERE)",
			"\t.quiet();",
			"await SHELL`bun x.ts`.cwd(UP).quiet();",
			// oxlint-disable-next-line no-template-curly-in-string -- a template's source, as the census reads it
			"const pattern = new RegExp(`^x${suffix}$`);",
			"const found = /SPAWN\\(/.exec(text);",
			'CHILD("git", ["--version"]);',
			'CHILD("git", ["--version"], { cwd: dir });',
			"process.stdout.write(JSON.stringify({ cwd: HERE }));",
			// A path written as a string, from the root the test runs from.
			"SPAWN([process.execPath, probePath], { cwd: DOT });",
			"SPAWN([process.execPath, probePath], { cwd: ROUND_TRIP });",
			"SPAWN([process.execPath, probePath], { cwd: SUBDIR });",
			"await SHELL`bun x.ts`.cwd(DOT).quiet();",
		]
			.join("\n")
			.replaceAll("DOT", '"."')
			.replaceAll("ROUND_TRIP", '"./scripts/.."')
			.replaceAll("SUBDIR", '"./scripts"')
			.replaceAll("SPAWN", "Bun.spawnSync")
			.replaceAll("CHILD", "childProcess.spawnSync")
			.replaceAll("SHELL", () => "$")
			.replaceAll("HERE", "process.cwd()")
			.replaceAll("UP", 'path.join(import.meta.dir, "..")');
		const inScripts = path.join(REPO_ROOT, "scripts", "example.test.ts");
		expect(rootStarts(inScripts, text)).toEqual(
			[1, 3, 4, 5, 7, 8, 9, 13, 15, 18, 21, 24, 25, 27].map(line => `scripts/example.test.ts:${line}`),
		);
		// A package's tests run from the package, where a child that names no directory starts, and
		// where `"."` and `"./scripts/.."` are the package.
		expect(rootStarts(path.join(REPO_ROOT, "packages", "example", "test", "example.test.ts"), text)).toEqual([]);
	});
});

/** A Bun process's reading of `ROOT_DOTENV_PROBE`, started in `cwd`. */
async function readProbe(cwd: string, loader: "bun" | "omp"): Promise<{ value: string | null; cwd: string }> {
	// Bun loads the `.env` of the directory it starts in before any code runs. `--no-env-file`
	// turns that off, leaving omp's own loader, which `@oh-my-pi/pi-utils/env` runs on import.
	const argv =
		loader === "bun"
			? [
					process.execPath,
					"--no-install",
					"--eval",
					"process.stdout.write(JSON.stringify({ value: process.env.ROOT_DOTENV_PROBE ?? null, cwd: process.cwd() }))",
				]
			: [
					process.execPath,
					"--no-install",
					"--no-env-file",
					"--eval",
					'await import("@oh-my-pi/pi-utils/env"); process.stdout.write(JSON.stringify({ value: process.env.ROOT_DOTENV_PROBE ?? null, cwd: process.cwd() }));',
				];
	const child = Bun.spawn(argv, {
		cwd,
		env: { ...process.env, ROOT_DOTENV_PROBE: undefined },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	return JSON.parse(stdout);
}

describe("createTestChildDir", () => {
	it("is a new directory for each child, holding only the link to the repository's packages", () => {
		const dir = createTestChildDir();
		expect(dir).not.toBe(REPO_ROOT);
		expect(createTestChildDir()).not.toBe(dir);
		expect(fs.readdirSync(dir)).toEqual(["node_modules"]);
		expect(fs.realpathSync(path.join(dir, "node_modules"))).toBe(
			fs.realpathSync(path.join(REPO_ROOT, "node_modules")),
		);
	});

	it("starts a child that reads no `.env`, where one started beside a `.env` reads it through Bun and through omp", async () => {
		// A repository root as a developer keeps one: its packages, and a `.env` of their own
		// (a made-up value, marked `not-a-secret` as the public leak check reads placeholders).
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-root-dotenv-"));
		try {
			fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "junction");
			fs.writeFileSync(path.join(root, ".env"), "ROOT_DOTENV_PROBE=root-dotenv-not-a-secret\n");
			const own = createTestChildDir();
			expect({
				root: { bun: await readProbe(root, "bun"), omp: await readProbe(root, "omp") },
				own: { bun: await readProbe(own, "bun"), omp: await readProbe(own, "omp") },
			}).toEqual({
				root: {
					bun: { value: "root-dotenv-not-a-secret", cwd: fs.realpathSync(root) },
					omp: { value: "root-dotenv-not-a-secret", cwd: fs.realpathSync(root) },
				},
				// The omp probe imports a workspace package by name, so this also shows it resolves.
				own: {
					bun: { value: null, cwd: fs.realpathSync(own) },
					omp: { value: null, cwd: fs.realpathSync(own) },
				},
			});
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

/**
 * The names a developer's root `.env` files set, in each syntax Bun reads, the name their home
 * `.env` sets (which omp's loader reads, not Bun), and a name of their shell.
 */
const PROBE_NAMES = {
	dotenv: "ROOT_DOTENV_PROBE",
	dotenvTest: "ROOT_DOTENV_TEST_PROBE",
	colon: "COLON_DOTENV_PROBE",
	digit: "1DIGIT_DOTENV_PROBE",
	home: "HOME_DOTENV_PROBE",
	broker: "OMP_AUTH_BROKER_URL",
} as const;

type Reading = Record<keyof typeof PROBE_NAMES, string | null>;

/** Source that reads each of {@link PROBE_NAMES} from `object` (`process.env`, as a rule). */
function readNames(object: string): string {
	const entries = Object.entries(PROBE_NAMES).map(
		([key, name]) => `${key}: ${object}[${JSON.stringify(name)}] ?? null`,
	);
	return `({ ${entries.join(", ")} })`;
}

const READ_NAMES = readNames("process.env");

/** The Workers a test starts: Bun's, with no options, with options, with an `env` of its own, with only the test-runtime marker in its `env`, with a `preload` of the caller's and inside another Worker, and `node:worker_threads`'s, by its named import, with and without an `env`. */
const THREAD_FORMS = ["bare", "module", "ownEnv", "markerOnly", "ownPreload", "nested", "node", "nodeOwnEnv"] as const;

/** What a Worker read: as it began, after omp's loader ran in it, in a child it started with no `env`, and in the preload its maker named (`null` where the maker named none). */
interface ThreadReading {
	bun: Reading;
	omp: Reading;
	child: Reading;
	preload: { bun: Reading; child: Reading } | null;
}

/** What a test, and the Workers it starts, read of the names a developer's root and shell set. */
interface DotenvReadings {
	/** In the test, as the run began: what Bun loaded and the preload left. */
	bun: Reading;
	/** In the test, after omp's loader (`@oh-my-pi/pi-utils/env`) ran. */
	omp: Reading;
	/** Each form's reading; a form whose Worker failed holds `{ error }`, which no expectation here matches. */
	threads: Record<(typeof THREAD_FORMS)[number], ThreadReading>;
	/** Whether the test ran in a process `bun test --parallel` started for it (`BUN_TEST_WORKER_ID`). */
	parallelWorker: boolean;
	/**
	 * Which of {@link PROBE_NAMES} the environment of the test process itself holds: what it was started
	 * with (a `--parallel` worker's, from its coordinator) as the preload left it.
	 */
	environ: string[];
}

/** scripts/process-environment.ts, which reads the environment of a process itself. */
const PROCESS_ENVIRONMENT = path.join(REPO_ROOT, "scripts", "process-environment.ts");

/**
 * A directory set up as the repository's root is for `bun test`, with `.env` files of a developer's
 * own. `bunLoadsDotenv` takes out the root's `[env] file = false`, as tree C was.
 */
function makeTestRoot(options: { preload: boolean; bunLoadsDotenv?: boolean }): string {
	const root = createTestChildDir();
	const bunfig = fs.readFileSync(path.join(REPO_ROOT, "bunfig.toml"), "utf8");
	const preload = 'preload = ["./scripts/test-preload.ts"]';
	const dotenvOff = "[env]\nfile = false\n";
	// The root's own settings, its preload named by an absolute path; this fails if the root stops
	// naming it or stops turning Bun's own `.env` loading off.
	expect(bunfig).toContain(preload);
	expect(bunfig).toContain(dotenvOff);
	const preloadPath = path.join(REPO_ROOT, "scripts", "test-preload.ts");
	fs.writeFileSync(
		path.join(root, "bunfig.toml"),
		bunfig
			.replace(preload, options.preload ? `preload = [${JSON.stringify(preloadPath)}]` : "")
			.replace(dotenvOff, options.bunLoadsDotenv ? "" : dotenvOff),
	);
	// Made-up values, marked `not-a-secret` as the public leak check reads placeholders, in the
	// syntaxes Bun reads: `NAME=value`, `NAME: value`, and a name that starts with a digit.
	fs.writeFileSync(
		path.join(root, ".env"),
		[
			`${PROBE_NAMES.dotenv}=root-dotenv-not-a-secret`,
			`${PROBE_NAMES.colon}: colon-not-a-secret`,
			`${PROBE_NAMES.digit}=digit-not-a-secret`,
			"",
		].join("\n"),
	);
	fs.writeFileSync(path.join(root, ".env.test"), `${PROBE_NAMES.dotenvTest}=root-dotenv-test-not-a-secret\n`);
	// The developer's home (HOME, as {@link readTestRoot} starts the run), with the `.env` files omp's
	// loader reads there: the home's own, the config root's and the agent directory's.
	for (const [dir, value] of [
		["", "home-dotenv-not-a-secret"],
		[".omp", "config-root-dotenv-not-a-secret"],
		[".omp/agent", "agent-dotenv-not-a-secret"],
	]) {
		fs.mkdirSync(path.join(root, "home", dir!), { recursive: true });
		fs.writeFileSync(path.join(root, "home", dir!, ".env"), `${PROBE_NAMES.home}=${value}\n`);
	}
	const post = "if (parentPort) parentPort.postMessage(reading); else postMessage(reading);";
	// What a child started with no `env` inherits. It starts in a directory of its own with Bun's
	// `.env` loading off, so it reads only what it was given.
	const childDir = JSON.stringify(createTestChildDir());
	const read = JSON.stringify(`process.stdout.write(JSON.stringify(${READ_NAMES}))`);
	const readChild = `JSON.parse(Bun.spawnSync([process.execPath, "--no-env-file", "-e", ${read}], { cwd: ${childDir} }).stdout.toString())`;
	// A preload a test names for its Worker: what it reads, and what a child it starts reads.
	fs.writeFileSync(
		path.join(root, "caller-preload.ts"),
		`globalThis.callerPreload = { bun: ${READ_NAMES}, child: ${readChild} };\n`,
	);
	// A Worker: what it reads, then what a child it starts with no `env` inherits.
	fs.writeFileSync(
		path.join(root, "thread.ts"),
		[
			'import { parentPort } from "node:worker_threads";',
			`const bun = ${READ_NAMES};`,
			'await import("@oh-my-pi/pi-utils/env");',
			`const omp = ${READ_NAMES};`,
			`const child = ${readChild};`,
			"const reading = { bun, omp, child, preload: globalThis.callerPreload ?? null };",
			post,
		].join("\n"),
	);
	// A Worker that starts thread.ts as a Worker of its own, with no options, and passes on its reading.
	fs.writeFileSync(
		path.join(root, "nest.ts"),
		[
			'import { parentPort } from "node:worker_threads";',
			'const worker = new Worker(new URL("./thread.ts", import.meta.url).href);',
			"const reading = await new Promise((resolve, reject) => {",
			"	worker.onmessage = event => resolve(event.data);",
			"	worker.onerror = event => reject(new Error(event.message));",
			"});",
			"worker.terminate();",
			post,
		].join("\n"),
	);
	fs.writeFileSync(
		path.join(root, "probe.test.ts"),
		[
			'import { it } from "bun:test";',
			'import { Worker as NodeWorker } from "node:worker_threads";',
			'it("reads the names the root\'s .env files set", async () => {',
			`	const bun = ${READ_NAMES};`,
			'	await import("@oh-my-pi/pi-utils/env");',
			`	const omp = ${READ_NAMES};`,
			'	const thread = new URL("./thread.ts", import.meta.url);',
			'	const nest = new URL("./nest.ts", import.meta.url);',
			'	const callerPreload = new URL("./caller-preload.ts", import.meta.url).href;',
			// The repository's preload named after the caller's, as a test might write it; a root
			// without the preload names it nowhere.
			`	const ownPreload = [callerPreload${options.preload ? `, ${JSON.stringify(Bun.pathToFileURL(preloadPath).href)}` : ""}];`,
			"	const forms = {",
			"		bare: () => new Worker(thread.href),",
			'		module: () => new Worker(thread.href, { type: "module" }),',
			"		ownEnv: () => new Worker(thread.href, { env: {} }),",
			// A Worker given the marker and nothing else: omp's own directories are the developer's.
			'		markerOnly: () => new Worker(thread.href, { env: { PI_TEST_RUNTIME: "1" } }),',
			"		ownPreload: () => new Worker(thread.href, { preload: ownPreload }),",
			"		nested: () => new Worker(nest.href),",
			"		node: () => new NodeWorker(thread),",
			"		nodeOwnEnv: () => new NodeWorker(thread, { env: {} }),",
			"	};",
			"	const threads = {};",
			// A form that fails records why, and the others still read.
			"	for (const [form, make] of Object.entries(forms)) {",
			"		const worker = make();",
			"		threads[form] = await new Promise(resolve => {",
			"			const failed = error => resolve({ error: String(error?.message ?? error) });",
			'			if (form.startsWith("node")) {',
			'				worker.once("message", resolve);',
			'				worker.once("error", failed);',
			"			} else {",
			"				worker.onmessage = event => resolve(event.data);",
			"				worker.onerror = event => failed(event);",
			"			}",
			"		});",
			"		await worker.terminate();",
			"	}",
			"	const parallelWorker = process.env.BUN_TEST_WORKER_ID !== undefined;",
			`	const { namesOutsideProcessEnvironment } = await import(${JSON.stringify(PROCESS_ENVIRONMENT)});`,
			`	const names = ${JSON.stringify(Object.values(PROBE_NAMES))};`,
			"	const outside = namesOutsideProcessEnvironment(Object.fromEntries(names.map(name => [name, ''])));",
			"	const environ = names.filter(name => !outside.includes(name));",
			'	console.log("READINGS " + JSON.stringify({ bun, omp, threads, parallelWorker, environ }));',
			"}, 30_000);",
		].join("\n"),
	);
	return root;
}

/** The ways a `bun test` starts in the root, as {@link readTestRoot} runs it. */
type Launch = "direct" | "marked" | "no-env-file" | "isolate" | "parallel";

/**
 * Runs `bun test` in `root` as a developer does (`direct`), as `bun run test` does (the marker
 * set at launch), with Bun's own `.env` loading off, so that only omp's loader could read one,
 * with each test file in a realm of its own (`--isolate`, as CI runs some packages), or in a
 * process `--parallel` starts for it, from a coordinating `bun test` that hands it what it loaded.
 */
async function readTestRoot(root: string, launch: Launch): Promise<DotenvReadings> {
	const flags = {
		direct: [],
		marked: [],
		"no-env-file": ["--no-env-file"],
		isolate: ["--isolate"],
		parallel: ["--parallel=2"],
	}[launch];
	// `--parallel` runs a lone file in the coordinating process; with two, each runs in a process of
	// its own, which the coordinator starts with what it loaded, if anything.
	const files = launch === "parallel" ? ["./probe.test.ts", "./probe-again.test.ts"] : ["./probe.test.ts"];
	if (launch === "parallel") fs.copyFileSync(path.join(root, "probe.test.ts"), path.join(root, "probe-again.test.ts"));
	const child = Bun.spawn([process.execPath, "test", ...flags, ...files], {
		cwd: root,
		env: {
			...process.env,
			PI_TEST_RUNTIME: launch === "marked" ? "1" : undefined,
			...Object.fromEntries(Object.values(PROBE_NAMES).map(name => [name, undefined])),
			// Made up, as a developer's shell names their auth broker.
			[PROBE_NAMES.broker]: "http://dev-shell-broker.invalid",
			// The developer's home, with its `.env` files (Bun fixes `os.homedir()` from it at start).
			HOME: path.join(root, "home"),
			...(process.platform === "win32" ? { USERPROFILE: path.join(root, "home") } : {}),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const lines = `${stdout}\n${stderr}`.split("\n").filter(entry => entry.startsWith("READINGS "));
	expect({ exitCode, read: lines.length }, stderr).toEqual({ exitCode: 0, read: files.length });
	const [first, ...others] = lines.map(line => JSON.parse(line.slice("READINGS ".length)) as DotenvReadings);
	for (const other of others) expect(other).toEqual(first!);
	return first!;
}

const NONE: Reading = { dotenv: null, dotenvTest: null, colon: null, digit: null, home: null, broker: null };
/** What Bun loads from the root's `.env` files and the shell sets; the home's `.env` files are omp's to read, not Bun's. */
const LOADED: Reading = {
	dotenv: "root-dotenv-not-a-secret",
	dotenvTest: "root-dotenv-test-not-a-secret",
	colon: "colon-not-a-secret",
	digit: "digit-not-a-secret",
	home: null,
	broker: "http://dev-shell-broker.invalid",
};

describe("a `bun test` in the repository's root", () => {
	// A test process the root runs reads no `.env` there, the developer's own: not through Bun,
	// which the root's `[env] file = false` stops for the test and for each process `--parallel`
	// starts (whose environment holds none), nor through omp's loader, in the test or in a Worker of
	// it of any form. Nor does a Worker, or a child a Worker starts, see a name the preload removed.
	it.each(["direct", "marked", "no-env-file", "isolate", "parallel"] as const)(
		"keeps the root's and the home's `.env` out of the test, its threads and their children (%s)",
		async launch => {
			const readings = await readTestRoot(makeTestRoot({ preload: true }), launch);
			const thread: ThreadReading = { bun: NONE, omp: NONE, child: NONE, preload: null };
			expect(readings).toEqual({
				bun: NONE,
				omp: NONE,
				threads: Object.fromEntries(
					THREAD_FORMS.map(form => [
						form,
						form === "ownPreload" ? { ...thread, preload: { bun: NONE, child: NONE } } : thread,
					]),
				) as DotenvReadings["threads"],
				parallelWorker: launch === "parallel",
				environ: [],
			});
		},
		60_000,
	);

	// The controls: the same root as tree C had it, without the preload and without
	// `[env] file = false`, shows that the run reads what Bun loads and the shell set, in every
	// syntax, in the test and in a Worker started with no options; that a child a Worker starts with
	// no `env` gets them; and that omp's loader reads the root's `.env` in a Worker with an `env` of
	// its own and in a process that is no test. The same root and launch under `--parallel` shows
	// that the coordinating `bun test` starts the process that runs the test with what it loaded, in
	// its environment, which the probe reads. A Worker with an `env` of its own reads the home's
	// `.env` files through omp's loader, and a caller's preload of a Worker reads, and starts a child
	// that reads, the developer's names where the test's realm has none of its defaults.
	it("reads the root's `.env` without the preload, and omp's loader reads it outside a test", async () => {
		const root = makeTestRoot({ preload: false, bunLoadsDotenv: true });
		const readings = await readTestRoot(root, "direct");
		expect({
			test: readings.bun,
			thread: readings.threads.bare.bun,
			threadChild: readings.threads.bare.child,
			ownEnvThreadOmp: readings.threads.ownEnv.omp.dotenv,
			ownEnvThreadHome: readings.threads.ownEnv.omp.home,
			callerPreload: readings.threads.ownPreload.preload,
		}).toEqual({
			test: LOADED,
			thread: LOADED,
			threadChild: LOADED,
			ownEnvThreadOmp: LOADED.dotenv,
			ownEnvThreadHome: expect.stringMatching(/^(?:home|config-root|agent)-dotenv-not-a-secret$/),
			callerPreload: { bun: LOADED, child: LOADED },
		});
		expect((await readProbe(root, "omp")).value).toBe(LOADED.dotenv);
		expect(readings.environ).toEqual([PROBE_NAMES.broker]);
		const parallel = await readTestRoot(root, "parallel");
		expect({ parallelWorker: parallel.parallelWorker, test: parallel.bun, environ: parallel.environ }).toEqual({
			parallelWorker: true,
			test: LOADED,
			environ: [
				PROBE_NAMES.dotenv,
				PROBE_NAMES.dotenvTest,
				PROBE_NAMES.colon,
				PROBE_NAMES.digit,
				PROBE_NAMES.broker,
			],
		});
	}, 120_000);

	// A test's Worker made without `env` starts with the test's `process.env` as it is then, a name
	// the test set included, as a `node:worker_threads` Worker and a Bun Worker with options do
	// without the preload; one made with an `env` of its own gets that.
	it("starts a Worker made without `env` with the test's `process.env` as it is then", async () => {
		const root = makeTestRoot({ preload: true });
		fs.writeFileSync(
			path.join(root, "live-thread.ts"),
			[
				'import { parentPort } from "node:worker_threads";',
				"const reading = process.env.LIVE_PROBE ?? null;",
				"if (parentPort) parentPort.postMessage(reading); else postMessage(reading);",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(root, "live.test.ts"),
			[
				'import { it } from "bun:test";',
				'import { Worker as NodeWorker } from "node:worker_threads";',
				'it("reads the name the test set", async () => {',
				'	process.env.LIVE_PROBE = "written-in-test";',
				'	const thread = new URL("./live-thread.ts", import.meta.url);',
				"	const forms = {",
				"		bare: () => new Worker(thread.href),",
				'		module: () => new Worker(thread.href, { type: "module" }),',
				'		ownEnv: () => new Worker(thread.href, { env: { LIVE_PROBE: "given" } }),',
				"		node: () => new NodeWorker(thread),",
				"	};",
				"	const read = {};",
				"	for (const [form, make] of Object.entries(forms)) {",
				"		const worker = make();",
				"		read[form] = await new Promise((resolve, reject) => {",
				'			if (form === "node") {',
				'				worker.once("message", resolve);',
				'				worker.once("error", reject);',
				"			} else {",
				"				worker.onmessage = event => resolve(event.data);",
				"				worker.onerror = event => reject(new Error(event.message));",
				"			}",
				"		});",
				"		await worker.terminate();",
				"	}",
				'	console.log("LIVE " + JSON.stringify(read));',
				"}, 30_000);",
			].join("\n"),
		);
		const child = Bun.spawn([process.execPath, "test", "--no-env-file", "./live.test.ts"], {
			cwd: root,
			env: { ...process.env, LIVE_PROBE: undefined },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith("LIVE "));
		expect({ exitCode, read: line !== undefined }, stderr).toEqual({ exitCode: 0, read: true });
		expect(JSON.parse(line!.slice("LIVE ".length))).toEqual({
			bare: "written-in-test",
			module: "written-in-test",
			ownEnv: "given",
			node: "written-in-test",
		});
	}, 60_000);

	// Bun's own names for a test process stay: it writes them into `process.env` alone, where the
	// preload, which removes each name the test environment does not keep, would otherwise take them,
	// and a test reads them to tell which worker runs it. `--parallel` with one file runs it in the
	// coordinating process itself.
	it("keeps the names Bun sets for a test process (`NODE_ENV`, the worker ids)", async () => {
		const root = makeTestRoot({ preload: true });
		fs.writeFileSync(
			path.join(root, "ids.test.ts"),
			[
				'import { it } from "bun:test";',
				'it("reads Bun\'s own names", () => {',
				'	const names = ["NODE_ENV", "BUN_TEST_WORKER_ID", "JEST_WORKER_ID"];',
				'	console.log("IDS " + JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] ?? null]))));',
				"});",
			].join("\n"),
		);
		const child = Bun.spawn([process.execPath, "test", "--no-env-file", "--parallel=1", "./ids.test.ts"], {
			cwd: root,
			env: { ...process.env, NODE_ENV: undefined, BUN_TEST_WORKER_ID: undefined, JEST_WORKER_ID: undefined },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith("IDS "));
		expect({ exitCode, read: line !== undefined }, stderr).toEqual({ exitCode: 0, read: true });
		expect(JSON.parse(line!.slice("IDS ".length))).toEqual({
			NODE_ENV: "test",
			BUN_TEST_WORKER_ID: "1",
			JEST_WORKER_ID: "1",
		});
	}, 60_000);

	// Only the process Bun's test runner runs marks its threads: a Bun program that names the
	// preload as its own still reads its project's `.env`.
	it("marks no thread of a Bun program that only preloads it", () => {
		const root = makeTestRoot({ preload: false });
		const source = [
			'const { isBunTestRunnerThread } = await import("@oh-my-pi/pi-utils/test-runtime");',
			'await import("@oh-my-pi/pi-utils/env");',
			`process.stdout.write(JSON.stringify({ thread: isBunTestRunnerThread(), dotenv: process.env.${PROBE_NAMES.dotenv} ?? null }));`,
		].join("\n");
		const run = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				"--preload",
				path.join(REPO_ROOT, "scripts", "test-preload.ts"),
				"-e",
				source,
			],
			{ cwd: root, env: { ...process.env, [PROBE_NAMES.dotenv]: undefined }, stdout: "pipe", stderr: "pipe" },
		);
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		expect(JSON.parse(run.stdout.toString())).toEqual({ thread: false, dotenv: LOADED.dotenv });
	}, 30_000);

	// `--no-env-file` alone keeps Bun from loading the root's `.env` files into the test and into a
	// Worker started with no options: the same root without the preload, where the control above
	// reads them. The shell's name stays, as nothing removes it there.
	it("loads nothing from the root's `.env` files with `--no-env-file`, the preload aside", async () => {
		const readings = await readTestRoot(makeTestRoot({ preload: false, bunLoadsDotenv: true }), "no-env-file");
		const shellOnly = { ...NONE, broker: LOADED.broker };
		expect({ test: readings.bun, thread: readings.threads.bare.bun }).toEqual({ test: shellOnly, thread: shellOnly });
	}, 60_000);

	// `[env] file = false` in the root's bunfig.toml: a bare `bun test` loads no `.env` into the test,
	// nor `bun test --parallel` into the environment of each process it starts, nor does a Bun
	// program started there. A file a command names with `--env-file` still loads, in each.
	it("loads no `.env` by itself in the root, and loads a file a command names", async () => {
		const root = makeTestRoot({ preload: true });
		const source = [
			'import { it } from "bun:test";',
			`const { namesOutsideProcessEnvironment } = await import(${JSON.stringify(PROCESS_ENVIRONMENT)});`,
			'it("reads the root\'s .env", () => {',
			`	const name = ${JSON.stringify(PROBE_NAMES.dotenv)};`,
			"	const environ = namesOutsideProcessEnvironment({ [name]: '' }).length === 0;",
			'	console.log("ENV " + JSON.stringify({ value: process.env[name] ?? null, environ }));',
			"});",
		].join("\n");
		fs.writeFileSync(path.join(root, "env-a.test.ts"), source);
		fs.writeFileSync(path.join(root, "env-b.test.ts"), source);
		const env = { ...process.env, [PROBE_NAMES.dotenv]: undefined };
		const run = (argv: string[]) => {
			const result = Bun.spawnSync([process.execPath, ...argv], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
			const out = `${result.stdout}\n${result.stderr}`;
			expect(result.exitCode, out).toBe(0);
			return out
				.split("\n")
				.filter(line => line.startsWith("ENV ") || line.startsWith("PROGRAM "))
				.map(line => JSON.parse(line.slice(line.indexOf(" ") + 1)));
		};
		const program = ["-e", `console.log("PROGRAM " + JSON.stringify(process.env.${PROBE_NAMES.dotenv} ?? null))`];
		const both = ["./env-a.test.ts", "./env-b.test.ts"];
		const value = LOADED.dotenv;
		expect({
			serial: run(["test", "./env-a.test.ts"]),
			parallel: run(["test", "--parallel=2", ...both]),
			program: run(program),
			namedSerial: run(["test", "--env-file=.env", "./env-a.test.ts"]),
			namedParallel: run(["test", "--parallel=2", "--env-file=.env", ...both]),
			namedProgram: run(["--env-file=.env", ...program]),
		}).toEqual({
			serial: [{ value: null, environ: false }],
			parallel: [
				{ value: null, environ: false },
				{ value: null, environ: false },
			],
			program: [null],
			namedSerial: [{ value, environ: false }],
			namedParallel: [
				{ value, environ: true },
				{ value, environ: true },
			],
			namedProgram: [value],
		});
	}, 60_000);
});

describe("a runner that starts test children", () => {
	// `scripts/ci-test-ts.ts` and `scripts/run-rs-task.ts` are no `bun test`, so no preload runs in
	// them. In this repository Bun loads no `.env` into them (`[env] file = false`), but a runner
	// started from another directory loads that directory's, so each drops what Bun loaded by itself
	// before it reads its environment: a developer's `.env` decides nothing it does and reaches no
	// child, which cannot tell a name it was given from one its runner meant it to have. A file the
	// launch names with `--env-file` stays. scripts/run-rs-task.test.ts shows it for that runner.
	it("drops the names Bun loaded into it from a `.env`, and keeps every name it was started with", () => {
		const root = makeTestRoot({ preload: false, bunLoadsDotenv: true });
		const source = [
			`const { dropLoadedDotenv } = await import(${JSON.stringify(path.join(REPO_ROOT, "scripts", "process-environment.ts"))});`,
			`const loaded = ${READ_NAMES};`,
			"dropLoadedDotenv();",
			`const kept = ${READ_NAMES};`,
			"process.stdout.write(JSON.stringify({ loaded, kept }));",
		].join("\n");
		const run = Bun.spawnSync([process.execPath, "-e", source], {
			cwd: root,
			env: {
				...process.env,
				...Object.fromEntries(Object.values(PROBE_NAMES).map(name => [name, undefined])),
				[PROBE_NAMES.broker]: LOADED.broker ?? undefined,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		// The child has this test's `NODE_ENV` (`test`), so Bun loads `.env.test` into it too.
		expect(JSON.parse(run.stdout.toString())).toEqual({ loaded: LOADED, kept: { ...NONE, broker: LOADED.broker } });
		// Named with `--env-file`, the file loads as asked, and nothing is dropped.
		const named = Bun.spawnSync([process.execPath, "--env-file=.env", "-e", source], {
			cwd: root,
			env: { ...process.env, ...Object.fromEntries(Object.values(PROBE_NAMES).map(name => [name, undefined])) },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(named.exitCode, named.stderr.toString()).toBe(0);
		const fromFile = { ...NONE, dotenv: LOADED.dotenv, colon: LOADED.colon, digit: LOADED.digit };
		expect(JSON.parse(named.stdout.toString())).toEqual({ loaded: fromFile, kept: fromFile });
	}, 30_000);

	it("lets a `.env` in the directory `scripts/ci-test-ts.ts` starts in decide none of its commands", () => {
		// `OMP_TEST_SHARD` picks the commands the runner starts; set at launch it decides them.
		const all = runnerCommands("all", { noEnvFile: true });
		const sharded = runnerCommands("all", { noEnvFile: true, env: { OMP_TEST_SHARD: "1/1000" } });
		expect(sharded.length).toBeGreaterThan(0);
		expect(sharded.length).toBeLessThan(all.length);
		// Written in a `.env` of the directory the runner starts in, without `--no-env-file`, it
		// decides nothing, though Bun loads it there.
		const root = createTestChildDir();
		fs.writeFileSync(path.join(root, ".env"), "OMP_TEST_SHARD=1/1000\n");
		const read = Bun.spawnSync([process.execPath, "-e", "process.stdout.write(process.env.OMP_TEST_SHARD ?? '')"], {
			cwd: root,
			env: { ...process.env, OMP_TEST_SHARD: undefined },
			stdout: "pipe",
		});
		expect(read.stdout.toString()).toBe("1/1000");
		expect(runnerCommands("all", { cwd: root })).toEqual(all);
		// Named with `--env-file`, the same file decides, as the launch does.
		expect(runnerCommands("all", { cwd: root, bunArgs: ["--env-file=.env"] })).toEqual(sharded);
	}, 60_000);
});

/** A test command `scripts/ci-test-ts.ts` would start, as its dry run prints it. */
interface RunnerCommand {
	/** The directory the command starts in, from the repository's root. */
	cwd: string;
	command: string[];
}

/**
 * The test commands `scripts/ci-test-ts.ts <mode>` would start, each with its directory, from its dry
 * run: started with `--no-env-file` in a directory of its own unless `cwd` names one, with this
 * process's environment and `env`, and no `OMP_TEST_SHARD` unless `env` sets it.
 */
function runnerCommands(
	mode: string,
	options: { cwd?: string; noEnvFile?: boolean; env?: Record<string, string>; bunArgs?: string[] } = {
		noEnvFile: true,
	},
): RunnerCommand[] {
	const flags = [...(options.noEnvFile ? ["--no-env-file"] : []), ...(options.bunArgs ?? [])];
	const run = Bun.spawnSync(
		[process.execPath, ...flags, path.join(REPO_ROOT, "scripts", "ci-test-ts.ts"), mode, "--dry-run"],
		{
			cwd: options.cwd ?? createTestChildDir(),
			env: { ...process.env, OMP_TEST_SHARD: undefined, ...options.env },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	expect(run.exitCode, run.stderr.toString()).toBe(0);
	return run.stdout
		.toString()
		.split("\n")
		.filter(line => line.startsWith("dry-run: "))
		.map(line => JSON.parse(line.slice("dry-run: ".length)));
}

/**
 * The simple commands of a shell script, each as its words with the quotes taken off: split at
 * `&&`, `||`, `;`, `|`, `&`, parentheses and line ends outside quotes. A `#` that starts a word
 * outside quotes starts a comment. A substitution (`$(...)`, backquotes, `<(...)`) stays inside its
 * word, and the commands inside it are read as commands too. A redirection (`>f`, `> f`, `2>&1`,
 * `&>f`, `<f`, `N<&M`, ...) is no word of its command, and neither is its target. A here-document's
 * body, and a here-string, is data: read as commands where it feeds a shell that reads its
 * commands there ({@link shellInput}), and for the substitutions an unquoted delimiter runs. The
 * script a shell's `-c` names is read as commands.
 */
function shellCommands(script: string): string[][] {
	const commands: string[][] = [];
	let words: string[] = [];
	let word = "";
	let inWord = false;
	// Whether a quote or a backslash wrote part of the word: a delimiter so written expands nothing
	// in its here-document, and digits so written name no descriptor.
	let quoted = false;
	// What the next word is after a redirection: its target, a here-document's delimiter (`<<`, or
	// `<<-`, which takes the tabs off each line), or a here-string (`<<<`).
	let target: "file" | "<<" | "<<-" | "<<<" | undefined;
	// The here-documents the line opened, whose bodies follow it, each with the words of its command.
	const documents: { delimiter: string; quoted: boolean; tabs: boolean; words: string[] }[] = [];
	// The here-strings of the command.
	let strings: string[] = [];
	const endWord = () => {
		if (!inWord) return;
		if (target === "<<" || target === "<<-")
			documents.push({ delimiter: word, quoted, tabs: target === "<<-", words });
		else if (target === "<<<") strings.push(word);
		else if (target === undefined) words.push(word);
		target = undefined;
		word = "";
		inWord = false;
		quoted = false;
	};
	const endCommand = () => {
		endWord();
		target = undefined;
		if (words.length > 0) {
			commands.push(words);
			const input = shellInput(words);
			if (typeof input === "object") commands.push(...shellCommands(input.script));
			if (input === "stdin") for (const text of strings) commands.push(...shellCommands(text));
		}
		words = [];
		strings = [];
	};
	// Reads the bodies of the here-documents the line that ends at `lineEnd` opened; returns the end
	// of the last line read.
	const readDocuments = (lineEnd: number): number => {
		let end = lineEnd;
		for (const document of documents.splice(0)) {
			const body: string[] = [];
			while (end < script.length) {
				const next = script.indexOf("\n", end + 1);
				const written = script.slice(end + 1, next < 0 ? script.length : next);
				end = next < 0 ? script.length : next;
				const line = document.tabs ? written.replace(/^\t+/, "") : written;
				if (line === document.delimiter) break;
				body.push(line);
			}
			const text = body.join("\n");
			if (shellInput(document.words) === "stdin") commands.push(...shellCommands(text));
			else if (!document.quoted) commands.push(...substitutionCommands(text));
		}
		return end;
	};
	for (let at = 0; at < script.length; at++) {
		const char = script[at]!;
		if (char === "\\") {
			if (script[at + 1] !== "\n") {
				word += script[at + 1] ?? "";
				inWord = true;
				quoted = true;
			}
			at++;
		} else if (char === "'") {
			const close = script.indexOf("'", at + 1);
			word += script.slice(at + 1, close < 0 ? script.length : close);
			inWord = true;
			quoted = true;
			at = close < 0 ? script.length : close;
		} else if (char === '"') {
			let close = at + 1;
			for (; close < script.length && script[close] !== '"'; close++) {
				if (script[close] === "\\" && '"\\$`'.includes(script[close + 1] ?? "")) {
					close++;
				} else if (script[close] === "$" && script[close + 1] === "(") {
					// A substitution in quotes runs its commands as one outside them does (`out="$(bun test x)"`).
					const end = bracketEnd(script, close + 2);
					commands.push(...shellCommands(script.slice(close + 2, end - 1)));
					word += script.slice(close, end);
					close = end - 1;
					continue;
				} else if (script[close] === "`") {
					const end = backquoteEnd(script, close);
					commands.push(...shellCommands(backquoted(script.slice(close + 1, end))));
					word += script.slice(close, end + 1);
					close = end;
					continue;
				}
				word += script[close];
			}
			inWord = true;
			quoted = true;
			at = close;
		} else if ((char === "$" || char === "<" || char === ">") && script[at + 1] === "(") {
			// The word keeps the substitution (`$(...)`, or a process's, `<(...)`); the commands inside
			// it are read as commands too.
			const close = bracketEnd(script, at + 2);
			commands.push(...shellCommands(script.slice(at + 2, close - 1)));
			word += script.slice(at, close);
			inWord = true;
			at = close - 1;
		} else if (char === "`") {
			const close = backquoteEnd(script, at);
			commands.push(...shellCommands(backquoted(script.slice(at + 1, close))));
			word += script.slice(at, close + 1);
			inWord = true;
			at = close;
		} else if (char === "#" && !inWord) {
			const lineEnd = script.indexOf("\n", at);
			at = (lineEnd < 0 ? script.length : lineEnd) - 1;
		} else if (char === " " || char === "\t") {
			endWord();
		} else if (char === ">" || char === "<" || (char === "&" && script[at + 1] === ">")) {
			// A redirection. Digits just before it name its descriptor (`2>&1`), no word of the command.
			if (inWord && !quoted && /^\d+$/.test(word)) {
				word = "";
				inWord = false;
			} else {
				endWord();
			}
			const operator = /^(?:<<<|<<-|<<|&>>|&>|>>|>&|>\||<&|<>|>|<)/.exec(script.slice(at, at + 3))![0];
			target = operator === "<<<" || operator === "<<-" || operator === "<<" ? operator : "file";
			at += operator.length - 1;
		} else if ("\n;&|()".includes(char)) {
			endCommand();
			if (char === "\n") at = readDocuments(at);
		} else {
			word += char;
			inWord = true;
		}
	}
	endCommand();
	return commands;
}

/** The index of the backquote that closes the command substitution whose backquote is at `start`. */
function backquoteEnd(text: string, start: number): number {
	for (let at = start + 1; at < text.length; at++) {
		if (text[at] === "\\") at++;
		else if (text[at] === "`") return at;
	}
	return text.length;
}

/** The commands of a backquoted substitution, from what is written between its backquotes: `\\`, `` \` `` and `\$` stand for the character. */
function backquoted(text: string): string {
	return text.replace(/\\([\\`$])/g, "$1");
}

/** The commands of each substitution (`$(...)`, backquotes) in `text`, data a shell expands (an unquoted here-document's body). */
function substitutionCommands(text: string): string[][] {
	const commands: string[][] = [];
	for (let at = 0; at < text.length; at++) {
		if (text[at] === "\\") {
			at++;
		} else if (text.startsWith("$(", at)) {
			const close = bracketEnd(text, at + 2);
			commands.push(...shellCommands(text.slice(at + 2, close - 1)));
			at = close - 1;
		} else if (text[at] === "`") {
			const close = backquoteEnd(text, at);
			commands.push(...shellCommands(backquoted(text.slice(at + 1, close))));
			at = close;
		}
	}
	return commands;
}

/** Whether `word` names Bun: this one, `bun` by name or path, or a shell variable named `bun`. */
function isBun(word: string): boolean {
	return word === process.execPath || /^bun(?:\.exe)?$/.test(path.basename(word)) || /^\$\{?bun\}?$/.test(word);
}

/** Commands that run the command after their own options and operands: `env`, `timeout` and the like. */
const WRAPPERS = new Set(["env", "exec", "command", "timeout", "nice", "nohup", "time"]);

/** The shell's words that start a command before its own words: `if bun test …`, `then bun test …`, `! bun test …`. */
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);

/** The shells whose `-c` names the script they run, and that read their commands from their standard input otherwise, where no script's file is named. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/**
 * Where a simple command's own command is: the index of its first word past the shell's keywords,
 * assignments, and wrappers with their options and operands, with the assignments before it; or
 * nothing where no word is left.
 */
function commandStart(words: string[]): { at: number; assignments: string[] } | undefined {
	let wrapped = false;
	let start = 0;
	const assignments: string[] = [];
	while (start < words.length && SHELL_KEYWORDS.has(words[start]!)) start++;
	for (let at = start; at < words.length; at++) {
		const word = words[at]!;
		if (isBun(word)) return { at, assignments };
		if (/^[A-Za-z_]\w*=/.test(word)) {
			assignments.push(word);
			continue;
		}
		if (WRAPPERS.has(path.basename(word))) {
			wrapped = true;
			continue;
		}
		// A wrapper's options and operands (`timeout -k 10 900`, `env -i`), and expansions among them.
		if (wrapped && (word.startsWith("-") || word.startsWith("$") || /^\d/.test(word))) continue;
		return { at, assignments };
	}
	return undefined;
}

/**
 * What the shell a simple command starts (past keywords, assignments and wrappers) runs: the
 * script its `-c` names (`bash -c`, `sh -ec`, `bash -o pipefail -c`), its standard input (`-s`, or
 * no script's file: `bash <<EOF`), or nothing of either (a script's file, or no shell). Options end
 * at the first operand, `--` or `-`; `-o`, `-O`, `--rcfile` and `--init-file` take the next word.
 */
function shellInput(words: string[]): { script: string } | "stdin" | undefined {
	const start = commandStart(words);
	if (start === undefined || !SHELLS.has(path.basename(words[start.at]!))) return undefined;
	let command = false;
	let stdin = false;
	let operand: string | undefined;
	for (let at = start.at + 1; at < words.length; at++) {
		const word = words[at]!;
		if (word === "--" || word === "-") {
			operand = words[at + 1];
			break;
		}
		if (word.startsWith("--")) {
			if (word === "--rcfile" || word === "--init-file") at++;
			continue;
		}
		if (/^[-+][A-Za-z]+$/.test(word)) {
			if (word.startsWith("-")) {
				command ||= word.includes("c");
				stdin ||= word.includes("s");
			}
			if (/[oO]/.test(word)) at++;
			continue;
		}
		operand = word;
		break;
	}
	if (command) return operand === undefined ? undefined : { script: operand };
	return stdin || operand === undefined ? "stdin" : undefined;
}

/**
 * The Bun a shell command starts, from its word naming Bun on (past keywords, assignments and
 * wrappers), or nothing; with the options an assignment of `BUN_OPTIONS` names just after that word,
 * where Bun reads them (Bun 1.4.5, measured: `BUN_OPTIONS=--env-file=.env bun test --no-env-file`
 * loads the file, and `BUN_OPTIONS=--no-env-file bun test` loads no `.env`).
 */
function bunInvocation(words: string[]): string[] | undefined {
	const start = commandStart(words);
	if (start === undefined || !isBun(words[start.at]!)) return undefined;
	const options = start.assignments.findLast(word => word.startsWith("BUN_OPTIONS="))?.slice("BUN_OPTIONS=".length);
	return [words[start.at]!, ...(options ?? "").split(/\s+/).filter(word => word !== ""), ...words.slice(start.at + 1)];
}

/** The runners of test children: started as a script, they must keep Bun's `.env` loading off too. */
const TEST_RUNNERS = /(?:^|\/)scripts\/(?:ci-test-ts|run-rs-task)\.ts$/;

/**
 * Bun's own options that take the next word as their value, whatever it is: measured on Bun 1.4.5,
 * `bun test <option> --no-env-file` loads the `.env` or refuses `--no-env-file` as the option's
 * value. Those measured to read the flag there (`--parallel`, `--bail`, `--changed`, `--config`,
 * `-c` and the like) take none: `--config` takes its value after `=` alone.
 */
const BUN_VALUE_OPTIONS = new Set([
	// `bun test`'s own.
	"-t",
	"--test-name-pattern",
	"--timeout",
	"--rerun-each",
	"--retry",
	"--seed",
	"--coverage-reporter",
	"--coverage-dir",
	"--reporter",
	"--reporter-outfile",
	"--max-concurrency",
	"--path-ignore-patterns",
	"--parallel-delay",
	"--shard",
	"--timings",
	// Bun's.
	"--cwd",
	"--preload",
	"-r",
	"--require",
	"--import",
	"--define",
	"-d",
	"--loader",
	"-l",
	"--tsconfig-override",
	"--conditions",
	"--title",
	"--port",
	"--install",
	"--fetch-preconnect",
	"--dns-result-order",
	"--user-agent",
	"--max-http-header-size",
	"--unhandled-rejections",
	"--console-depth",
	"--jsx-factory",
	"--jsx-fragment",
	"--jsx-import-source",
	"--jsx-runtime",
	"--main-fields",
	"--extension-order",
	"--cpu-prof-dir",
	"--cpu-prof-name",
	"--heap-prof-dir",
	"--heap-prof-name",
	"-e",
	"--eval",
	"-p",
	"--print",
]);

/**
 * Bun's own options that take the next word as their value unless it is an option: measured on Bun
 * 1.4.5, `bun --env-file a.env test` and `bun --elide-lines 3 test` run a script named `test`, and
 * `bun test --env-file --no-env-file` reads the flag.
 */
const BUN_WORD_VALUE_OPTIONS = new Set(["--env-file", "--elide-lines", "--filter", "-F"]);

/**
 * What the Bun command `argv` (from the word naming Bun on) launches: a test (`bun test`), a runner
 * of test children (its script, directly or by `bun run`), or nothing of either; with Bun's own
 * options (not their values) before `--`, and before a runner's script, where Bun reads them.
 * Bun's command is its first word that is no option, whatever option comes before it (Bun 1.4.5,
 * measured: `bun --cwd dir test` runs the `test` script of dir's package.json, which is read on its
 * own; `bun --cwd=dir test` runs dir's tests).
 */
function bunLaunch(argv: readonly string[]): { kind: "test" | "runner"; read: string[] } | undefined {
	const words = argv.slice(1);
	const terminator = words.indexOf("--");
	const options = terminator < 0 ? words : words.slice(0, terminator);
	const command = options.find(word => !word.startsWith("-"));
	const flags: { at: number; word: string }[] = [];
	const operands: number[] = [];
	for (let at = 0; at < options.length; at++) {
		const word = options[at]!;
		if (!word.startsWith("-")) {
			operands.push(at);
			continue;
		}
		flags.push({ at, word });
		const next = options[at + 1];
		if (
			BUN_VALUE_OPTIONS.has(word) ||
			(BUN_WORD_VALUE_OPTIONS.has(word) && next !== undefined && !next.startsWith("-"))
		) {
			at++;
		}
	}
	if (command === "test") return { kind: "test", read: flags.map(flag => flag.word) };
	const script = command === "run" ? operands[1] : operands[0];
	if (script !== undefined && TEST_RUNNERS.test(options[script]!)) {
		return { kind: "runner", read: flags.filter(flag => flag.at < script).map(flag => flag.word) };
	}
	return undefined;
}

/**
 * Why the Bun command `argv` breaks the rule for a launch of a test or of a runner of test children,
 * or nothing when it keeps it or is no such launch: Bun's own `--no-env-file` must be among the words
 * Bun reads ({@link bunLaunch}), and no `--env-file` may name a file there.
 */
function launchFault(argv: readonly string[]): string | undefined {
	const launch = bunLaunch(argv);
	if (launch === undefined) return undefined;
	if (launch.read.some(word => word === "--env-file" || word.startsWith("--env-file="))) return "names an --env-file";
	return launch.read.includes("--no-env-file") ? undefined : "no --no-env-file where Bun reads it";
}

/** Each Bun launch of a shell script that breaks the rule ({@link launchFault}), as `fault: command`, and the count of launches read. */
function scriptLaunchFaults(script: string): { faults: string[]; launches: number } {
	const faults: string[] = [];
	let launches = 0;
	for (const command of shellCommands(script)) {
		const bun = bunInvocation(command);
		if (bun === undefined || bunLaunch(bun) === undefined) continue;
		launches++;
		const fault = launchFault(bun);
		if (fault !== undefined) faults.push(`${fault}: ${command.join(" ")}`);
	}
	return { faults, launches };
}

/** A node of the syntax tree `@babel/parser` makes, as far as the readers here look into one. */
interface SyntaxNode {
	type: string;
	start: number;
	end: number;
	loc: { start: { line: number } };
	[key: string]: unknown;
}

/** Whether `value` is a node of a syntax tree. */
function isSyntaxNode(value: unknown): value is SyntaxNode {
	return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

/** The node under `key` of `node`, if it holds one there. */
function child(node: SyntaxNode | undefined, key: string): SyntaxNode | undefined {
	const value = node?.[key];
	return isSyntaxNode(value) ? value : undefined;
}

/** The nodes of the list under `key` of `node`, a hole as `undefined`. */
function children(node: SyntaxNode | undefined, key: string): (SyntaxNode | undefined)[] {
	const value = node?.[key];
	return Array.isArray(value) ? value.map(item => (isSyntaxNode(item) ? item : undefined)) : [];
}

/** The name of an identifier, or nothing for any other node. */
function nameOf(node: SyntaxNode | undefined): string | undefined {
	return node?.type === "Identifier" && typeof node.name === "string" ? node.name : undefined;
}

/** The TypeScript around a value that changes nothing of it: `x as T`, `x satisfies T`, `x!`, `<T>x`. */
const TYPE_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

/** `node` without the {@link TYPE_WRAPPERS} around it. */
function bare(node: SyntaxNode | undefined): SyntaxNode | undefined {
	let value = node;
	while (value !== undefined && TYPE_WRAPPERS.has(value.type)) value = child(value, "expression");
	return value;
}

/** The text of a template's part between its `${...}`: as written (`raw`), or as the string holds it (`cooked`). */
function quasiText(quasi: SyntaxNode | undefined, form: "raw" | "cooked"): string | undefined {
	const value = quasi?.value;
	if (typeof value !== "object" || value === null || !("raw" in value) || !("cooked" in value)) return undefined;
	const text = form === "raw" ? value.raw : value.cooked;
	return typeof text === "string" ? text : undefined;
}

/** The value of a string literal, or of a template with no `${...}`; nothing for any other node. */
function stringValue(node: SyntaxNode | undefined): string | undefined {
	const value = bare(node);
	if (value?.type === "StringLiteral" && typeof value.value === "string") return value.value;
	if (value?.type === "TemplateLiteral" && children(value, "expressions").length === 0) {
		return quasiText(children(value, "quasis")[0], "cooked");
	}
	return undefined;
}

/**
 * Whether `node` (an argv's element, a call's argument, or a template's `${...}`) is Bun:
 * `process.execPath`, a string {@link isBun} accepts (`"bun"`, `"/usr/local/bin/bun"`), or one of
 * `names`, the constants of the file that name one of those (`const bun = process.execPath`).
 */
function isBunElement(node: SyntaxNode | undefined, names: ReadonlySet<string>): boolean {
	const value = bare(node);
	const name = nameOf(value);
	if (name !== undefined) return names.has(name);
	if (value?.type === "MemberExpression") {
		const property = child(value, "property");
		const key = value.computed ? stringValue(property) : nameOf(property);
		return nameOf(child(value, "object")) === "process" && key === "execPath";
	}
	const text = stringValue(value);
	return text !== undefined && isBun(text);
}

/**
 * The script a template writes, as a shell reads it: each `${...}` as `bun` where it is Bun, and
 * otherwise as one word `<expr>` (quoted, so that the shell reads no redirection in it), which Bun
 * would read as an operand, so a flag it may hold is not counted. A Bun Shell reads the template
 * as written (`raw`); a call hands a shell the string's value (`cooked`).
 */
function templateScript(node: SyntaxNode, names: ReadonlySet<string>, form: "raw" | "cooked"): string {
	const expressions = children(node, "expressions");
	return children(node, "quasis")
		.map((quasi, index) => {
			const expression =
				index < expressions.length ? (isBunElement(expressions[index], names) ? "bun" : "'<expr>'") : "";
			return (quasiText(quasi, form) ?? "") + expression;
		})
		.join("");
}

/** Whether a tagged template's tag is a Bun Shell: `$` or `Bun.$`, or a call on one that returns it (`$.cwd(dir)`, `$.nothrow()`). */
function isShellTag(node: SyntaxNode | undefined): boolean {
	const tag = bare(node);
	if (tag?.type === "MemberExpression") {
		return !tag.computed && nameOf(child(tag, "object")) === "Bun" && nameOf(child(tag, "property")) === "$";
	}
	if (tag?.type === "CallExpression") {
		const callee = child(tag, "callee");
		return callee?.type === "MemberExpression" && isShellTag(child(callee, "object"));
	}
	return nameOf(tag) === "$";
}

/** The name of the function a call calls: `f`, of `f(...)` and of `x.f(...)`. */
function calleeName(call: SyntaxNode): string | undefined {
	const callee = bare(child(call, "callee"));
	if (callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression") {
		return callee.computed ? undefined : nameOf(child(callee, "property"));
	}
	return nameOf(callee);
}

/** Whether a call's options run its command in a shell: an object among its arguments whose `shell` is `true` or a shell's path. */
function runsInShell(args: (SyntaxNode | undefined)[]): boolean {
	for (const argument of args) {
		const options = bare(argument);
		if (options?.type !== "ObjectExpression") continue;
		for (const property of children(options, "properties")) {
			if (property?.type !== "ObjectProperty") continue;
			const key = child(property, "key");
			if ((property.computed ? stringValue(key) : (nameOf(key) ?? stringValue(key))) !== "shell") continue;
			const value = bare(child(property, "value"));
			if (value?.type === "BooleanLiteral" ? value.value === true : Boolean(stringValue(value))) return true;
		}
	}
	return false;
}

/** The syntax `@babel/parser` reads a source in, by its extension: TypeScript (with JSX in a `.tsx`), or JavaScript with JSX. */
function sourcePlugins(file: string): ParserPlugin[] {
	const extension = path.extname(file);
	if (extension === ".tsx") return ["typescript", "jsx"];
	return [".ts", ".mts", ".cts"].includes(extension) ? ["typescript"] : ["jsx"];
}

/** Calls `visit` with each node of the tree `value` holds, a node before the nodes it holds. */
function visitNodes(value: unknown, visit: (node: SyntaxNode) => void): void {
	if (Array.isArray(value)) {
		for (const item of value) visitNodes(item, visit);
	} else if (isSyntaxNode(value)) {
		visit(value);
		for (const key in value) {
			if (key !== "loc" && key !== "extra" && key !== "comments" && key !== "errors") visitNodes(value[key], visit);
		}
	}
}

/** The nodes a launch may be written as: an array (an argv), a call, and a tagged template (a Bun Shell). */
const LAUNCH_SITES = new Set([
	"ArrayExpression",
	"CallExpression",
	"OptionalCallExpression",
	"NewExpression",
	"TaggedTemplateExpression",
]);

/**
 * What a source holds wherever it names Bun in a form the readers take as Bun: `process.execPath`,
 * or a word {@link isBun} accepts (`bun`, a path to it, `bun.exe`, `$bun`), in a string, in a script
 * or in the constant that names it; `bun:` starts a module's name (`bun:test`), no word of a
 * command. A source without it launches no Bun the readers could see, and is not parsed: most test
 * sources name only `bun:test`, and parsing every one would take most of this test's time.
 */
const BUN_MENTION = /execPath|\bbun\b(?!:)/;

/**
 * Launches a source names on purpose without the flag, as `file: elements` (the argv's, as written,
 * joined by `, `): the census's probe measures what Bun's own loading puts in a test, with and
 * without the flag (`flags` holds it or not).
 */
const SOURCE_LAUNCHES_WITHOUT_THE_FLAG = new Set([
	'scripts/test-child-dir.test.ts: process.execPath, "test", ...flags, ...files',
]);

/**
 * Each launch of a test, or of a runner of test children, that `text` (the source of `file`) writes
 * and that breaks the rule, and the count read, from the syntax tree `@babel/parser` makes of it
 * (a source it cannot read even past its errors is a fault, not passed over). A launch is an argv:
 * an array that begins with Bun ({@link isBunElement}), a wrapper or a shell
 * (`["bash", "-c", script]`), or a call's first argument naming one of those and its second, an
 * array (`execFileSync`, `spawn`, any call so written); or a script a shell runs: a Bun Shell
 * template (`$`, `Bun.$`, `$.cwd(dir)`), the string or template `exec` and `execSync` take, or
 * the command of a call whose options say `shell: true`. A string, a template no shell runs, a
 * regular expression and a comment are data, and no launch.
 */
function sourceLaunchFaults(file: string, text: string): { faults: string[]; launches: number } {
	const relative = path.relative(REPO_ROOT, file);
	if (!BUN_MENTION.test(text)) return { faults: [], launches: 0 };
	let tree: unknown;
	try {
		tree = parse(text, {
			sourceType: "module",
			errorRecovery: true,
			attachComment: false,
			allowReturnOutsideFunction: true,
			plugins: sourcePlugins(file),
		});
	} catch (error) {
		return {
			faults: [`${relative}: does not parse: ${error instanceof Error ? error.message : error}`],
			launches: 0,
		};
	}
	const declarators: SyntaxNode[] = [];
	const sites: SyntaxNode[] = [];
	visitNodes(tree, node => {
		if (node.type === "VariableDeclarator") declarators.push(node);
		else if (LAUNCH_SITES.has(node.type)) sites.push(node);
	});
	// The constants that name Bun, in the order the file declares them.
	const names = new Set<string>();
	for (const declarator of declarators) {
		const name = nameOf(child(declarator, "id"));
		if (name !== undefined && isBunElement(child(declarator, "init"), names)) names.add(name);
	}
	const found: { index: number; fault: string }[] = [];
	let launches = 0;
	const where = (node: SyntaxNode) => `${relative}:${node.loc.start.line}`;
	// The word a value writes into a command: a string as its value, Bun as `bun`, any other as `other`.
	const wordOf = (node: SyntaxNode, other: string) => stringValue(node) ?? (isBunElement(node, names) ? "bun" : other);
	// The command a call hands a shell: a string, or a template.
	const commandOf = (node: SyntaxNode | undefined) => {
		const value = bare(node);
		return value?.type === "TemplateLiteral" ? templateScript(value, names, "cooked") : stringValue(value);
	};
	// Whether an argv whose first element is `node` may launch Bun: it is Bun, a wrapper or a shell.
	const startsArgv = (node: SyntaxNode | undefined) => {
		const value = stringValue(node);
		const name = value === undefined ? "" : path.basename(value);
		return isBunElement(node, names) || WRAPPERS.has(name) || SHELLS.has(name);
	};
	const readScript = (site: SyntaxNode, script: string) => {
		const read = scriptLaunchFaults(script);
		launches += read.launches;
		for (const fault of read.faults) found.push({ index: site.start, fault: `${where(site)}: ${fault}` });
	};
	// An argv: Bun's (past wrappers and assignments, as a shell command), or a shell's whose `-c` names a script.
	const readArgv = (site: SyntaxNode, elements: SyntaxNode[]) => {
		const words = elements.map(element => wordOf(element, "<expr>"));
		const bun = bunInvocation(words);
		if (bun === undefined || bunLaunch(bun) === undefined) {
			const input = shellInput(words);
			if (typeof input === "object") readScript(site, input.script);
			return;
		}
		launches++;
		const argv = elements.map(element => text.slice(element.start, element.end).replace(/\s+/g, " ")).join(", ");
		const fault = launchFault(bun);
		if (fault !== undefined && !SOURCE_LAUNCHES_WITHOUT_THE_FLAG.has(`${relative}: ${argv}`)) {
			found.push({ index: site.start, fault: `${where(site)}: ${fault}: [${argv}]` });
		}
	};
	for (const site of sites) {
		if (site.type === "ArrayExpression") {
			const elements = children(site, "elements").filter(element => element !== undefined);
			if (startsArgv(elements[0])) readArgv(site, elements);
			continue;
		}
		if (site.type === "TaggedTemplateExpression") {
			const quasi = child(site, "quasi");
			if (quasi !== undefined && isShellTag(child(site, "tag")))
				readScript(site, templateScript(quasi, names, "raw"));
			continue;
		}
		const [first, second] = children(site, "arguments");
		const list = bare(second);
		const listed =
			list?.type === "ArrayExpression" ? children(list, "elements").filter(element => element !== undefined) : [];
		const name = calleeName(site);
		if (runsInShell(children(site, "arguments"))) {
			// `node:child_process` joins the command and its arguments with spaces, and a shell runs the line.
			const command = commandOf(first);
			if (command !== undefined)
				readScript(site, [command, ...listed.map(element => wordOf(element, "'<expr>'"))].join(" "));
		} else if (name === "exec" || name === "execSync") {
			const command = commandOf(first);
			if (command !== undefined) readScript(site, command);
		} else if (first !== undefined && list?.type === "ArrayExpression" && startsArgv(first)) {
			readArgv(site, [first, ...listed]);
		}
	}
	found.sort((a, b) => a.index - b.index);
	return { faults: found.map(({ fault }) => fault), launches };
}

/** The bunfig.toml of each test root: the repository's root, each package's, and robomp's web. */
function testRootConfigs(): string[] {
	return ["bunfig.toml", "packages/*/bunfig.toml", "python/*/*/bunfig.toml"]
		.flatMap(pattern => [...new Bun.Glob(pattern).scanSync({ cwd: REPO_ROOT })])
		.sort();
}

/** Every workspace manifest: the root's and each one the root's `workspaces` names (robomp's web among them). */
function manifests(): string[] {
	const root = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
		workspaces?: string[] | { packages?: string[] };
	};
	const patterns = Array.isArray(root.workspaces) ? root.workspaces : (root.workspaces?.packages ?? []);
	const found = patterns.flatMap(pattern => [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: REPO_ROOT })]);
	return ["package.json", ...found]
		.filter((file, index, all) => all.indexOf(file) === index && fs.existsSync(path.join(REPO_ROOT, file)))
		.sort();
}

interface WorkflowStep {
	run?: string;
}

interface Workflow {
	jobs?: Record<string, { steps?: WorkflowStep[] }>;
}

/** The `run` script of each step of `.github/workflows`, as `[file, script]`. */
function workflowScripts(): [string, string][] {
	const scripts: [string, string][] = [];
	for (const file of new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({ cwd: REPO_ROOT })) {
		const workflow = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")) as Workflow;
		for (const job of Object.values(workflow.jobs ?? {})) {
			for (const step of job.steps ?? []) if (typeof step.run === "string") scripts.push([file, step.run]);
		}
	}
	return scripts;
}

/**
 * The stand-ins a made-up source of the controls below writes for the launches it holds, and
 * `{{...}}` for a template's `${...}`, so that the census of this file does not find them here.
 */
const STAND_INS: Record<string, string> = {
	SPAWN: "Bun.spawn",
	EXEC: "process.execPath",
	BUN: '"bun"',
	OPTBUN: '"/opt/bun/bin/bun"',
	SHELL: "Bun.$",
	DOLLAR: "$",
	EXEC_FILE: "execFileSync",
	EXEC_SHELL: "execSync",
	CHILD: "childProcess.spawn",
};

/** The count of launches {@link sourceLaunchFaults} reads in a test source made of `lines` (with {@link STAND_INS}), and the `file:line` of each that breaks the rule. */
function madeUpSourceFaults(lines: string[]): { launches: number; faults: string[] } {
	const text = lines
		.join("\n")
		.replace(/\{\{(.*?)\}\}/g, (_, expression: string) => `\${${expression}}`)
		.replace(new RegExp(String.raw`\b(?:${Object.keys(STAND_INS).join("|")})\b`, "g"), name => STAND_INS[name]!);
	const read = sourceLaunchFaults(path.join(REPO_ROOT, "packages", "example", "test", "a.test.ts"), text);
	return { launches: read.launches, faults: read.faults.map(fault => fault.split(": ")[0]!) };
}

describe("the repository's launches of a test", () => {
	// Every launch of a `bun test`, and of a runner of test children, passes the flag, in whatever
	// directory it starts: the scripts of every workspace manifest, the commands
	// `scripts/ci-test-ts.ts` starts for CI (`all`) and for `bun run test` (`local`), the workflows'
	// steps, the Sami Checks scripts (`.github/sami-checks/*.sh`), and the launches the test sources
	// write (a test that runs itself, or a helper that runs one test alone). Each bunfig.toml turns
	// Bun's own loading off as well (below); the flag keeps it off where a Bun reads no bunfig.toml of ours.
	it("keep Bun's `.env` loading off", () => {
		const read = manifests();
		// Each test root's manifest is among those read, so no root's scripts go unchecked.
		expect(
			testRootConfigs()
				.map(config => path.join(path.dirname(config), "package.json"))
				.filter(manifest => !read.includes(manifest)),
		).toEqual([]);
		const scripts = read.flatMap(file => {
			const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")) as {
				scripts?: Record<string, string>;
			};
			return Object.entries(manifest.scripts ?? {}).map(([name, script]) => ({
				where: `${file} ${name}`,
				...scriptLaunchFaults(script),
			}));
		});
		const workflows = workflowScripts().map(([file, script]) => ({ where: file, ...scriptLaunchFaults(script) }));
		const samiChecks = [...new Bun.Glob(".github/sami-checks/*.sh").scanSync({ cwd: REPO_ROOT })]
			.sort()
			.map(file => ({ where: file, ...scriptLaunchFaults(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")) }));
		const sources = testSources().map(file => ({
			where: path.relative(REPO_ROOT, file),
			...sourceLaunchFaults(file, fs.readFileSync(file, "utf8")),
		}));
		const runner = ["all", "local"].flatMap(mode => runnerCommands(mode)).filter(({ command }) => isBun(command[0]!));
		// Empty lists would pass: each reader finds launches it is known to hold, in the root and in
		// a package, as the directories and scripts are read, not assumed.
		const count = (entries: { where: string; launches: number }[], where: string) =>
			entries.filter(entry => entry.where === where).reduce((sum, entry) => sum + entry.launches, 0);
		expect({
			rootTest: count(scripts, "package.json test"),
			rootScripts: count(scripts, "package.json test:scripts"),
			packageTest: count(scripts, "packages/utils/package.json test"),
			codingAgent: count(scripts, "packages/coding-agent/package.json test"),
			workflows: workflows.reduce((sum, entry) => sum + entry.launches, 0) > 0,
			samiChecksTs: count(samiChecks, ".github/sami-checks/ts.sh"),
			samiChecksSubagentMemory: count(samiChecks, ".github/sami-checks/subagent-memory.sh"),
			sourceHelper: count(sources, "packages/utils/test/helpers/tool-process.ts"),
			sourceCensus: count(sources, "scripts/test-child-dir.test.ts") > 1,
			runnerRoot: runner.some(({ cwd, command }) => cwd === "." && command.includes("./.omp/tests/tui.test.ts")),
			runnerPackage: runner.some(({ cwd }) => cwd.startsWith("packages/")),
		}).toEqual({
			rootTest: 1,
			rootScripts: 1,
			packageTest: 1,
			codingAgent: 1,
			workflows: true,
			samiChecksTs: 2,
			samiChecksSubagentMemory: 1,
			sourceHelper: 1,
			sourceCensus: true,
			runnerRoot: true,
			runnerPackage: true,
		});
		expect({
			scripts: scripts.flatMap(entry => entry.faults.map(fault => `${entry.where}: ${fault}`)),
			workflows: workflows.flatMap(entry => entry.faults.map(fault => `${entry.where}: ${fault}`)),
			samiChecks: samiChecks.flatMap(entry => entry.faults.map(fault => `${entry.where}: ${fault}`)),
			sources: sources.flatMap(entry => entry.faults),
			runner: runner.flatMap(({ cwd, command }) => {
				const fault = launchFault(command);
				return fault === undefined ? [] : [`${cwd}: ${fault}: ${command.join(" ")}`];
			}),
		}).toEqual({ scripts: [], workflows: [], samiChecks: [], sources: [], runner: [] });
	}, 60_000);

	// Each bunfig.toml of a test root names the repository's preload, and names it first: a preload
	// before it would import `node:worker_threads` with the module's own `Worker`, which the
	// repository's preload could then no longer replace for that import (see scripts/test-preload.ts).
	// Each turns Bun's own `.env` loading off for every command there (`[env] file = false`; Bun
	// 1.4.5 ignores `env` under `[test]`), the processes a `bun test --parallel` starts included.
	it("name the repository's preload first, and turn Bun's own `.env` loading off, in every test root's bunfig.toml", () => {
		const configs = testRootConfigs();
		expect(configs.length).toBeGreaterThan(5);
		const read = configs.map(file => {
			const config = Bun.TOML.parse(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")) as {
				env?: { file?: boolean } | boolean;
				test?: { preload?: string | string[] };
			};
			const named = [config.test?.preload ?? []].flat();
			return {
				file,
				first: named[0] === undefined ? null : path.resolve(REPO_ROOT, path.dirname(file), named[0]),
				count: named.length,
				dotenv: typeof config.env === "object" ? config.env.file : config.env,
			};
		});
		expect(read).toEqual(
			configs.map(file => ({
				file,
				first: path.join(REPO_ROOT, "scripts", "test-preload.ts"),
				count: 1,
				dotenv: false,
			})),
		);
	});

	// The controls for the readers above, on made-up text: a launch is found through quotes, a
	// substitution (quoted or not), a keyword, a wrapper, a `cd` and in a package; a flag in a
	// comment, in a quoted `#`, in another command, as an option's value or after `--` is no flag
	// (Bun reads none there: `bun test x -- --no-env-file` loads the `.env`), and a named
	// `--env-file` is refused. A planted script without the flag in a package fails.
	it("are read from the command, not from a label, a comment or another command", () => {
		const faults = (script: string) => scriptLaunchFaults(script).faults.length;
		expect(
			[
				"bun test --no-env-file scripts",
				"bun test ./a.test.ts --no-env-file",
				"cd packages/utils && bun test --no-env-file --parallel",
				"bun --no-env-file scripts/ci-test-ts.ts all",
				"bun --cwd=packages/utils test --no-env-file",
				'timeout -k 10 "$bound" env -i PATH=/usr/bin HOME="$home" "$bun" test --no-env-file x',
				"bun run check:ts",
				"bun install && bun x oxfmt",
				"echo bun test",
				"bun run test",
				"bun test ./a#b.test.ts --no-env-file",
				"bun --no-env-file run scripts/ci-test-ts.ts all",
				'out=$( (cd x && "$bun" test --no-env-file y) 2>&1)',
				"if bun test --no-env-file x; then :; fi",
				'out="$(bun test --no-env-file x)"',
				"bun test --bail --no-env-file x",
				"bun test --parallel --no-env-file x",
				"bun test --changed --no-env-file x",
				"bun test --config --no-env-file x",
				"bun test --filter --no-env-file x",
			].map(faults),
		).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
		expect(
			[
				"bun test scripts",
				"cd packages/utils && bun test --parallel",
				"bun test # --no-env-file",
				'echo "prefix # text" && bun test ./a.test.ts',
				'"/opt/bun/bin/bun" test ./a.test.ts',
				"bun test ./a.test.ts -- --no-env-file",
				"echo --no-env-file && bun test ./a.test.ts",
				"bun test --no-env-file --env-file=.env ./a.test.ts",
				"bun scripts/ci-test-ts.ts all --no-env-file",
				"bun ../../scripts/ci-test-ts.ts coding-agent-heavy --full",
				"(cd packages/x && bun test)",
				"FOO=1 bun test",
				"bun run scripts/ci-test-ts.ts all",
				'out=$( (cd x && "$bun" test y) 2>&1)',
				"if bun test x; then :; fi",
				"if true; then bun test x; fi",
				"! bun test x",
				'out="$(bun test x)"',
				"bun test -t --no-env-file x",
				"bun test --timeout --no-env-file x",
				"bun --cwd=packages/utils test",
			].map(faults),
		).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
		expect(scriptLaunchFaults("bun test --no-env-file a && bun test b").launches).toBe(2);
		expect(scriptLaunchFaults("bun run test && bun run check").launches).toBe(0);
		// Bun's command is its first word that is no option: this runs the package's `test` script,
		// which is read on its own.
		expect(scriptLaunchFaults("bun --cwd packages/utils test").launches).toBe(0);
		// The runner's argv: by any name for Bun, the flag before the script. Built by `argv`, not
		// written as arrays, so that the census of this file does not read them as launches of its own.
		const argv = (...words: string[]) => words;
		expect(launchFault(argv(process.execPath, "--no-env-file", "scripts/run-rs-task.ts", "test:rs"))).toBeUndefined();
		expect(launchFault(argv("bun", "scripts/run-rs-task.ts", "--no-env-file", "test:rs"))).toBeDefined();
		expect(launchFault(argv("/usr/local/bin/bun", "test", "x"))).toBeDefined();
		expect([process.execPath, "bun", "/usr/local/bin/bun", "bun.exe", "$bun", `\${bun}`].map(isBun)).toEqual([
			true,
			true,
			true,
			true,
			true,
			true,
		]);
		expect(["bunx", "/opt/bundle/bun-wrapper", "node", "$bunx"].map(isBun)).toEqual([false, false, false, false]);
		// Launches a source writes, with the stand-ins of {@link STAND_INS}.
		const source = madeUpSourceFaults;
		expect(
			source([
				'SPAWN([EXEC, "test", "--no-env-file", file], { cwd });',
				'SPAWN(\n\t[EXEC, "test", import.meta.path, "--test-name-pattern", name],\n\t{ cwd },\n);',
				'SPAWN({ cmd: [BUN, "test", "-t", name, fixture] });',
				'SPAWN([EXEC, "test", ...flags, file]);',
				'SPAWN([EXEC, "test", file, "--", "--no-env-file"]);',
				// An argv a call takes later.
				'const argv = [EXEC, "test", file];',
				'SPAWN([EXEC, "--no-env-file", "-e", script]);',
				'SPAWN([EXEC, "--no-env-file", "../../scripts/ci-test-ts.ts", "all"]);',
				'SPAWN([EXEC, "../../scripts/run-rs-task.ts", "test:rs"]);',
				'SPAWN([OPTBUN, "test", file]);',
				'SPAWN([OPTBUN, "test", "--no-env-file", file]);',
				"await SHELL`{{EXEC}} test {{file}}`.cwd(dir);",
				"await DOLLAR`{{EXEC}} test --no-env-file {{file}}`;",
				// A comment is no launch, and no word of one.
				'// SPAWN([EXEC, "test", file]);',
				'/* SPAWN([EXEC, "test", file]); */',
				'SPAWN([EXEC, "test", /* off */ "--no-env-file", file]);',
				// A value of `-t` is no flag.
				'SPAWN([EXEC, "test", "-t", "--no-env-file", file]);',
				// Slashes in a regular expression, a string or a template in a template start no
				// comment; a division is no regular expression, so the comment after it is one.
				'const slashes = /[//]/; SPAWN([EXEC, "test", file]);',
				'const url = "http://example.test/"; SPAWN([EXEC, "test", file]);',
				'const half = total / 2; // SPAWN([EXEC, "test", file]);',
				'const nested = `{{`http://example.test/`}}`; SPAWN([EXEC, "test", file]);',
			]),
		).toEqual({
			launches: 17,
			faults: [
				"packages/example/test/a.test.ts:3",
				"packages/example/test/a.test.ts:6",
				"packages/example/test/a.test.ts:7",
				"packages/example/test/a.test.ts:8",
				"packages/example/test/a.test.ts:9",
				"packages/example/test/a.test.ts:12",
				"packages/example/test/a.test.ts:13",
				"packages/example/test/a.test.ts:15",
				"packages/example/test/a.test.ts:20",
				"packages/example/test/a.test.ts:21",
				"packages/example/test/a.test.ts:22",
				"packages/example/test/a.test.ts:24",
			],
		});
	});

	// A launch is found where a shell's `-c` runs it, where a here-document or a here-string feeds
	// it to a shell that reads its commands there, in a substitution (`$(...)`, backquotes) an
	// unquoted here-document runs, past redirections (before, between and after its words: a
	// redirection's target is no word of Bun's), with the options `BUN_OPTIONS` gives Bun, in a call
	// that names Bun apart from its argv, in the command a call runs through a shell (`exec`,
	// `shell: true`), in an argv that starts a shell, and through a constant naming Bun. Text a
	// program only holds is no launch: a string, a regular expression, a comment, a template no
	// shell runs, or a here-document fed to a command other than a shell.
	it("are read where a shell or a call runs them, and not from text a program only holds", () => {
		// Each script, with the count of launches read in it and of those that break the rule.
		const scripts: [string, number, number][] = [
			["bash -c 'bun test ./probe.test.ts'", 1, 1],
			['timeout 60 env CI=1 sh -ec "bun test x"', 1, 1],
			[">out.log bun test ./probe.test.ts", 1, 1],
			["bun 2>/dev/null test x", 1, 1],
			["bun test x > --no-env-file", 1, 1],
			["bash <<'EOF'\nbun test ./probe.test.ts\nEOF", 1, 1],
			["bash -s <<<'bun test x'", 1, 1],
			["cat <<EOF\n$(bun test x)\nEOF", 1, 1],
			["cat <<-EOF\n\tbun test x\n\tEOF\nbun test y", 1, 1],
			["out=`bun test x`", 1, 1],
			["BUN_OPTIONS=--env-file=.env bun test --no-env-file x", 1, 1],
			["bash -c 'bun test --no-env-file ./probe.test.ts'", 1, 0],
			["bun test x 2>&1 --no-env-file", 1, 0],
			["bun test x &>out.log --no-env-file", 1, 0],
			["BUN_OPTIONS=--no-env-file bun test x", 1, 0],
			// Text a program only holds.
			["cat <<'END' >/dev/null\nbun test ./probe.test.ts\nEND\n", 0, 0],
			["bash ./run.sh <<'EOF'\nbun test x\nEOF", 0, 0],
			["bash ./run.sh -c 'bun test x'", 0, 0],
			["echo '`bun test x`'", 0, 0],
		];
		expect(
			scripts.map(([script]) => {
				const { launches, faults } = scriptLaunchFaults(script);
				return [script, launches, faults.length];
			}),
		).toEqual(scripts);
		// A source that does not name Bun in a form the reader takes as Bun is not parsed: each such
		// form names it in a way {@link BUN_MENTION} finds.
		expect(
			["process.execPath", process.execPath, "bun", "/usr/local/bin/bun", "bun.exe", "$bun", `\${bun}`].filter(
				form => !BUN_MENTION.test(form),
			),
		).toEqual([]);
		// Each test source (with the stand-ins of {@link STAND_INS}), with the same counts.
		const sources: [string, number, number][] = [
			['EXEC_FILE(EXEC, ["test", "./probe.test.ts"]);', 1, 1],
			['EXEC_SHELL("bun test ./probe.test.ts");', 1, 1],
			['CHILD("bun test", [file], { shell: true });', 1, 1],
			['SPAWN(["bash", "-c", "bun test ./probe.test.ts"]);', 1, 1],
			['const bun = EXEC; SPAWN([bun, "test", file]);', 1, 1],
			["await DOLLAR.cwd(dir)`bun test {{file}}`;", 1, 1],
			['EXEC_FILE(EXEC, ["test", "--no-env-file", file]);', 1, 0],
			["EXEC_SHELL(`{{EXEC}} test --no-env-file {{file}}`);", 1, 0],
			// Text a program only holds.
			['const sample = \'[BUN, "test", "./probe.test.ts"]\';', 0, 0],
			['const pattern = /[BUN, "test", "./probe.test.ts"]/;', 0, 0],
			['const quoted = `SPAWN([EXEC, "test", file])`;', 0, 0],
			['// EXEC_FILE(EXEC, ["test", file]);', 0, 0],
		];
		expect(
			sources.map(([line]) => {
				const { launches, faults } = madeUpSourceFaults([line]);
				return [line, launches, faults.length];
			}),
		).toEqual(sources);
		// A source that does not parse is named, not passed over.
		expect(madeUpSourceFaults(['SPAWN([EXEC, "test", file]); }'])).toEqual({
			launches: 0,
			faults: ["packages/example/test/a.test.ts"],
		});
	});
});
