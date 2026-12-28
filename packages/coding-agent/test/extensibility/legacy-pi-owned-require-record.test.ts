/**
 * An owned `require` whose target is outside its load's graph goes to the native `require`, which binds the record
 * that R1's rule for unowned calls selects for the target's plain path: the record of a load in flight that tags the
 * file, else of the earliest load whose graph holds it, else Bun's own record of the path. So such a `require` and a
 * `require` of the same plain path from code that no load owns get one record, in either order, and neither makes a
 * record or evaluates the file again.
 *
 * An import in the own text of a load's file whose target is outside the load's graph gets Bun's own plain-path
 * record, which belongs to that file: code that no load owns still gets the selected load's record by its later import
 * and `require`, as by its earlier ones.
 *
 * The `writePackage` fixture has a graph CommonJS file `c.cjs` of load X whose `read()` requires `b.ts` by a computed
 * specifier, and an `imp()` of x.ts that imports it by a computed specifier, so that b.ts is outside X's graph. With
 * `withLoads`, load A holds b.ts, and load T, held in flight at its top-level await, tags it. Each evaluation of b.ts
 * logs the key it runs under.
 *
 * The `writeCommonJsImportPackage` fixture instead puts the computed `import()` of `b.mjs` or `b.cjs` in an `imp()` of
 * c.cjs, so the import runs in a body that Bun's CommonJS compiler numbered under c.cjs's key in X. It has no load T.
 * Its native twin runs the same steps on the same files with no loader, in a child process that has no fixture state,
 * so b counts its runs in a log of its own.
 */
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

const hostRequire = createRequire(import.meta.url);
const STATE = "omp-owned-require-record";

interface FixtureState {
	/** The `import.meta.url` of each evaluation of b.ts. */
	readonly evaluations: string[];
	readonly entered: PromiseWithResolvers<void>;
	readonly release: PromiseWithResolvers<void>;
	/** T's namespace of b.ts, which T publishes before it waits. */
	pending?: unknown;
}

function stateOf(dir: string): FixtureState {
	const states = Reflect.get(globalThis, Symbol.for(STATE)) as Record<string, FixtureState> | undefined;
	const state = states?.[dir];
	assert(state, `no state for ${dir}`);
	return state;
}

async function writePackage(withLoads: boolean): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-owned-require-record-")));
	tempRoots.push(dir);
	const state = `globalThis[Symbol.for(${JSON.stringify(STATE)})][${JSON.stringify(dir)}]`;
	const files: Record<string, string> = {
		"package.json": JSON.stringify({ name: "owned-require-record", type: "module" }),
		"b.ts": `${state}.evaluations.push(import.meta.url);\nexport const obj = {};\n`,
		"c.cjs": 'module.exports = { read: () => require(["./b", "ts"].join(".")) };\n',
		"x.ts": [
			'export const c = () => require("./c.cjs");',
			'export const imp = () => import(["./b", "ts"].join("."));',
		].join("\n"),
	};
	if (withLoads) {
		files["a.ts"] = 'import * as b from "./b.ts";\nexport { b };\n';
		files["t.ts"] = [
			'import * as b from "./b.ts";',
			`const state = ${state};`,
			"state.pending = b;",
			"state.entered.resolve();",
			"await state.release.promise;",
		].join("\n");
	}
	for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(dir, rel), text, "utf8");
	const states = (Reflect.get(globalThis, Symbol.for(STATE)) ?? {}) as Record<string, FixtureState>;
	states[dir] = { evaluations: [], entered: Promise.withResolvers(), release: Promise.withResolvers() };
	Reflect.set(globalThis, Symbol.for(STATE), states);
	return dir;
}

/** The `obj` export of a module namespace or exports object that a `require` of b.ts returned. */
function objOf(value: unknown): unknown {
	assert(isRecord(value));
	return value.obj;
}

/** X's reaches of b.ts, which X's graph does not hold: a graph CommonJS file's owned `require` and its own `import()`. */
interface OwnReaches {
	readonly read: () => unknown;
	readonly imp: () => Promise<unknown>;
}

