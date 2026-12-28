/**
 * The bases that a load's table sees for an owned `require`: the requiring module's `filename`, whatever value user
 * code assigns to it, or the base of a `createRequire`. Each cell runs one fixture in a native child, with no loader,
 * and in a loader child, both with the working directory `<dir>/cwd`, and compares what each `require` gives and how
 * many times each dependency ran.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { importerPathOf } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/importer-path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	baseFixture,
	extensionFixture,
	extensionMissingFixture,
	type Fixture,
	graphFixture,
	metaFixture,
	missingFixture,
	standaloneFixture,
} from "../fixtures/legacy-pi-filename-base/child";

const COMPAT_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");
const IMPORTER_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/importer-path.ts");
const CHILD_PATH = path.join(import.meta.dir, "../fixtures/legacy-pi-filename-base/child.ts");
const CHILD_TIMEOUT_MS = 120_000;

let tempDir: TempDir | undefined;

afterEach(async () => {
	await tempDir?.remove();
	tempDir = undefined;
});

/** Writes `fixture` into a new directory, with that directory in place of each `<dir>` in a file's text. */
async function writeFixture(fixture: Fixture): Promise<string> {
	tempDir = TempDir.createSync("@pi-legacy-filename-base-");
	const dir = tempDir.path();
	for (const [name, text] of Object.entries(fixture.files)) {
		await Bun.write(tempDir.join(name), text.replaceAll("<dir>", dir));
	}
	for (const [name, target] of Object.entries(fixture.links)) fs.symlinkSync(target, tempDir.join(name));
	return dir;
}

/**
 * Runs `argv` in `<dir>/cwd` with `env` (this process's environment when omitted) and reads its one `OK <json>` line,
 * with `<dir>` in place of the fixture's directory.
 */
