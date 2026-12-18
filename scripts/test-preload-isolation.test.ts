/**
 * A direct `bun test`, from any directory such a run starts in, keeps out of the developer's omp
 * and mnemopi state. Each case starts `bun test` on test-preload-isolation.fixture.ts in one test
 * root the way a developer's or an omp session's shell starts it: without the test-runtime marker
 * or a config root, with omp's agent directory, mnemopi's data and blob directories and the XDG
 * directories pointing into a home of the case's own whose state roots hold files in use. Each
 * home's state must come through unchanged, entry by entry.
 *
 * The check does not rely on the preload it tests. The child's environment is built from an
 * allowlist, so nothing else of this process's environment reaches it; Bun loads no `.env` file
 * for it; and the fixture writes only inside the case's own temporary directory, refusing any
 * destination that resolves elsewhere, so a run without the preload fails without writing the home.
 * The case's directory, with the home and the child's temporary directory, is removed even when
 * the case fails or the child is killed.
 *
 * Covered: omp's agent directory, sessions and plugins directory, and mnemopi's data and blob
 * directories (each written through), omp's logs directory and its version-fixed download
 * directories (located). Not covered: mnemopi's cost log and its own plugin directory, which no
 * module exports a resolver for; the fixture cannot learn their destination before writing them.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Subprocess } from "bun";

const repoRoot = path.resolve(import.meta.dir, "..");
const fixture = path.join(import.meta.dir, "test-preload-isolation.fixture.ts");

/** Bun's test file names: `*.test.*`, `*_test.*`, `*.spec.*` and `*_spec.*`, in JavaScript or TypeScript. */
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** Directories `bun test` never looks in, as the root bunfig.toml's `pathIgnorePatterns` says. */
const UNSCANNED_DIRS: Record<string, true> = { node_modules: true, dist: true, target: true };

/** Whether `dir`, or any directory below it, holds a file `bun test` runs. */
function holdsTestFile(dir: string): boolean {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith(".") || UNSCANNED_DIRS[entry.name] === true) continue;
		if (entry.isDirectory() ? holdsTestFile(path.join(dir, entry.name)) : TEST_FILE.test(entry.name)) return true;
	}
	return false;
}

/** Every directory a `bun test` run starts in: the repository root and each workspace holding a test file. */
async function testRoots(repo: string): Promise<string[]> {
	const manifest: { workspaces: string[] | { packages: string[] } } = await Bun.file(
		path.join(repo, "package.json"),
	).json();
	const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces.packages;
	const roots = ["."];
	for (const pattern of patterns) {
		for await (const dir of new Bun.Glob(pattern).scan({ cwd: repo, onlyFiles: false })) {
			if (fs.existsSync(path.join(repo, dir, "package.json")) && holdsTestFile(path.join(repo, dir)))
				roots.push(dir);
		}
	}
	return roots.sort();
}

/**
 * Every directory a `bun test` run in this repository starts in. Written out, not derived from
 * the bunfig.toml files, so a workspace that gains a test file without the preload fails here.
 */
const EXPECTED_ROOTS = [
	".",
	"packages/agent",
	"packages/ai",
	"packages/catalog",
	"packages/coding-agent",
	"packages/collab-web",
	"packages/metaharness",
	"packages/mnemopi",
	"packages/natives",
	"packages/omptype",
	"packages/snapcompact",
	"packages/stats",
	"packages/tui",
	"packages/typescript-edit-benchmark",
	"packages/utils",
	"python/robomp/web",
];

/** A home with omp and mnemopi in use: settings, a session, the plugins manifest, a log, mnemopi's data. */
const SEEDED: Record<string, string> = {
	".omp/agent/config.yml": "theme: dark\n",
	".omp/agent/sessions/--project--/session.jsonl": '{"type":"session"}\n',
	".omp/plugins/package.json": '{"dependencies":{"superpowers":"1.0.0"}}\n',
	".omp/logs/omp.2026-12-17.1.log": "a log line\n",
	".local/share/omp/plugins/package.json": '{"dependencies":{"superpowers":"1.0.0"}}\n',
	".local/state/omp/state": "state\n",
	".cache/omp/cache": "cache\n",
	".hermes/mnemopi/data/mnemopi.db": "mnemopi data\n",
	".hermes/mnemopi/blobs/blob": "mnemopi blob\n",
};