async function loadX(dir: string): Promise<OwnReaches> {
	const x = await loadLegacyPiModule(path.join(dir, "x.ts"), { reload: false });
	assert(isRecord(x) && typeof x.c === "function" && typeof x.imp === "function");
	const c: unknown = x.c();
	assert(isRecord(c) && typeof c.read === "function");
	const read = c.read;
	const imp = x.imp;
	return { read: () => read(), imp: async () => imp() };
}

/**
 * Loads A (`reload: false`), X (`reload: false`) and T (default, held in flight at its top-level await), so that T
 * tags b.ts while `run` runs; then releases T.
 */
async function withLoadInFlight<Outcome>(
	dir: string,
	run: (x: OwnReaches, tObj: unknown) => Promise<Outcome> | Outcome,
): Promise<Outcome> {
	await loadLegacyPiModule(path.join(dir, "a.ts"), { reload: false });
	const x = await loadX(dir);
	const state = stateOf(dir);
	const t = loadLegacyPiModule(path.join(dir, "t.ts"));
	await Promise.race([
		state.entered.promise,
		t.then(() => {
			throw new Error("T did not wait at its top-level await");
		}),
	]);
	try {
		return await run(x, objOf(state.pending));
	} finally {
		state.release.resolve();
		await t;
	}
}

/** A's record of b.ts: A is the earliest-started load whose graph holds it. */
async function aObjOf(dir: string): Promise<unknown> {
	const a = await loadLegacyPiModule(path.join(dir, "a.ts"), { reload: false });
	assert(isRecord(a));
	return objOf(a.b);
}

/** What host code's import and `require` of b.ts's plain path get. */
async function hostReaches(b: string): Promise<{ imported: unknown; required: unknown }> {
	return { imported: objOf(await import(b)), required: objOf(hostRequire(b)) };
}

/** The query of each key that b.ts evaluated under, with its rank dropped, or "plain" for its plain path. */
function evaluationKeys(dir: string): string[] {
	return stateOf(dir).evaluations.map(url => new URL(url).search.replace(/=\d+$/, "") || "plain");
}

/** The keys of `file` in `require.cache` that `run` adds. */
function keysAdded(file: string, run: () => void): string[] {
	const keysOf = () => Object.keys(hostRequire.cache).filter(key => key === file || key.startsWith(`${file}?`));
	const before = keysOf();
	run();
	return keysOf().filter(key => !before.includes(key));
}

/** The query of each key of `file` in `require.cache`, with its rank dropped, or "plain" for its plain path, sorted. */
function keyQueries(file: string): string[] {
	return Object.keys(hostRequire.cache)
		.filter(key => key === file || key.startsWith(`${file}?`))
		.map(key => key.slice(file.length).replace(/=\d+$/, "") || "plain")
		.sort();
}

