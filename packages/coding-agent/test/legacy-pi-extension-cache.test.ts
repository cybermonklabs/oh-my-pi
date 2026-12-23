import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadRank } from "./fixtures/legacy-pi-seam-native-twin";

const probePath = path.resolve(import.meta.dir, "fixtures", "legacy-pi-extension-cache-probe.ts");
const healthProbePath = path.resolve(import.meta.dir, "fixtures", "legacy-pi-extension-cache-health-probe.ts");
const cjsProbePath = path.resolve(import.meta.dir, "fixtures", "legacy-pi-extension-cjs-cache-probe.ts");
const lockProbePath = path.resolve(import.meta.dir, "fixtures", "legacy-pi-extension-cache-lock-probe.ts");
const holderPath = path.resolve(import.meta.dir, "fixtures", "legacy-pi-extension-cache-holder.ts");
const tempDirs: TempDir[] = [];

function probeEnv(cacheRoot: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env, XDG_CACHE_HOME: cacheRoot };
	for (const key of ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR"]) {
		delete env[key];
	}
	// XDG is honored only on Linux/macOS; elsewhere point the config root
	// (home/PI_CONFIG_DIR) at the same `<cacheRoot>/omp` layout.
	if (process.platform === "win32") {
		env.HOME = cacheRoot;
		env.USERPROFILE = cacheRoot;
		env.PI_CONFIG_DIR = "omp";
	}
	return env;
}

