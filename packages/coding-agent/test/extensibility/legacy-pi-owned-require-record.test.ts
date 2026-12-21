/**
 * An owned `require` whose target is outside its load's graph goes to the native `require`, which binds the record
 * that R1's rule for unowned calls selects for the target's plain path: the record of a load in flight that tags the
 * file, else of the earliest load whose graph holds it, else Bun's own record of the path. So such a `require` and a
 * `require` of the same plain path from code that no load owns get one record, in either order, and neither makes a
 * record or evaluates the file again.
 *
 * Each fixture has a graph CommonJS file `c.cjs` of load X whose `read()` requires `b.ts` by a computed specifier, so
 * that b.ts is outside X's graph. Load A holds b.ts, and load T, held in flight at its top-level await, tags it. Each
 * evaluation of b.ts logs the key it runs under.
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
		"x.ts": 'export const c = () => require("./c.cjs");\n',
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

/** X's `c.cjs` `read`, a graph CommonJS file's owned `require` of b.ts, which X's graph does not hold. */
async function ownedRead(dir: string): Promise<() => unknown> {
	const x = await loadLegacyPiModule(path.join(dir, "x.ts"), { reload: false });
	assert(isRecord(x) && typeof x.c === "function");
	const c: unknown = x.c();
	assert(isRecord(c) && typeof c.read === "function");
	const read = c.read;
	return () => read();
}

/**
 * Loads A (`reload: false`), X (`reload: false`) and T (default, held in flight at its top-level await), so that T
 * tags b.ts while `run` runs; then releases T.
 */
async function withLoadInFlight(
	dir: string,
	run: (read: () => unknown, tObj: unknown) => Promise<unknown> | unknown,
): Promise<unknown> {
	await loadLegacyPiModule(path.join(dir, "a.ts"), { reload: false });
	const read = await ownedRead(dir);
	const state = stateOf(dir);
	const t = loadLegacyPiModule(path.join(dir, "t.ts"));
	await Promise.race([
		state.entered.promise,
		t.then(() => {
			throw new Error("T did not wait at its top-level await");
		}),
	]);
	try {
		return await run(read, objOf(state.pending));
	} finally {
		state.release.resolve();
		await t;
	}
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

describe("an owned require whose target is outside its load's graph", () => {
	it("gets, after a require of the plain path from code that no load owns, that require's record, T's while T is in flight and tags the file, and makes no record and evaluates the file no more", async () => {
		const dir = await writePackage(true);
		const b = path.join(dir, "b.ts");
		const outcome = await withLoadInFlight(dir, (read, tObj) => {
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
		const outcome = await withLoadInFlight(dir, (read, tObj) => {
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
		const read = await ownedRead(dir);
		const owned = objOf(read());
		const unowned = objOf(hostRequire(path.join(dir, "b.ts")));
		expect({ same: owned === unowned, evaluations: evaluationKeys(dir) }).toEqual({
			same: true,
			evaluations: ["plain"],
		});
	});
});
