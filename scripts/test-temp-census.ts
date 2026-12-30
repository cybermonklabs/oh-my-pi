#!/usr/bin/env bun
/**
 * Census of what the tests and the product source name under the system's temporary directory or the
 * home directory. `scripts/test-temp-census.txt` holds its result for the tree that file is committed in;
 * `packages/coding-agent/test/test-temp-census.test.ts` fails when the file is not what this script writes
 * for that tree.
 *
 *   bun scripts/test-temp-census.ts            check: exit 1 and print a diff when the file is stale
 *   bun scripts/test-temp-census.ts --write    regenerate the file
 *   bun scripts/test-temp-census.ts --print    print the census, write nothing
 *   --root DIR                                 take the census of another git work tree
 *                                              (its DIR/scripts/test-temp-census.txt)
 *
 * Regenerate it after a change to a test file, a bench file or the product source: run
 * `bun scripts/test-temp-census.ts --write` from the repository root and commit the result.
 *
 * It takes every .ts/.tsx/.mts file git tracks (`git ls-files`; `git add` a new file first) under
 * packages/<name>/test, packages/<name>/bench and packages/<name>/src, as the file is on disk, and runs the
 * repository's oxlint (node_modules/oxlint, the version bun.lock pins) on them with
 * scripts/test-temp-census.oxlintrc.json. That config enables only the rule in
 * scripts/test-temp-census-rule.mjs, which reports each site with its kind; this script counts the kinds by
 * file.
 *
 * It exits 2 with a line that starts "UNKNOWN" and writes nothing when it could not read the tree: no file
 * to read, git or oxlint could not be started, oxlint reported linting another number of files than it was
 * given, oxlint failed or printed no report, or oxlint could not parse a file (the rule never saw it). A
 * census of nothing is never written, so it never passes for a clean one.
 *
 * What it does not see: a site under an `oxlint-disable` comment (the config makes oxlint ignore
 * `eslint-disable` comments, not its own), a path the rule does not recognise (see the rule's file), and
 * files of other types.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPOSITORY = path.join(import.meta.dir, "..");
const OXLINT = path.join(REPOSITORY, "node_modules/oxlint/bin/oxlint");
const OXLINT_PACKAGE = path.join(REPOSITORY, "node_modules/oxlint/package.json");
const CONFIG = path.join(import.meta.dir, "test-temp-census.oxlintrc.json");
/** The census file, from the root of the tree it describes. */
export const CENSUS_FILE = "scripts/test-temp-census.txt";
/** The `code` oxlint gives a report of the census rule; any other report means the rule did not read a file. */
const RULE_CODE = "census(temp-census)";
/**
 * Bounds on one oxlint run: at most BATCH files, and at most BATCH_CHARS characters of file paths, so that its
 * command line stays far below the smallest argument limit, Windows' 32,767 characters (1,000 paths of the
 * repository's test files take about 60,000). A single path longer than BATCH_CHARS still runs, alone in a
 * batch of its own, over that budget: its command line is the path and the rest of the command (bun's,
 * oxlint's and the config's paths, and four flags). When that passes the system's limit (32,767 characters on
 * Windows), the spawn fails and the census reports UNKNOWN (exit 2).
 */
const BATCH = 1000;
const BATCH_CHARS = 16_000;