/** What native Bun, with no loader, gives for `script` run in `dir`: the line it prints, parsed. */
async function nativeTwin(dir: string, script: string): Promise<unknown> {
	const child = Bun.spawn([process.execPath, "-e", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = out.split("\n").find(entry => entry.startsWith("OK "));
	if (!line) throw new Error(`native twin exited ${code} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
	return JSON.parse(line.slice("OK ".length));
}

const RUNS = "omp-owned-require-record-runs";

/** A package whose c.cjs, a graph file of load X, imports b.<ext> by a computed specifier, and whose load A holds it. */
async function writeCommonJsImportPackage(ext: "mjs" | "cjs"): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-owned-require-record-")));
	tempRoots.push(dir);
	const files: Record<string, string> = {
		"package.json": JSON.stringify({ name: "owned-require-record", type: "module" }),
		[`b.${ext}`]: [
			`(globalThis[Symbol.for(${JSON.stringify(RUNS)})] ??= []).push(${JSON.stringify(dir)});`,
			ext === "mjs" ? "export const obj = {};" : "exports.obj = {};",
		].join("\n"),
		"c.cjs": `exports.imp = () => import(["./b", ${JSON.stringify(ext)}].join("."));\n`,
		"a.mjs": `import * as b from "./b.${ext}";\nexport { b };\n`,
		"x.mjs": 'import c from "./c.cjs";\nexport const imp = () => c.imp();\n',
	};
	for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(dir, rel), text, "utf8");
	return dir;
}

/** How often the b file of `dir` ran in this process. */
function runsOf(dir: string): number {
	const log: unknown = Reflect.get(globalThis, Symbol.for(RUNS));
	return Array.isArray(log) ? log.filter(entry => entry === dir).length : 0;
}

describe("an owned require whose target is outside its load's graph", () => {
	it("gets, after a require of the plain path from code that no load owns, that require's record, T's while T is in flight and tags the file, and makes no record and evaluates the file no more", async () => {
		const dir = await writePackage(true);
		const b = path.join(dir, "b.ts");
		const outcome = await withLoadInFlight(dir, ({ read }, tObj) => {
			let unowned: unknown;
			let owned: unknown;
			const added = keysAdded(b, () => {
				unowned = objOf(hostRequire(b));
				owned = objOf(read());
			});
			return { unownedIsT: unowned === tObj, ownedIsUnowned: owned === unowned, added };
		});
		expect({ outcome, evaluations: evaluationKeys(dir) }).toEqual({
			outcome: { unownedIsT: true, ownedIsUnowned: true, added: [] },
			evaluations: ["?omp-context", "?mtime"],
		});
	});

	it("gets, before a require of the plain path from code that no load owns, the record that require then gets, T's while T is in flight and tags the file, and makes no record and evaluates the file no more", async () => {
		const dir = await writePackage(true);
		const b = path.join(dir, "b.ts");
		const outcome = await withLoadInFlight(dir, ({ read }, tObj) => {
			let owned: unknown;
			let unowned: unknown;
			const added = keysAdded(b, () => {
				owned = objOf(read());
				unowned = objOf(hostRequire(b));
			});
			return { ownedIsT: owned === tObj, unownedIsOwned: unowned === owned, added };
		});
		expect({ outcome, evaluations: evaluationKeys(dir) }).toEqual({
			outcome: { ownedIsT: true, unownedIsOwned: true, added: [] },
			evaluations: ["?omp-context", "?mtime"],
		});
	});

	it("gets Bun's own record of the plain path, the one a require from code that no load owns gets, where no load holds or tags the file", async () => {
		const dir = await writePackage(false);
		const { read } = await loadX(dir);
		const owned = objOf(read());
		const unowned = objOf(hostRequire(path.join(dir, "b.ts")));
		expect({ same: owned === unowned, evaluations: evaluationKeys(dir) }).toEqual({
			same: true,
			evaluations: ["plain"],
		});
	});
});

describe("code that no load owns, after a load's own import of a file outside its graph", () => {
	it("gets by its import and its require T's record while T is in flight and tags the file, not the plain-path record that X's own import made, and makes no record and evaluates the file no more", async () => {
		const dir = await writePackage(true);
		const b = path.join(dir, "b.ts");
		const outcome = await withLoadInFlight(dir, async ({ imp }, tObj) => {
			const own = objOf(await imp());
			const keys = keyQueries(b);
			const host = await hostReaches(b);
			return {
				ownIsT: own === tObj,
				importedIsT: host.imported === tObj,
				requiredIsT: host.required === tObj,
				added: keyQueries(b).filter(key => !keys.includes(key)),
			};
		});
		expect({ outcome, evaluations: evaluationKeys(dir), keys: keyQueries(b) }).toEqual({
			outcome: { ownIsT: false, importedIsT: true, requiredIsT: true, added: [] },
			evaluations: ["?omp-context", "?mtime", "plain"],
			keys: ["?mtime", "?omp-context", "plain"],
		});
	});

	it("gets by its import and its require the earliest-started holder's record, A's, once T's flight has ended, not the plain-path record that X's own import made, and evaluates the file no more", async () => {
		const dir = await writePackage(true);
		const b = path.join(dir, "b.ts");
		const own = await withLoadInFlight(dir, async ({ imp }) => objOf(await imp()));
		const aObj = await aObjOf(dir);
		const host = await hostReaches(b);
		expect({
			ownIsA: own === aObj,
			importedIsA: host.imported === aObj,
			requiredIsA: host.required === aObj,
			evaluations: evaluationKeys(dir),
			keys: keyQueries(b),
		}).toEqual({
			ownIsA: false,
			importedIsA: true,
			requiredIsA: true,
			evaluations: ["?omp-context", "?mtime", "plain"],
			keys: ["?mtime", "?omp-context", "plain"],
		});
	});

	it("keeps T's record by its import and its require while X's own import, after them, still gets its plain-path record, which X gets again once T's flight has ended, and evaluates the file no more", async () => {
		const dir = await writePackage(true);
		const b = path.join(dir, "b.ts");
		const { outcome, own, imp } = await withLoadInFlight(dir, async ({ imp }, tObj) => {
			const before = await hostReaches(b);
			const own = objOf(await imp());
			const after = await hostReaches(b);
			return {
				outcome: {
					beforeIsT: before.imported === tObj && before.required === tObj,
					ownIsT: own === tObj,
					afterIsT: after.imported === tObj && after.required === tObj,
				},
				own,
				imp,
			};
		});
		const ownAgain = objOf(await imp());
		expect({
			outcome,
			ownAgainIsOwn: ownAgain === own,
			evaluations: evaluationKeys(dir),
			keys: keyQueries(b),
		}).toEqual({
			outcome: { beforeIsT: true, ownIsT: false, afterIsT: true },
			ownAgainIsOwn: true,
			evaluations: ["?omp-context", "?mtime", "plain"],
			keys: ["?mtime", "?omp-context", "plain"],
		});
	});

	for (const ext of ["mjs", "cjs"] as const) {
		it(`keeps A's record of b.${ext} by its import and its require, before and after a computed import() in X's graph CommonJS file, which gets the plain-path record that native Bun gives it, and b.${ext} runs once more for it`, async () => {
			const dir = await writeCommonJsImportPackage(ext);
			const b = path.join(dir, `b.${ext}`);
			const twin = await nativeTwin(
				dir,
				[
					'const a = await import("./a.mjs");',
					'const x = await import("./x.mjs");',
					`const b = ${JSON.stringify(b)};`,
					"const reaches = async () => ({ imported: (await import(b)).obj, required: require(b).obj });",
					"const before = await reaches();",
					"const own = (await x.imp()).obj;",
					"const after = await reaches();",
					"const outcome = {",
					"	beforeIsA: before.imported === a.b.obj && before.required === a.b.obj,",
					"	ownIsA: own === a.b.obj,",
					"	ownIsPlain: own === require.cache[b]?.exports.obj,",
					"	afterIsA: after.imported === a.b.obj && after.required === a.b.obj,",
					`	runs: globalThis[Symbol.for(${JSON.stringify(RUNS)})].length,`,
					"};",
					'console.log("OK " + JSON.stringify(outcome));',
				].join("\n"),
			);
			expect(twin).toEqual({ beforeIsA: true, ownIsA: true, ownIsPlain: true, afterIsA: true, runs: 1 });
			assert(isRecord(twin));
			const a = await loadLegacyPiModule(path.join(dir, "a.mjs"), { reload: false });
			assert(isRecord(a));
			const aObj = objOf(a.b);
			const x = await loadLegacyPiModule(path.join(dir, "x.mjs"), { reload: false });
			assert(isRecord(x) && typeof x.imp === "function");
			const before = await hostReaches(b);
			const own = objOf(await x.imp());
			const after = await hostReaches(b);
			const plain = hostRequire.cache[b];
			expect<unknown>({
				outcome: {
					beforeIsA: before.imported === aObj && before.required === aObj,
					ownIsA: own === aObj,
					ownIsPlain: plain !== undefined && own === objOf(plain.exports),
					afterIsA: after.imported === aObj && after.required === aObj,
					runs: runsOf(dir),
				},
				keys: keyQueries(b),
			}).toEqual({
				outcome: { ...twin, ownIsA: false, runs: 2 },
				keys: ["?omp-context", "plain"],
			});
		});
	}
});
