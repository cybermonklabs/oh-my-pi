/**
 * R1's seventh difference by the text Bun runs. For a package whose `package.json` has no `exports` map and has
 * both `module` and `main`, a static `import` or a literal `import()` of the package root in a graph file loads
 * `module`, and a computed `import()` loads `main`. Each row's text differs from the one the load's walk read: a
 * user hook's contents, a file edited before Bun fetches it, and a new text of a key fetched again while an old
 * closure of the key still runs. The literal and computed calls of each text stand where the other text has the
 * other form, so a row passes only when each call is judged by the text it runs in.
 */
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const PACKAGE_DIR = path.join(import.meta.dir, "../..");
const COMPAT_PATH = path.join(PACKAGE_DIR, "src/extensibility/plugins/legacy-pi-compat.ts");
const HOOK_CHILD = path.join(import.meta.dir, "../fixtures/legacy-pi-module-field-site/hook-child.ts");

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

/** A new real directory holding `files` and the package `base`, whose root has `module` and `main`. */
async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-module-field-site-")));
	tempRoots.push(dir);
	const all: Record<string, string> = {
		"package.json": JSON.stringify({ name: "module-field-site", type: "module" }),
		"node_modules/base/package.json": JSON.stringify({
			name: "base",
			version: "1.0.0",
			main: "main.cjs",
			module: "module.mjs",
		}),
		"node_modules/base/main.cjs": 'module.exports = { marker: "main.cjs" };\n',
		"node_modules/base/module.mjs": 'export const marker = "module.mjs";\n',
		...files,
	};
	for (const [rel, text] of Object.entries(all)) {
		const abs = path.join(dir, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, text, "utf8");
	}
	return dir;
}

/** Rewrite `file` and move its mtime past any it had, as an edit does. */
async function editFile(file: string, content: string): Promise<void> {
	const before = await fs.stat(file);
	await fs.writeFile(file, content, "utf8");
	const bumped = new Date(Math.ceil(before.mtimeMs) + 2_000);
	await fs.utimes(file, bumped, bumped);
}

async function load(entry: string): Promise<Record<string, unknown>> {
	const loaded = await loadLegacyPiModule(entry);
	assert(isRecord(loaded));
	return loaded;
}

const hostRequire = createRequire(import.meta.url);

const ENTRY_DEFAULT_EXPORT = "export default function (pi) { void pi; }";

/** The text that the walk reads: a literal `import()` on line 2 and a computed one on line 3, at column 25. */
const WALK_TEXT = [
	'const name = ["base"].join("/");',
	'export const a = (await import("base")).marker;',
	"export const b = (await import(name)).marker;",
	'export const s = "no static import";',
	"",
].join("\n");

/**
 * The text that Bun runs instead: the computed `import()` on line 2 and the literal one on line 3, each where
 * {@link WALK_TEXT} has the other form, and a static import of the package root that the walk's text lacks.
 */
function swappedText(nameDeclaration: string): string {
	return [
		`import { marker } from "base"; ${nameDeclaration}`,
		"export const a = (await import(name)).marker;",
		'export const b = (await import("base")).marker;',
		"export const s = marker;",
		"",
	].join("\n");
}

/** What a text of the two forms gives: `a` computed, `b` literal, `s` static. */
const SWAPPED_OUTCOME = { a: "main.cjs", b: "module.mjs", s: "module.mjs" };

/**
 * What each entry exports when a user `onLoad` hook in a child process serves its `hooked.mjs` the swapped text, by
 * the way it serves it: as a string, as bytes, and as TypeScript with the `ts` loader under the `.mjs` path. One
 * child serves every row that reads it.
 */