/** Each kind the rule reports, in the census's order, and what it means. */
const KINDS: ReadonlyArray<readonly [kind: string, meaning: string]> = [
	["literal-temp", "a string or template that starts with /tmp, /var/tmp, /dev/shm or /private/tmp"],
	["fixed-temp", "os.tmpdir() or TMPDIR/TMP/TEMP joined with only fixed parts"],
	["dynamic-temp", "os.tmpdir() or TMPDIR joined with a computed part, not through mkdtemp"],
	["bare-temp", "os.tmpdir() or TMPDIR used alone (passed, compared, assigned)"],
	["owned-temp", "the prefix of an mkdtemp call under os.tmpdir() or TMPDIR"],
	["restore-temp", "TMPDIR saved to put it back"],
	["literal-home", "a string or template that starts with ~ or $HOME"],
	["fixed-home", "os.homedir(), HOME or an XDG_* directory joined with only fixed parts"],
	["dynamic-home", "os.homedir(), HOME or an XDG_* directory joined with a computed part"],
	["bare-home", "os.homedir(), HOME or an XDG_* directory used alone"],
	["owned-home", "the prefix of an mkdtemp call under the home directory"],
	["restore-home", "HOME or an XDG_* directory saved to put it back"],
];
const KIND_NAMES = new Set(KINDS.map(([kind]) => kind));

interface FileSet {
	heading: string;
	listHeading: string;
	matches: RegExp;
}

const FILE_SETS: readonly FileSet[] = [
	{
		heading: "Test, bench and test-helper files (packages/*/test/**, packages/*/bench/**)",
		listHeading: "Test files",
		matches: /^packages\/[^/]+\/(?:test|bench)\//,
	},
	{
		heading: "Product source (packages/*/src/**)",
		listHeading: "Product files",
		matches: /^packages\/[^/]+\/src\//,
	},
];
const EXTENSIONS = /\.(?:ts|tsx|mts)$/;

/** The census could not be taken: what it would say is unknown, not clean. */
export class CensusUnknownError extends Error {
	constructor(message: string) {
		super(`UNKNOWN: ${message}`);
		this.name = "CensusUnknownError";
	}
}

/** What oxlint's `--format json` report holds that the census reads. */
interface OxlintReport {
	diagnostics: Array<{ code?: string; message: string; filename: string }>;
	number_of_files: number;
}

function isOxlintReport(value: unknown): value is OxlintReport {
	return (
		typeof value === "object" &&
		value !== null &&
		"diagnostics" in value &&
		Array.isArray(value.diagnostics) &&
		"number_of_files" in value &&
		typeof value.number_of_files === "number"
	);
}

interface SetCensus {
	set: FileSet;
	filesRead: number;
	/** Per file, the count of each kind. */
	sites: Map<string, Map<string, number>>;
}

/** `error`, thrown by a spawn of `command` that could not start, as the census's UNKNOWN. */
function notStarted(command: readonly string[], error: unknown): CensusUnknownError {
	return new CensusUnknownError(
		`${command[0]} could not be started: ${error instanceof Error ? error.message : error}`,
	);
}

function run(command: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
	try {
		const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
		return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
	} catch (error) {
		throw notStarted(command, error);
	}
}

/** Every file git tracks in the work tree `root` that is still on disk, from `root`, `/`-separated. */
function trackedFiles(root: string): string[] {
	// --show-cdup prints the way from `root` up to the top of its work tree: nothing at the top. A comparison of
	// `root` with --show-toplevel fails on Windows, where one directory has a short (8.3) and a long name and git
	// prints `/` separators.
	const up = run(["git", "rev-parse", "--show-cdup"], root);
	if (up.exitCode !== 0) throw new CensusUnknownError(`${root} is not a git work tree: ${up.stderr.trim()}`);
	if (up.stdout.trim() !== "") {
		throw new CensusUnknownError(`${root} is not the top of its git work tree (its top is ${up.stdout.trim()})`);
	}
	const listed = run(["git", "ls-files", "-z"], root);
	if (listed.exitCode !== 0) throw new CensusUnknownError(`git ls-files failed in ${root}: ${listed.stderr.trim()}`);
	return listed.stdout
		.split("\0")
		.filter(file => file !== "" && fs.existsSync(path.join(root, file)))
		.sort();
}

/**
 * The census rule's reports over `files` (from `root`), with the count of files oxlint said it linted. `oxlint`
 * is the command that runs oxlint.
 */
