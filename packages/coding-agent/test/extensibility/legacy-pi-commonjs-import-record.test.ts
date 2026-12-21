/**
 * An `import()` in a graph CommonJS file of a load runs in the frame of the loader's own CommonJS evaluator, which
 * Bun did not number under the file's key. A relative `import()` of a graph ES file from there gets the load's record
 * of that file: the object that another graph file's static import of it binds in that load, evaluated once per load,
 * as native Bun gives one record for both. Two default loads of one entry tell the load's record from the one that an
 * import of the file's plain path selects, which is the first load's. Each `import()` runs from the body while the
 * load evaluates it, and from a function that the body exported, called after both loads; one spells its specifier,
 * one computes it.
 */
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-commonjs-import-record-")));
	tempRoots.push(dir);
	for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(dir, rel), text, "utf8");
	return dir;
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

const EVALUATIONS = "omp-commonjs-import-record-evaluations";

const FILES = {
	"package.json": JSON.stringify({ name: "commonjs-import-record", type: "module" }),
	"e.mjs": [
		`const log = (globalThis[Symbol.for(${JSON.stringify(EVALUATIONS)})] ??= []);`,
		"log.push(import.meta.dir);",
		'export const marker = "e";',
	].join("\n"),
	"c.cjs": [
		'const name = ["./e", "mjs"].join(".");',
		'exports.atLoad = import("./e.mjs");',
		"exports.atLoadComputed = import(name);",
		'exports.later = () => import("./e.mjs");',
		"exports.laterComputed = () => import(name);",
	].join("\n"),
	"index.mjs": [
		'import * as e from "./e.mjs";',
		'import c from "./c.cjs";',
		"export const fromStatic = e;",
		"export const atLoad = await c.atLoad;",
		"export const atLoadComputed = await c.atLoadComputed;",
		"export const later = c.later;",
		"export const laterComputed = c.laterComputed;",
		"export default function (pi) { void pi; }",
	].join("\n"),
};

/** Whether each `import()` of c.cjs gave `mod`'s own record of e.mjs, the one its static import binds. */
async function identities(mod: Record<string, unknown>): Promise<Record<string, boolean>> {
	assert(typeof mod.later === "function" && typeof mod.laterComputed === "function");
	const later: unknown = await mod.later();
	const laterComputed: unknown = await mod.laterComputed();
	return {
		atLoad: mod.atLoad === mod.fromStatic,
		atLoadComputed: mod.atLoadComputed === mod.fromStatic,
		later: later === mod.fromStatic,
		laterComputed: laterComputed === mod.fromStatic,
	};
}

/** How often e.mjs of `dir` was evaluated in this process. */
function evaluations(dir: string): number {
	const log: unknown = Reflect.get(globalThis, Symbol.for(EVALUATIONS));
	return Array.isArray(log) ? log.filter(entry => entry === dir).length : 0;
}

describe("a relative import() in a graph CommonJS file of a load", () => {
	it("gets the load's own record of a graph ES file, the static import's, from the body and from a function it exported, evaluated once per load, as native Bun gives one record", async () => {
		const dir = await writePackage(FILES);
		const twin = await nativeTwin(
			dir,
			[
				'const mod = await import("./index.mjs");',
				"const later = await mod.later();",
				"const laterComputed = await mod.laterComputed();",
				"const identities = {",
				"	atLoad: mod.atLoad === mod.fromStatic,",
				"	atLoadComputed: mod.atLoadComputed === mod.fromStatic,",
				"	later: later === mod.fromStatic,",
				"	laterComputed: laterComputed === mod.fromStatic,",
				"};",
				`const evaluations = globalThis[Symbol.for(${JSON.stringify(EVALUATIONS)})].length;`,
				'console.log("OK " + JSON.stringify({ identities, evaluations }));',
			].join("\n"),
		);
		const allSame = { atLoad: true, atLoadComputed: true, later: true, laterComputed: true };
		expect(twin).toEqual({ identities: allSame, evaluations: 1 });
		const first = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		const second = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		assert(isRecord(first) && isRecord(second));
		expect(second.fromStatic, "each default load has its own record of e.mjs").not.toBe(first.fromStatic);
		expect({ first: await identities(first), second: await identities(second) }).toEqual({
			first: allSame,
			second: allSame,
		});
		expect(evaluations(dir), "e.mjs runs once in each load").toBe(2);
	});
});