let hookedOutcomes: Promise<Record<string, unknown>> | undefined;
function hooked(): Promise<Record<string, unknown>> {
	hookedOutcomes ??= (async () => {
		const variants = {
			string: { bytes: false, loader: "js", nameDeclaration: 'const name = ["base"].join("/");' },
			bytes: { bytes: true, loader: "js", nameDeclaration: 'const name = ["base"].join("/");' },
			typescript: { bytes: false, loader: "ts", nameDeclaration: 'const name: string = ["base"].join("/");' },
		} as const;
		const dirs: Record<string, string> = {};
		const spec = [];
		for (const [variant, { bytes, loader, nameDeclaration }] of Object.entries(variants)) {
			const dir = await writePackage({
				"hooked.mjs": WALK_TEXT,
				"index.mjs": ['export { a, b, s } from "./hooked.mjs";', ENTRY_DEFAULT_EXPORT].join("\n"),
			});
			dirs[variant] = dir;
			spec.push({ dir, contents: swappedText(nameDeclaration), bytes, loader });
		}
		const specPath = path.join(dirs.string, "hooks.json");
		await fs.writeFile(specPath, JSON.stringify(spec), "utf8");
		const child = Bun.spawn([process.execPath, HOOK_CHILD, specPath, COMPAT_PATH], {
			cwd: PACKAGE_DIR,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const line = out.split("\n").find(entry => entry.startsWith("OK "));
		if (!line) throw new Error(`child exited ${code} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
		const outcomes = JSON.parse(line.slice("OK ".length)) as Record<string, unknown>;
		return Object.fromEntries(Object.entries(dirs).map(([variant, dir]) => [variant, outcomes[dir]]));
	})();
	return hookedOutcomes;
}

/** `names` of each variant's exports. */
function pick(outcomes: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(outcomes).map(([variant, exported]) => {
			assert(isRecord(exported), `${variant} exported nothing`);
			return [variant, Object.fromEntries(names.map(name => [name, exported[name]]))];
		}),
	);
}

describe("a package root imported from a text other than the walk's", () => {
	it("judges each import() call of a user hook's contents by the contents, served as a string, as bytes and as TypeScript under a .mjs path", async () => {
		const calls = { a: SWAPPED_OUTCOME.a, b: SWAPPED_OUTCOME.b };
		expect(pick(await hooked(), ["a", "b"])).toEqual({ string: calls, bytes: calls, typescript: calls });
	});

	it("loads module for a static import that only a user hook's contents hold", async () => {
		const statics = { s: SWAPPED_OUTCOME.s };
		expect(pick(await hooked(), ["s"])).toEqual({ string: statics, bytes: statics, typescript: statics });
	});

	it("judges each call of a lazily fetched graph file edited after the load by the edited text", async () => {
		const dir = await writePackage({
			"lazy.mjs": WALK_TEXT,
			"index.mjs": ['export const later = () => import("./lazy.mjs");', ENTRY_DEFAULT_EXPORT].join("\n"),
		});
		const mod = await load(path.join(dir, "index.mjs"));
		await editFile(path.join(dir, "lazy.mjs"), swappedText('const name = ["base"].join("/");'));
		assert(typeof mod.later === "function");
		const { a, b, s } = (await mod.later()) as Record<string, unknown>;
		expect({ a, b, s }).toEqual(SWAPPED_OUTCOME);
	});

	it("judges an old closure of a key fetched again by its own text, and the new text's computed call at the old literal's place by the new text", async () => {
		const file = (call: string) => [
			'const name = ["base"].join("/");',
			`export const call = () => import(${call});`,
			"",
		];
		const dir = await writePackage({
			"re.mjs": file('"base"').join("\n"),
			"index.mjs": ['import * as re from "./re.mjs";', "export { re };", ENTRY_DEFAULT_EXPORT].join("\n"),
		});
		const reFile = path.join(dir, "re.mjs");
		const mod = await load(path.join(dir, "index.mjs"));
		const old = mod.re;
		assert(isRecord(old) && typeof old.call === "function");
		const keys = Object.keys(hostRequire.cache).filter(key => key.startsWith(`${reFile}?`));
		expect(keys).toHaveLength(1);
		delete hostRequire.cache[keys[0]];
		await editFile(reFile, file("name").join("\n"));
		const fresh: unknown = await import(keys[0]);
		assert(isRecord(fresh) && typeof fresh.call === "function");
		expect(fresh.call, "the key's new text is a new module").not.toBe(old.call);
		const marker = async (call: () => Promise<unknown>) => {
			const loaded = await call();
			assert(isRecord(loaded));
			return loaded.marker;
		};
		expect({
			freshComputed: await marker(fresh.call as () => Promise<unknown>),
			oldLiteral: await marker(old.call as () => Promise<unknown>),
		}).toEqual({ freshComputed: "main.cjs", oldLiteral: "module.mjs" });
	});
});