function lint(
	root: string,
	files: string[],
	oxlint: readonly string[],
): { filesRead: number; diagnostics: OxlintReport["diagnostics"] } {
	let filesRead = 0;
	const diagnostics: OxlintReport["diagnostics"] = [];
	// oxlint writes its report to a file: run by bun, a report written to a pipe is cut off after about 210 KB.
	const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-temp-census-"));
	const reportFile = path.join(reportDir, "report.json");
	try {
		for (const batch of batches(files)) {
			const out = fs.openSync(reportFile, "w");
			let exitCode: number;
			let stderr: string;
			const command = [...oxlint, "-c", CONFIG, "--no-ignore", "--format", "json", ...batch];
			try {
				// --no-ignore: oxlint would otherwise skip a file an .eslintignore names, even one given by path.
				// A spawn that cannot start (a missing program, or a command line past the system's limit) throws.
				const result = Bun.spawnSync(command, { cwd: root, stdout: out, stderr: "pipe" });
				exitCode = result.exitCode;
				stderr = result.stderr.toString();
			} catch (error) {
				throw notStarted(command, error);
			} finally {
				fs.closeSync(out);
			}
			const output = fs.readFileSync(reportFile, "utf8");
			let report: unknown;
			try {
				report = JSON.parse(output);
			} catch {
				report = undefined;
			}
			if ((exitCode !== 0 && exitCode !== 1) || !isOxlintReport(report)) {
				// The start of what oxlint printed says why; a cut report can run to megabytes.
				throw new CensusUnknownError(
					`oxlint exited ${exitCode} with no report over ${batch.length} file(s):\n${`${output}${stderr}`.slice(0, 4000)}`,
				);
			}
			if (report.number_of_files !== batch.length) {
				throw new CensusUnknownError(
					`oxlint reported linting ${report.number_of_files} of the ${batch.length} file(s) it was given`,
				);
			}
			filesRead += report.number_of_files;
			diagnostics.push(...report.diagnostics);
		}
	} finally {
		fs.rmSync(reportDir, { recursive: true, force: true });
	}
	return { filesRead, diagnostics };
}

/** `files` in runs of at most BATCH files and BATCH_CHARS characters, in their order. */
function batches(files: string[]): string[][] {
	const runs: string[][] = [];
	let current: string[] = [];
	let chars = 0;
	for (const file of files) {
		// Each path costs its length, a separator and the two quotes Windows may add.
		const cost = file.length + 3;
		if (current.length > 0 && (current.length >= BATCH || chars + cost > BATCH_CHARS)) {
			runs.push(current);
			current = [];
			chars = 0;
		}
		current.push(file);
		chars += cost;
	}
	if (current.length > 0) runs.push(current);
	return runs;
}

function takeSetCensus(root: string, set: FileSet, files: string[], oxlint: readonly string[]): SetCensus {
	const { filesRead, diagnostics } = lint(root, files, oxlint);
	// No file listed means no oxlint run at all; either way nothing was read, and that is not a clean census.
	if (filesRead === 0) throw new CensusUnknownError(`oxlint read 0 files for "${set.heading}" in ${root}`);
	const sites = new Map<string, Map<string, number>>();
	const unread: string[] = [];
	for (const diagnostic of diagnostics) {
		const file = path.relative(root, path.resolve(root, diagnostic.filename)).split(path.sep).join("/");
		if (diagnostic.code !== RULE_CODE) {
			unread.push(`${file}: ${diagnostic.code ?? "(no rule)"} ${diagnostic.message}`);
			continue;
		}
		const kind = diagnostic.message.slice(0, diagnostic.message.indexOf(":"));
		if (!KIND_NAMES.has(kind)) {
			unread.push(`${file}: the rule reported a kind the census does not know: ${diagnostic.message}`);
			continue;
		}
		let counts = sites.get(file);
		if (!counts) {
			counts = new Map();
			sites.set(file, counts);
		}
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
	}
	if (unread.length > 0) {
		throw new CensusUnknownError(
			`the census rule did not read ${unread.length === 1 ? "a file" : "some files"}:\n${unread.join("\n")}`,
		);
	}
	return { set, filesRead, sites };
}