/** omp's and mnemopi's roots in the home, which a test run must leave as they were (Bun keeps its own cache in `.cache/bun`). */
const STATE_ROOTS = [".omp", ".local/share/omp", ".local/state/omp", ".cache/omp", ".hermes", ".mnemopi"];

/** What `file` is: a link with its target, a directory, a file with its bytes, or another kind. */
function describeEntry(file: string): string {
	const stat = fs.lstatSync(file);
	if (stat.isSymbolicLink()) return `link ${fs.readlinkSync(file)}`;
	if (stat.isDirectory()) return "directory";
	if (stat.isFile()) return `file ${fs.readFileSync(file).toString("base64")}`;
	return `other ${stat.mode}`;
}

/** Every entry under `home`'s state roots, the roots included: its type, a link's target, a file's bytes. */
function snapshotState(home: string): Record<string, string> {
	const entries: Record<string, string> = {};
	const walk = (relative: string): void => {
		const file = path.join(home, relative);
		let entry: string;
		try {
			entry = describeEntry(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		entries[relative] = entry;
		if (entry === "directory") for (const name of fs.readdirSync(file)) walk(path.join(relative, name));
	};
	for (const root of STATE_ROOTS) walk(root);
	return entries;
}

/** The entries of `after` that are new, changed or gone against `before`. */
function stateChanges(before: Record<string, string>, after: Record<string, string>): string[] {
	const changes: string[] = [];
	for (const entry of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (!(entry in before)) changes.push(`added ${entry}`);
		else if (!(entry in after)) changes.push(`removed ${entry}`);
		else if (before[entry] !== after[entry]) changes.push(`changed ${entry}`);
	}
	return changes.sort();
}

/** Whether `file` is `dir` or lies inside it. */
function isInside(dir: string, file: string): boolean {
	const relative = path.relative(dir, file);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** A case's own directories: the seeded home, and the temporary directory its child runs with. */
interface CaseDirs {
	dir: string;
	home: string;
	tmp: string;
}

function makeCase(): CaseDirs {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-isolation-"));
	const home = path.join(dir, "home");
	const tmp = path.join(dir, "tmp");
	fs.mkdirSync(tmp);
	for (const [file, content] of Object.entries(SEEDED)) {
		fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
		fs.writeFileSync(path.join(home, file), content);
	}
	return { dir, home, tmp };
}

/** The directory getPluginsDir gives a `bun test` process for plugin state that would be the developer's: `omp-test-plugins-<pid>-<uuid>`. */
const RUN_PLUGINS_DIR = /^omp-test-plugins-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Where a run's plugins directory went, as the fixture reported it: refused in the case's home,
 * or written as `plugins` in a directory of the run's own ({@link RUN_PLUGINS_DIR}) in the case's
 * temporary directory. Anything else, as reported.
 */
function pluginsDestination(dirs: CaseDirs, refused: string | undefined, written: string | undefined): string {
	if (written === undefined && refused !== undefined && isInside(dirs.home, refused)) return "refused in the home";
	if (
		refused === undefined &&
		written !== undefined &&
		path.basename(written) === "plugins" &&
		RUN_PLUGINS_DIR.test(path.relative(dirs.tmp, path.dirname(written)))
	)
		return "written in a directory of the run's own";
	return JSON.stringify({ refused, written });
}

/** The names a case's child takes from this process: how it finds programs and runs on this OS. */
const INHERITED_ENV = ["PATH", "Path", "LANG", "LC_ALL", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"];

/**
 * The environment of a case's child, built from {@link INHERITED_ENV} and nothing else of this
 * process's: the case's home and temporary directory, and what a developer's or an omp session's
 * shell names, pointing into that home.
 */
function childEnv(dirs: CaseDirs, extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of INHERITED_ENV) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return {
		...env,
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		TMPDIR: dirs.tmp,
		TEMP: dirs.tmp,
		TMP: dirs.tmp,
		PI_CODING_AGENT_DIR: path.join(dirs.home, ".omp", "agent"),
		MNEMOPI_DATA_DIR: path.join(dirs.home, ".hermes", "mnemopi", "data"),
		MNEMOPI_BLOB_DIR: path.join(dirs.home, ".hermes", "mnemopi", "blobs"),
		XDG_DATA_HOME: path.join(dirs.home, ".local", "share"),
		XDG_STATE_HOME: path.join(dirs.home, ".local", "state"),
		XDG_CACHE_HOME: path.join(dirs.home, ".cache"),
		// Where the fixture may write (the preload keeps `PI_TEST_*` names).
		PI_TEST_ISOLATION_DIR: dirs.tmp,
		...extra,
	};
}

interface IsolationReport {
	home: string;
	marker: string | null;
	configRoot: string | null;
	agentEntriesAtStart: string[] | null;
	written: Record<string, string>;
	refused: Record<string, string>;
	logs: string;
	downloads: Record<string, string>;
}

const REPORT_PREFIX = "ISOLATION ";

/**
 * The fixture's test, its hooks and the preload's `afterAll` cleanup get as long as a case: Bun's
 * 5 s default covers each hook, and a loaded machine can take longer than that to end a run.
 */
const FIXTURE_TIMEOUT_MS = 120_000;

/** A running fixture: its output piped, no input. */
type FixtureProcess = Subprocess<"ignore", "pipe", "pipe">;

/** Starts `bun test` on the fixture in `cwd`, with Bun's own `.env` loading off. */
function startFixture(cwd: string, env: Record<string, string | undefined>): FixtureProcess {
	return Bun.spawn([process.execPath, "--no-env-file", "test", "--timeout", String(FIXTURE_TIMEOUT_MS), fixture], {
		cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
}

/** Runs the fixture to its end and reads its report. */
async function runFixture(
	cwd: string,
	env: Record<string, string | undefined>,
): Promise<{ exitCode: number; stderr: string; report: IsolationReport | undefined }> {
	const proc = startFixture(cwd, env);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith(REPORT_PREFIX));
	return { exitCode, stderr, report: line ? JSON.parse(line.slice(REPORT_PREFIX.length)) : undefined };
}

/** Reads `stream` until a whole report line has arrived. */
async function readReport(stream: ReadableStream<Uint8Array>): Promise<IsolationReport | undefined> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const chunk of stream) {
		text += decoder.decode(chunk, { stream: true });
		const start = text.indexOf(REPORT_PREFIX);
		const end = start === -1 ? -1 : text.indexOf("\n", start);
		if (end !== -1) return JSON.parse(text.slice(start + REPORT_PREFIX.length, end));
	}
	return undefined;
}

/**
 * Links whose write lands outside the case's temporary directory, in `<case>/outside`: each row
 * makes its links, given that directory and `<case>/outside` (holding `sub`), and returns the
 * directory mnemopi's data goes to, as the environment names it.
 */
const ESCAPING_LINKS: [string, (tmp: string, outside: string) => string][] = [
	[
		// `<tmp>/out` leads to `<case>/outside/sub`, where the probe file's name links to `../escaped`.
		"in a directory reached through a link out of the case's temporary directory",
		(tmp, outside) => {
			fs.symlinkSync(path.join("..", "escaped"), path.join(outside, "sub", "test-preload-isolation-probe"));
			fs.symlinkSync(path.join(outside, "sub"), path.join(tmp, "out"));
			return path.join(tmp, "out");
		},
	],
	[
		// In `<tmp>/data`, `bridge` leads to `<case>/outside/sub` and the probe file's name links to
		// `bridge/../escaped`: the kernel follows `bridge` before it applies the `..`.
		"whose target passes through a link out of the case's temporary directory before a `..`",
		(tmp, outside) => {
			const data = path.join(tmp, "data");
			fs.mkdirSync(data);
			fs.symlinkSync(path.join(outside, "sub"), path.join(data, "bridge"));
			fs.symlinkSync(["bridge", "..", "escaped"].join(path.sep), path.join(data, "test-preload-isolation-probe"));
			return data;
		},
	],
	[
		// `<tmp>/out` leads to `<case>/outside/sub`, and the data directory is named `<tmp>/out/../escaped-dir`:
		// the kernel follows `out` before it applies the `..`, so the directory would be made in `<case>/outside`.
		"named with a `..` after a link out of the case's temporary directory",
		(tmp, outside) => {
			fs.symlinkSync(path.join(outside, "sub"), path.join(tmp, "out"));
			return [tmp, "out", "..", "escaped-dir"].join(path.sep);
		},
	],
];

describe("the isolation check's own instruments", () => {
	it("finds every workspace holding a test file, wherever it is and whatever its extension", async () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-isolation-roots-"));
		try {
			const files: Record<string, string> = {
				"package.json": '{"workspaces":["packages/*"]}',
				"packages/plain/package.json": "{}",
				"packages/plain/test/a.test.ts": "",
				"packages/tsx-only/package.json": "{}",
				"packages/tsx-only/test/view.test.tsx": "",
				"packages/elsewhere/package.json": "{}",
				"packages/elsewhere/adapters/edit/runner.test.ts": "",
				"packages/untested/package.json": "{}",
				"packages/untested/src/index.ts": "",
			};
			for (const [file, content] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
				fs.writeFileSync(path.join(repo, file), content);
			}
			expect(await testRoots(repo)).toEqual([".", "packages/elsewhere", "packages/plain", "packages/tsx-only"]);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	}, 60_000);

	it("sees a new empty directory and a file replaced by a link to the same bytes", () => {
		const dirs = makeCase();
		try {
			const before = snapshotState(dirs.home);
			fs.mkdirSync(path.join(dirs.home, ".omp", "new-empty-dir"));
			const config = path.join(dirs.home, ".omp", "agent", "config.yml");
			const copy = path.join(dirs.dir, "config-copy.yml");
			fs.copyFileSync(config, copy);
			fs.rmSync(config);
			fs.symlinkSync(copy, config);
			expect(stateChanges(before, snapshotState(dirs.home))).toEqual([
				"added .omp/new-empty-dir",
				"changed .omp/agent/config.yml",
			]);
		} finally {
			fs.rmSync(dirs.dir, { recursive: true, force: true });
		}
	}, 60_000);

	it.each(ESCAPING_LINKS)(
		"refuses a write through a link %s",
		async (_where, makeLinks) => {
			const dirs = makeCase();
			try {
				const outside = path.join(dirs.dir, "outside");
				fs.mkdirSync(path.join(outside, "sub"), { recursive: true });
				const dataDir = makeLinks(dirs.tmp, outside);
				// No preload in the case's own directory, so mnemopi's data directory is the one handed in.
				const { report } = await runFixture(dirs.dir, childEnv(dirs, { MNEMOPI_DATA_DIR: dataDir }));
				expect({ refused: report?.refused.mnemopiData, outside: fs.readdirSync(outside).sort() }).toEqual({
					refused: dataDir,
					outside: ["sub"],
				});
			} finally {
				fs.rmSync(dirs.dir, { recursive: true, force: true });
			}
		},
		120_000,
	);
});

describe("a direct bun test", () => {
	it("starts in exactly the expected test roots", async () => {
		expect(await testRoots(repoRoot)).toEqual(EXPECTED_ROOTS);
	}, 60_000);

	it.each(EXPECTED_ROOTS)(
		"started in %s keeps out of the home's omp and mnemopi state",
		async root => {
			const dirs = makeCase();
			try {
				const before = snapshotState(dirs.home);
				const { exitCode, stderr, report } = await runFixture(path.join(repoRoot, root), childEnv(dirs));
				// The child ran in the home this case made, so the checks below read that home.
				expect({ exitCode, home: report?.home, stderr: exitCode === 0 && report ? "" : stderr }).toEqual({
					exitCode: 0,
					home: dirs.home,
					stderr: "",
				});
				const configRoot = report?.configRoot ?? "";
				expect({
					marker: report?.marker,
					// A directory of the run's own in the case's temporary directory, empty when the
					// test starts; the run removes it, with everything else it made there, as it ends.
					configRootIsOwn: path.isAbsolute(configRoot) && isInside(dirs.tmp, configRoot),
					agentEntriesAtStart: report?.agentEntriesAtStart,
					refused: report?.refused,
					writtenOutsideRoot: Object.entries(report?.written ?? {})
						.filter(([, dir]) => !isInside(configRoot, dir))
						.map(([name, dir]) => `${name}: ${dir}`),
					logsInHome: report ? isInside(dirs.home, report.logs) : null,
					homeStateChanges: stateChanges(before, snapshotState(dirs.home)),
					leftInTmp: fs.readdirSync(dirs.tmp).filter(name => name.startsWith("omp-test-")),
				}).toEqual({
					marker: "1",
					configRootIsOwn: true,
					agentEntriesAtStart: [],
					refused: {},
					writtenOutsideRoot: [],
					logsInHome: false,
					homeStateChanges: [],
					leftInTmp: [],
				});
				// The version-fixed downloads stay in the home's `.omp` (`OMP_DOWNLOAD_ROOT`), so a run
				// reuses them instead of fetching them into its own root.
				const shared = (...segments: string[]) => path.join(dirs.home, ".omp", ...segments);
				expect(report?.downloads).toEqual({
					puppeteer: shared("puppeteer"),
					fastembed: shared("cache", "fastembed"),
					fastembedRuntime: shared("cache", "fastembed-runtime"),
					tinyModels: shared("agent", "cache", "tiny-models"),
				});
			} finally {
				fs.rmSync(dirs.dir, { recursive: true, force: true });
			}
		},
		120_000,
	);

	it("fails without touching the home when the run has no preload", async () => {
		const dirs = makeCase();
		try {
			const before = snapshotState(dirs.home);
			// The case's own directory holds no bunfig.toml, so `bun test` there preloads nothing, and
			// every directory resolves from the names the child was handed, into the case's home, where
			// the fixture writes nothing. Only the plugins directory may resolve elsewhere: where
			// getPluginsDir keeps a test runner out of the developer's plugin state, to a directory of
			// the run's own in its temporary directory, where the fixture may write.
			const { report } = await runFixture(dirs.dir, childEnv(dirs));
			const { plugins: pluginsRefused, ...refused } = report?.refused ?? {};
			const { plugins: pluginsWritten, ...written } = report?.written ?? {};
			expect({
				marker: report?.marker,
				refused: Object.keys(refused).sort(),
				refusedOutsideHome: Object.values(refused).filter(dir => !isInside(dirs.home, dir)),
				written,
				plugins: pluginsDestination(dirs, pluginsRefused, pluginsWritten),
				homeStateChanges: stateChanges(before, snapshotState(dirs.home)),
			}).toEqual({
				marker: null,
				refused: ["agent", "mnemopiBlobs", "mnemopiData", "sessions"],
				refusedOutsideHome: [],
				written: {},
				plugins: expect.stringMatching(/^(?:refused in the home|written in a directory of the run's own)$/),
				homeStateChanges: [],
			});
		} finally {
			fs.rmSync(dirs.dir, { recursive: true, force: true });
		}
	}, 120_000);

	it("leaves nothing behind when the child is killed after the probe writes", async () => {
		const dirs = makeCase();
		let configRoot = "";
		let child: FixtureProcess | undefined;
		// A held child runs until it is killed, so it is killed and waited for whatever the case ends in.
		const endChild = async () => {
			child?.kill("SIGKILL");
			await child?.exited;
		};
		try {
			child = startFixture(repoRoot, childEnv(dirs, { PI_TEST_ISOLATION_HOLD: "1" }));
			const report = await readReport(child.stdout);
			configRoot = report?.configRoot ?? "";
			await endChild();
			// The kill skipped the run's own cleanup: what this case's cleanup has to remove.
			expect({
				written: Object.keys(report?.written ?? {}).length,
				configRootLeft: fs.existsSync(configRoot),
			}).toEqual({ written: 5, configRootLeft: true });
		} finally {
			await endChild();
			fs.rmSync(dirs.dir, { recursive: true, force: true });
		}
		expect({
			caseLeft: fs.existsSync(dirs.dir),
			configRootLeft: configRoot !== "" && fs.existsSync(configRoot),
		}).toEqual({ caseLeft: false, configRootLeft: false });
	}, 120_000);
});