async function outcomeOf(argv: string[], dir: string, env?: Record<string, string | undefined>): Promise<unknown> {
	const proc = Bun.spawn(argv, { cwd: path.join(dir, "cwd"), env, stdout: "pipe", stderr: "pipe" });
	const [out, err, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const line = out.split("\n").find(entry => entry.startsWith("OK "));
	if (!line)
		throw new Error(`${argv[1] ?? argv[0]} exited ${exitCode} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
	return JSON.parse(line.slice("OK ".length).replaceAll(fs.realpathSync(dir), "<dir>").replaceAll(dir, "<dir>"));
}

/** One child: the loader's `Bun.plugin()` hooks are process-global, so each run is a fresh process of this Bun. */
function runChild(mode: "native" | "loader", dir: string): Promise<unknown> {
	return outcomeOf([process.execPath, CHILD_PATH, mode, dir, COMPAT_PATH], dir);
}

const notFound = (base: string) => ({
	code: "MODULE_NOT_FOUND",
	message: "Cannot find module './dep.cjs'",
	referrer: base,
	requireStack: [base],
});

const missing = (file: string) => ({
	code: "MODULE_NOT_FOUND",
	message: `Cannot find module './missing.cjs'\nRequire stack:\n- ${file}`,
	referrer: file,
	requireStack: [file],
});

describe("legacy-pi filename base", () => {
	it(
		"resolves a graph CommonJS body's require from each value assigned to module.filename, as native Bun does",
		async () => {
			// A table that reads the base as a key's plain path finds no `file:` or relative base, and one that takes `/`
			// as the root's directory finds no file there: each leaves the request to Bun's own load, which gives a second
			// module. One that decodes or realpaths the base finds another file. Without a compiled executable, Bun reads
			// `/$bunfs/` as any absolute directory.
			const dir = await writeFixture(
				baseFixture("filename", [
					"file://<dir>/sub/x.cjs",
					"sub/x.cjs",
					"file://<dir>/a%20b/x.cjs",
					"<dir>/link.cjs",
					"/x.cjs",
					"/$bunfs/x.cjs",
				]),
			);
			const native = await runChild("native", dir);
			expect(native).toEqual({
				result: [
					{ from: "sub", same: true },
					{ from: "cwd", same: true },
					notFound("file://<dir>/a%20b/x.cjs"),
					{ from: "dir", same: true },
					{ from: "cwd", same: true },
					notFound("/$bunfs/x.cjs"),
				],
				runs: { dir: 1, sub: 1, cwd: 1, "cwd-sub": 1, space: 1 },
			});
			expect(await runChild("loader", dir)).toEqual(native);
		},
		CHILD_TIMEOUT_MS,
	);

	it(
		"resolves a createRequire base at the root, at a link or under /$bunfs/ from the directory that native Bun uses",
		async () => {
			// Bun makes `/x.cjs` of `file:///x.cjs` and `/noop.js` of `/`, and resolves each from the working directory; a
			// table that resolves them from `/` leaves the request to Bun's own load, which gives a second module.
			const dir = await writeFixture(
				baseFixture("createRequire", ["/x.cjs", "file:///x.cjs", "/", "<dir>/link.cjs", "/$bunfs/x.cjs"]),
			);
			const native = await runChild("native", dir);
			expect(native).toEqual({
				result: [
					{ from: "cwd", same: true },
					{ from: "cwd", same: true },
					{ from: "cwd", same: true },
					{ from: "dir", same: true },
					notFound("/$bunfs/x.cjs"),
				],
				runs: { dir: 1, sub: 1, cwd: 1, "cwd-sub": 1, space: 1 },
			});
			expect(await runChild("loader", dir)).toEqual(native);
			// `PI_COMPILED` makes Oh My Pi's `isCompiledBinary()` true but gives Bun no executable's own files, so Bun still
			// reads `/$bunfs/` as any absolute directory. A loader child cannot run with it (the loader then imports its
			// bundled modules, which only a compiled executable has), so this child runs `importerPathOf` alone. The test
			// preload drops the variable from a child's environment, so the child gets it explicitly.
			const read = [
				'import * as path from "node:path";',
				`import { importerPathOf } from ${JSON.stringify(IMPORTER_PATH)};`,
				'console.log("OK " + JSON.stringify(path.dirname(importerPathOf("/$bunfs/x.cjs", "./dep.cjs"))));',
			].join("\n");
			const env = { ...process.env, PI_COMPILED: "1" };
			expect(await outcomeOf([process.execPath, "-e", read], dir, env)).toBe("/$bunfs");
		},
		CHILD_TIMEOUT_MS,
	);

	it("reads a Windows base's directory at either separator and keeps its drive, as Bun's resolver does", () => {
		// No Windows build runs this cell, so its expected values are read from Bun's source: `PathName::init`
		// (paths/lib.rs:678-732), its Windows separators (resolve_path.rs:2346-2354) and the drive that a rooted directory
		// takes from the working directory (resolve_path.rs:2495-2520).
		const directoryOf = (base: string, pathImpl: typeof path) =>
			pathImpl.dirname(importerPathOf(base, "./dep.cjs", pathImpl) ?? "");
		const cwd = path.win32.resolve();
		expect(
			Object.fromEntries(
				[
					"C:\\x.cjs",
					"C:\\sub\\x.cjs",
					"C:/sub/x.cjs",
					"D:\\a\\b\\",
					"\\\\host\\share\\x.cjs",
					"\\a\\x.cjs",
					"\\x.cjs",
					"C:x.cjs",
				].map(base => [base, directoryOf(base, path.win32)]),
			),
		).toEqual({
			"C:\\x.cjs": "C:\\",
			"C:\\sub\\x.cjs": "C:\\sub",
			"C:/sub/x.cjs": "C:\\sub",
			"D:\\a\\b\\": "D:\\a",
			"\\\\host\\share\\x.cjs": "\\\\host\\share\\",
			"\\a\\x.cjs": path.win32.resolve("\\a"),
			"\\x.cjs": cwd,
			"C:x.cjs": cwd,
		});
		// On POSIX only `/` separates, so the same drive base names no absolute directory.
		expect(directoryOf("C:\\x.cjs", path.posix)).toBe(path.posix.resolve());
	});

	it(
		"reads a /$bunfs/ base in a compiled executable from its own files first and else from the working directory, as Bun's resolver does",
		async () => {
			// Where `importerDir` is null, Bun's own resolution answers; elsewhere the table resolves from `importerDir`,
			// the directory from which Bun resolved. A table that reads `/$bunfs/` as any absolute directory resolves each
			// request from a directory that Bun does not use. A module or a Worker that the executable loads from disk
			// still gets the executable's own files from Bun. The build takes the options that matter here from the
			// release build (scripts/compile-binary.ts): ES modules, bytecode, code splitting and a root.
			const dir = await writeFixture(standaloneFixture(IMPORTER_PATH));
			const executable = path.join(dir, "standalone");
			const build = Bun.spawn(
				[
					process.execPath,
					"build",
					"--compile",
					"--target=bun",
					"--format=esm",
					"--bytecode",
					"--splitting",
					"--root=.",
					`--outfile=${executable}`,
					"./entry.ts",
					"./dep.cjs",
				],
				{ cwd: dir, stdout: "pipe", stderr: "pipe" },
			);
			const [buildExitCode, buildStderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
			expect(buildExitCode, buildStderr).toBe(0);
			const embedded = { native: "/$bunfs/root/dep.js", importerDir: null };
			expect(await outcomeOf([executable], dir)).toEqual({
				"/$bunfs/root/x.cjs ./dep.cjs": embedded,
				"/$bunfs/root/x.cjs ./dep": embedded,
				"/$bunfs/root/x.cjs ./dep.js": embedded,
				"/$bunfs/root/x.cjs ./dep.json": { native: "<dir>/cwd/dep.json", importerDir: "<dir>/cwd" },
				"/$bunfs/root/x.cjs ./sub\\..\\dep.cjs": embedded,
				"/$bunfs/root/x.cjs ./only.cjs": { native: "<dir>/cwd/only.cjs", importerDir: "<dir>/cwd" },
				"/$bunfs/x.cjs ./dep.cjs": { native: "<dir>/cwd/dep.cjs", importerDir: "<dir>/cwd" },
				"<dir>/x.cjs /$bunfs/root/dep.js": embedded,
				"/$bunfs/root/x.cjs ../..<dir>/dep.cjs": { native: "MODULE_NOT_FOUND", importerDir: "<dir>/cwd" },
				"row.ts on disk": embedded,
				"worker.ts on disk": embedded,
			});
		},
		CHILD_TIMEOUT_MS,
	);

	it(
		"serves a body that a user Module._extensions handler compiles from the module.filename that it assigns",
		async () => {
			const dir = await writeFixture(extensionFixture("<dir>/sub/x.cjs"));
			const native = await runChild("native", dir);
			expect(native).toEqual({ result: { from: "sub", same: true }, runs: { dir: 1, sub: 1 } });
			expect(await runChild("loader", dir)).toEqual(native);
		},
		CHILD_TIMEOUT_MS,
	);

	it(
		"keeps import.meta.require at the filename that a six-argument body starts with, while require follows module.filename",
		async () => {
			const dir = await writeFixture(metaFixture("<dir>/sub/x.cjs"));
			const native = await runChild("native", dir);
			expect(native).toEqual({
				result: { viaMeta: { from: "dir", same: true }, viaRequire: { from: "sub", same: true } },
				runs: { dir: 1, sub: 1 },
			});
			expect(await runChild("loader", dir)).toEqual(native);
		},
		CHILD_TIMEOUT_MS,
	);

	it(
		"gives a body's require and import.meta.require in a graph's context the load's records, which keep working after the graph is disposed",
		async () => {
			// Native Bun gives the host's records: a body's module has no graph, by import() or by require.
			const dir = await writeFixture(graphFixture());
			const native = await runChild("native", dir);
			expect(native).toEqual({
				result: {
					gi: { viaRequire: true, viaMeta: true, keep: true },
					go: { viaRequire: true, viaMeta: true, keep: true },
				},
				runs: { dir: 1, sub: 1, cwd: 1 },
			});
			expect(await runChild("loader", dir)).toEqual(native);
		},
		CHILD_TIMEOUT_MS,
	);

	it(
		"names the load's key in a failed require of a body that keeps the module.filename Bun gave it",
		async () => {
			// A load runs each file under a key of its own, and names the requiring file by that key where Bun names a
			// file that it runs as code, as in a stack frame, so a reader can tell which load's copy failed. Bun's own
			// `require` of a module that Bun made under the key resolves from the key until user code assigns
			// `module.filename`, so the key shows in the message, `referrer` and `requireStack` where native Bun shows
			// the file's path. Because the body's `require` follows `module.filename`, a loader that assigned that path to
			// it would show the path there instead, and fail this cell.
			const dir = await writeFixture(missingFixture());
			const native = await runChild("native", dir);
			expect(native).toEqual({ result: { mi: missing("<dir>/mi.cjs"), mr: missing("<dir>/mr.cjs") }, runs: {} });
			const loader = JSON.stringify(await runChild("loader", dir)).replace(/\?mtime=\d+/g, "?<query>");
			expect(JSON.parse(loader)).toEqual({
				result: { mi: missing("<dir>/mi.cjs?<query>"), mr: missing("<dir>/mr.cjs?<query>") },
				runs: {},
			});
		},
		CHILD_TIMEOUT_MS,
	);

	it(
		"names the load's key in a failed require of a body that a user Module._extensions handler compiles",
		async () => {
			// The table builds this body's `require` on the module that Bun passes it, which Bun made under the key, so
			// the key shows where native Bun shows the file's path, as in the cell above.
			const dir = await writeFixture(extensionMissingFixture());
			const native = await runChild("native", dir);
			expect(native).toEqual({ result: { mh: missing("<dir>/mh.cjs") }, runs: {} });
			const loader = JSON.stringify(await runChild("loader", dir)).replace(/\?mtime=\d+/g, "?<query>");
			expect(JSON.parse(loader)).toEqual({ result: { mh: missing("<dir>/mh.cjs?<query>") }, runs: {} });
		},
		CHILD_TIMEOUT_MS,
	);
});