function oxlintVersion(): string {
	let manifest: unknown;
	try {
		manifest = JSON.parse(fs.readFileSync(OXLINT_PACKAGE, "utf8"));
	} catch {
		manifest = undefined;
	}
	if (typeof manifest === "object" && manifest !== null && "version" in manifest) {
		if (typeof manifest.version === "string" && manifest.version !== "") return manifest.version;
	}
	throw new CensusUnknownError(`no oxlint version in ${OXLINT_PACKAGE}; run bun install`);
}

function renderCensus(version: string, censuses: SetCensus[]): string {
	const lines = [
		"# Census of temporary- and home-directory paths in the tests",
		"",
		"What every test, bench and test-helper file, and the product source, names under the system's temporary",
		"directory or the home directory, in the tree this file is committed in. `bun scripts/test-temp-census.ts",
		`--write\` writes it: oxlint ${version} (the version bun.lock pins) runs the census rule in`,
		"scripts/test-temp-census-rule.mjs over every .ts/.tsx/.mts file git tracks under the directories named",
		'below. "files read" is the count oxlint reported linting; the script writes nothing when that count is',
		"zero or differs from the files it gave oxlint, so an empty list cannot pass for a clean one.",
		"packages/coding-agent/test/test-temp-census.test.ts fails when this file is not what the script writes.",
		"",
		"A site named here is not a fault by itself: most literal /tmp/... strings are values nothing opens (a path a",
		"parser is given, a display string). What harms is a test that makes, changes or removes something in the",
		"shared temporary directory, or that depends on what another process left at a fixed path there.",
		"scripts/test-temp-guard.ts gives each test file a temporary directory of its own and fails a file that",
		"changes the system's.",
	];
	for (const { set, filesRead, sites } of censuses) {
		const kindSites = new Map<string, number>();
		const kindFiles = new Map<string, number>();
		let total = 0;
		for (const counts of sites.values()) {
			for (const [kind, count] of counts) {
				kindSites.set(kind, (kindSites.get(kind) ?? 0) + count);
				kindFiles.set(kind, (kindFiles.get(kind) ?? 0) + 1);
				total += count;
			}
		}
		lines.push("", `## ${set.heading}`, `files read: ${filesRead}`);
		lines.push(`sites: ${total} in ${sites.size} files`, "");
		lines.push(`${"kind".padEnd(16)}${"sites".padStart(5)}${"files".padStart(7)}  meaning`);
		for (const [kind, meaning] of KINDS) {
			const count = kindSites.get(kind);
			if (!count) continue;
			lines.push(
				`${kind.padEnd(16)}${String(count).padStart(5)}${String(kindFiles.get(kind)).padStart(7)}  ${meaning}`,
			);
		}
	}
	for (const { set, sites } of censuses) {
		const listed: string[] = [];
		for (const file of [...sites.keys()].sort()) {
			const counts = sites.get(file)!;
			// The per-file lists leave out mkdtemp prefixes (owned-*) and saved values (restore-*).
			const parts = KINDS.filter(
				([kind]) => !kind.startsWith("owned-") && !kind.startsWith("restore-") && counts.has(kind),
			).map(([kind]) => `${kind}=${counts.get(kind)}`);
			if (parts.length > 0) listed.push(`${file}  ${parts.join(" ")}`);
		}
		lines.push(
			"",
			`## ${set.listHeading} with a site that is not an mkdtemp prefix or a saved value (${listed.length})`,
		);
		lines.push("", ...listed);
	}
	return `${lines.join("\n")}\n`;
}

/**
 * The census of the git work tree `root`, as `scripts/test-temp-census.txt` holds it. Throws
 * {@link CensusUnknownError} when it could not read the tree. `oxlint` is the command that runs oxlint: the
 * repository's, run by this bun; a test names another to check what a command that cannot start does.
 */