async function runProbe(cacheRoot: string, script: string = probePath, args: string[] = []): Promise<string> {
	const proc = Bun.spawn([process.execPath, script, ...args], {
		cwd: path.resolve(import.meta.dir, "../.."),
		env: probeEnv(cacheRoot),
		stderr: "pipe",
		stdout: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await dir.remove();
});

/**
 * An extension whose entry imports `./dependency.js` and exports its own URL as `entry` and the
 * dependency's as `dependency`; each URL names its record's key. Returns the entry's path.
 */
async function writeExtension(dir: string): Promise<string> {
	await Bun.write(path.join(dir, "package.json"), '{"name":"warm-cache-probe","type":"module"}\n');
	await Bun.write(path.join(dir, "dependency.js"), "export default import.meta.url;\n");
	await Bun.write(
		path.join(dir, "extension.ts"),
		'import value from "./dependency.js";\nexport const entry = import.meta.url;\nexport { value as dependency };\n',
	);
	return path.join(dir, "extension.ts");
}

test("warm extension analysis preserves import rewriting without reparsing", async () => {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cache-");
	tempDirs.push(tempDir);
	const cacheRoot = path.join(tempDir.path(), "cache");
	await fs.mkdir(path.join(cacheRoot, "omp"), { recursive: true });
	const entry = await writeExtension(path.join(tempDir.path(), "extension"));
	const before = path.join(tempDir.path(), "before", "index.ts");
	await Bun.write(before, "export const before = true;\n");

	// The cold process loads another extension first, so its load of the entry has a rank that the
	// warm process's first load does not.
	const cold = JSON.parse(await runProbe(cacheRoot, probePath, [entry, `--before=${before}`]));
	// Each real load uses a fresh rank; the warm run must still hit the cache.
	const warm = JSON.parse(await runProbe(cacheRoot, probePath, [entry, "--expect-cache-hit"]));

	// The import still reaches `dependency.js`, under the warm load's own key, not the one the cold
	// load used when it stored the analysis: keys are per load, not stored.
	const dependency = await fs.realpath(path.join(tempDir.path(), "extension", "dependency.js"));
	expect(url.fileURLToPath(warm.dependency)).toBe(dependency);
	expect(loadRank(cold.entry)).not.toBeNull();
	expect(loadRank(cold.dependency)).toBe(loadRank(cold.entry));
	expect(loadRank(warm.entry)).not.toBeNull();
	expect(loadRank(warm.dependency)).toBe(loadRank(warm.entry));
	expect(loadRank(warm.dependency)).not.toBe(loadRank(cold.dependency));
});

test("warm CommonJS classification of type-less script dependencies does not reparse", async () => {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cjs-cache-");
	tempDirs.push(tempDir);
	const cacheRoot = path.join(tempDir.path(), "cache");
	await fs.mkdir(path.join(cacheRoot, "omp"), { recursive: true });
	// No `type` in package.json forces the source-level CommonJS syntax check
	// on `dep.js`, the path every type-less npm dependency takes.
	const extensionDir = path.join(tempDir.path(), "extension");
	await fs.mkdir(extensionDir, { recursive: true });
	await Bun.write(path.join(extensionDir, "package.json"), '{"name":"cjs-cache-probe"}\n');
	await Bun.write(path.join(extensionDir, "dep.js"), "module.exports = { value: 42 };\n");
	await Bun.write(
		path.join(extensionDir, "index.mjs"),
		'import dep from "./dep.js";\nexport const result = dep.value;\n',
	);
	const entry = path.join(extensionDir, "index.mjs");

	expect(await runProbe(cacheRoot, cjsProbePath, [entry])).toBe("42\n");
	expect(await runProbe(cacheRoot, cjsProbePath, [entry, "--expect-cache-hit"])).toBe("42\n");
});

test("legacy extension parse cache drops obsolete CommonJS export-analysis columns", async () => {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cache-schema-");
	tempDirs.push(tempDir);
	const cacheRoot = tempDir.path();
	const cachePath = path.join(cacheRoot, "omp", "cache", "legacy-pi-extension-cache.db");
	await fs.mkdir(path.dirname(cachePath), { recursive: true });

	const seed = new Database(cachePath, { create: true });
	seed.run(
		"CREATE TABLE extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_named_exports TEXT NOT NULL, commonjs_reexport_specifiers TEXT NOT NULL)",
	);
	seed.run("PRAGMA user_version = 1");
	seed.close();

	expect((await runProbe(cacheRoot, healthProbePath)).trim()).toBe("AVAILABLE");

	const migrated = new Database(cachePath);
	try {
		const columns = migrated
			.query<{ name: string }, []>("PRAGMA table_info(extension_parse_cache)")
			.all()
			.map(column => column.name);
		const schemaVersion = migrated.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
		expect(columns).toEqual(["cache_key", "source_type", "references", "commonjs_syntax"]);
		expect(schemaVersion).toBe(3);
	} finally {
		migrated.close();
	}
});

test("legacy extension parse cache opens in WAL mode (#9549)", async () => {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cache-wal-");
	tempDirs.push(tempDir);
	const cacheRoot = tempDir.path();
	await fs.mkdir(path.join(cacheRoot, "omp"), { recursive: true });

	await runProbe(cacheRoot, probePath, [await writeExtension(path.join(cacheRoot, "extension"))]);

	// WAL is persisted in the db header, so a fresh connection reports it. The
	// default delete-journal mode serialized cache writes behind per-entry
	// journal create/delete + fsync and blocked startup for ~20s under
	// concurrent omp processes.
	const cachePath = path.join(cacheRoot, "omp", "cache", "legacy-pi-extension-cache.db");
	const db = new Database(cachePath);
	try {
		const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
		expect(mode).toBe("wal");
	} finally {
		db.close();
	}
});

test("oversized-cache eviction keeps the parse cache usable when a concurrent process holds the WAL (#9549)", async () => {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cache-evict-");
	tempDirs.push(tempDir);
	const cacheRoot = tempDir.path();
	const cachePath = path.join(cacheRoot, "omp", "cache", "legacy-pi-extension-cache.db");
	await fs.mkdir(path.dirname(cachePath), { recursive: true });

	// Seed a cache whose main db file exceeds the 8 MiB eviction cap.
	const seed = new Database(cachePath, { create: true });
	seed.run(
		"CREATE TABLE extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)",
	);
	seed.run("PRAGMA user_version = 3");
	seed.run("INSERT INTO extension_parse_cache VALUES ('big', 'module', ?, 0)", ["x".repeat(9 * 1024 * 1024)]);
	seed.close();

	// A concurrent omp process holds the cache open in WAL mode with
	// uncheckpointed frames in its `-wal` (as a concurrently-starting omp does
	// while writing its own parse-cache entries).
	const concurrent = new Database(cachePath, { create: true });
	try {
		concurrent.run("PRAGMA busy_timeout = 5000");
		concurrent.run("PRAGMA journal_mode=WAL");
		const insert = concurrent.prepare("INSERT OR REPLACE INTO extension_parse_cache VALUES (?, 'module', ?, 0)");
		for (let i = 0; i < 500; i++) insert.run(`live-${i}`, "y".repeat(4096));

		// The probe opens the cache, sees the oversized main file, and evicts.
		// Removing only the main db would leave the held `-wal`/`-shm`, and the
		// fresh connection's `journal_mode=WAL` would fail with SQLITE_IOERR —
		// disabling the parse cache. The full WAL-set eviction keeps it usable.
		expect((await runProbe(cacheRoot, healthProbePath)).trim()).toBe("AVAILABLE");
	} finally {
		concurrent.close();
	}
});

// The lock shim (issue #15586) exists only on Linux, and `/proc/locks` is how the test reads lock kinds;
// gVisor has no `/proc/locks`, so the test is skipped there.
test.skipIf(process.platform !== "linux" || !existsSync("/proc/locks"))(
	"the parse cache takes open-file-description locks in a process that did not start through the CLI",
	async () => {
		const tempDir = TempDir.createSync("@legacy-pi-extension-cache-locks-");
		tempDirs.push(tempDir);
		const cacheRoot = tempDir.path();
		await fs.mkdir(path.join(cacheRoot, "omp"), { recursive: true });

		// A CLI process holds this cache with open-file-description locks; POSIX locks here on the same
		// file do not see those everywhere (gVisor), and each statement then waits out SQLite's protocol.
		const { kinds } = JSON.parse(await runProbe(cacheRoot, lockProbePath)) as { kinds: string[] };
		expect(kinds).toEqual(["OFDLCK"]);
	},
);

// Runs everywhere, gVisor included, where the test above is skipped: there a POSIX-locked open of a
// cache another process holds with open-file-description locks waits about 10 s per statement.
test("a process that did not start through the CLI opens the parse cache another omp process holds", async () => {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cache-held-");
	tempDirs.push(tempDir);
	const cacheRoot = tempDir.path();
	await fs.mkdir(path.join(cacheRoot, "omp"), { recursive: true });

	const holder = Bun.spawn([process.execPath, holderPath], {
		cwd: path.resolve(import.meta.dir, "../.."),
		env: probeEnv(cacheRoot),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const first = await holder.stdout.getReader().read();
		expect(new TextDecoder().decode(first.value ?? new Uint8Array()).trim()).toBe("READY");

		const start = performance.now();
		expect((await runProbe(cacheRoot, healthProbePath)).trim()).toBe("AVAILABLE");
		// The open takes well under a second; the lock-kind mismatch costs about 10 s per statement.
		expect(performance.now() - start).toBeLessThan(5_000);
	} finally {
		holder.stdin.end();
		await holder.exited;
	}
}, 120_000);
