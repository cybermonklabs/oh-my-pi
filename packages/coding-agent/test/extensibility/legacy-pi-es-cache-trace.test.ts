import { afterAll, expect, it } from "bun:test";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// A trace, not a row: what Bun's require cache holds for a CommonJS file that an
// ES entry imports and then requires, native and through the loader, under both
// key families. It asserts only that each side produced its record.
const hostRequire = createRequire(import.meta.url);
const nativeImport = new Function("p", "return import(p)") as (p: string) => Promise<unknown>;
const roots: string[] = [];
afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

const FILES = {
	"package.json": JSON.stringify({ name: "trace", version: "1.0.0", type: "module" }),
	"dep.cjs": 'module.exports = { name: "dep", obj: {} };',
	"reader.cjs": [
		"module.exports = (file, returned) => {",
		"  const cache = require.cache;",
		"  return Object.keys(cache).filter(k => k === file || k.startsWith(file + '?')).map(k => ({",
		"    key: k, holdsReturned: cache[k] && cache[k].exports === returned,",
		"    tag: cache[k] && Object.prototype.toString.call(cache[k].exports),",
		"  }));",
		"};",
	].join("\n"),
	"entry.mjs": [
		'import * as ns from "./dep.cjs";',
		'import reader from "./reader.cjs";',
		"export { ns, reader };",
		'export const viaRequire = () => import.meta.require("./dep.cjs");',
		"export const key = import.meta.url;",
	].join("\n"),
};

async function writeRoot(): Promise<string> {
	const root = await fs.promises.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "omp-es-cache-trace-"));
	roots.push(root);
	for (const [name, content] of Object.entries(FILES)) await Bun.write(path.join(root, name), content);
	return fs.promises.realpath(root);
}

function describeRecord(record: NodeJS.Module | undefined, returned: unknown, namespaceDefault: unknown): unknown {
	if (!record) return null;
	return {
		tag: Object.prototype.toString.call(record.exports),
		holdsReturned: record.exports === returned,
		holdsNamespaceDefault: record.exports === namespaceDefault,
		loaded: record.loaded,
		id: typeof record.id === "string" ? record.id.replace(/=\d+$/, "=<rank>") : record.id,
		exportKeys: record.exports && typeof record.exports === "object" ? Object.keys(record.exports) : null,
	};
}

async function side(name: string, mod: Record<string, unknown>, root: string): Promise<unknown> {
	const file = path.join(root, "dep.cjs");
	const ns = mod.ns as Record<string, unknown>;
	const returned = (mod.viaRequire as () => unknown)();
	const hostKeys = Object.keys(hostRequire.cache).filter(k => k === file || k.startsWith(`${file}?`));
	return {
		side: name,
		returnedIsNamespaceDefault: returned === ns.default,
		host: hostKeys.map(k => ({
			key: k.replace(root, "<root>").replace(/=\d+$/, "=<rank>"),
			record: describeRecord(hostRequire.cache[k], returned, ns.default),
		})),
		graphReader: ((mod.reader as (f: string, r: unknown) => { key: string }[])(file, returned) ?? []).map(entry => ({
			...entry,
			key: entry.key.replace(root, "<root>").replace(/=\d+$/, "=<rank>"),
		})),
	};
}

it("traces the require-cache record of a CommonJS file an ES entry imports and then requires", async () => {
	const records: unknown[] = [];
	const nativeRoot = await writeRoot();
	records.push(
		await side(
			"native",
			(await nativeImport(path.join(nativeRoot, "entry.mjs"))) as Record<string, unknown>,
			nativeRoot,
		),
	);
	for (const [family, options] of [
		["mtime", {}],
		["omp-context", { reload: false }],
	] as const) {
		const root = await writeRoot();
		const mod = (await loadLegacyPiModule(path.join(root, "entry.mjs"), options)) as Record<string, unknown>;
		records.push(await side(`loader ${family}`, mod, root));
	}
	const text = JSON.stringify({ bun: { version: Bun.version, revision: Bun.revision }, records }, null, 1);
	console.log(`<<omp-es-cache-trace>>\n${text}`);
	const out = process.env.OMP_TEST_ES_CACHE_TRACE_OUT;
	if (out) await Bun.write(out, `${text}\n`);
	expect(records).toHaveLength(3);
});