export function takeCensus(root: string = REPOSITORY, oxlint: readonly string[] = [process.execPath, OXLINT]): string {
	const version = oxlintVersion();
	const files = trackedFiles(root).filter(file => EXTENSIONS.test(file));
	const censuses = FILE_SETS.map(set =>
		takeSetCensus(
			root,
			set,
			files.filter(file => set.matches.test(file)),
			oxlint,
		),
	);
	return renderCensus(version, censuses);
}

/**
 * The lines that differ between `expected` and `actual`: for each run of changed lines, a `@@ -<line> +<line> @@`
 * header with the 1-based line of each side, then `-` lines (only in `expected`) and `+` lines (only in
 * `actual`). Empty when the two are equal.
 */
export function lineDiff(expected: string, actual: string): string {
	if (expected === actual) return "";
	const a = expected.split("\n");
	const b = actual.split("\n");
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
	) {
		suffix++;
	}
	const midA = a.slice(prefix, a.length - suffix);
	const midB = b.slice(prefix, b.length - suffix);
	// Longest common subsequence of the differing middles; past a size bound, every middle line is a change.
	const n = midA.length;
	const m = midB.length;
	const common = new Uint32Array(n * m <= 25_000_000 ? (n + 1) * (m + 1) : 0);
	if (common.length > 0) {
		for (let i = n - 1; i >= 0; i--) {
			for (let j = m - 1; j >= 0; j--) {
				common[i * (m + 1) + j] =
					midA[i] === midB[j]
						? common[(i + 1) * (m + 1) + j + 1]! + 1
						: Math.max(common[(i + 1) * (m + 1) + j]!, common[i * (m + 1) + j + 1]!);
			}
		}
	}
	const out: string[] = [];
	let removed: string[] = [];
	let added: string[] = [];
	let hunkA = 0;
	let hunkB = 0;
	const flush = () => {
		if (removed.length === 0 && added.length === 0) return;
		out.push(`@@ -${hunkA} +${hunkB} @@`, ...removed.map(line => `-${line}`), ...added.map(line => `+${line}`));
		removed = [];
		added = [];
	};
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		const same = common.length > 0 && i < n && j < m && midA[i] === midB[j];
		if (same) {
			flush();
			i++;
			j++;
			continue;
		}
		if (removed.length === 0 && added.length === 0) {
			hunkA = prefix + i + 1;
			hunkB = prefix + j + 1;
		}
		const takeA =
			j >= m || (i < n && (common.length === 0 || common[(i + 1) * (m + 1) + j]! >= common[i * (m + 1) + j + 1]!));
		if (takeA) removed.push(midA[i++]!);
		else added.push(midB[j++]!);
	}
	flush();
	return out.join("\n");
}

function main(args: string[]): number {
	let root = REPOSITORY;
	let mode: "check" | "write" | "print" = "check";
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--write") mode = "write";
		else if (arg === "--print") mode = "print";
		else if (arg === "--root" && args[index + 1]) root = path.resolve(args[++index]!);
		else {
			process.stderr.write("usage: bun scripts/test-temp-census.ts [--write | --print] [--root DIR]\n");
			return 2;
		}
	}
	let census: string;
	try {
		census = takeCensus(root);
	} catch (error) {
		if (!(error instanceof CensusUnknownError)) throw error;
		process.stderr.write(`${error.message}\n`);
		return 2;
	}
	const target = path.join(root, CENSUS_FILE);
	if (mode === "print") {
		process.stdout.write(census);
		return 0;
	}
	if (mode === "write") {
		fs.writeFileSync(target, census);
		return 0;
	}
	const committed = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
	const diff = lineDiff(committed, census);
	if (diff === "") return 0;
	process.stderr.write(
		`${CENSUS_FILE} is not the census of this tree; run \`bun scripts/test-temp-census.ts --write\`.\n` +
			`--- ${CENSUS_FILE}\n+++ the census of this tree\n${diff}\n`,
	);
	return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
