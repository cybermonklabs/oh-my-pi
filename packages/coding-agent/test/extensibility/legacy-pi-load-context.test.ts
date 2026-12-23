import type { BunFile } from "bun";
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { Type as TypeBoxShimType } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-typebox";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	ASSET_IMPORTS,
	ASSET_LAYOUT,
	ASSET_MEMBERS,
	ASSET_PLAN,
	ASSET_READING_NAMES,
	ASSET_TARGET_NAMES,
	type AssetMember,
	COLLIDING_DECLARATION,
	DECOY_VALUES,
	ERASED_CONTROLS,
	ERASED_FORMS,
	ERASED_PLAN,
	ERASED_POSITIONS,
	type ErasedForm,
	EXCLUSION_KINDS,
	HYGIENE_CASES,
	HYGIENE_CLASS_KEYS,
	HYGIENE_CLASSES,
	HYGIENE_MEMBERSHIP,
	HYGIENE_PLAN,
	literalAssetDriver,
	literalAssetEntry,
	literalAssetModule,
	logOf,
	MANIFEST_KEYS,
	MANIFEST_MEMBERS,
	type MembershipSignal,
	type RepairStep,
	RETRY_MEMBERS,
	RETRY_STAGES,
	type RetryMember,
} from "../fixtures/legacy-pi-load-context/family-tables";
import {
	DENIED_CODES,
	type Outcome,
	RECORD_MARKER,
	type Side,
	type UnreadableRecord,
	type UnreadableSpec,
} from "../fixtures/legacy-pi-load-context/unreadable-child";

// The v18 group names are
// frozen external selectors. Only the public loader is used, including at the
// before-controls. Each parameterized title identifies a real fixture execution.
const roots: string[] = [];
const LOG = "omp.test.load-context.v50";
const hostRequire = createRequire(import.meta.url);
// Deliberately native runtime boundaries: neither function is rewritten by a graph.
const nativeImport = new Function("p", "options", "return import(p, options)") as (
	p: string,
	options?: unknown,
) => Promise<unknown>;

type Mod = Record<string, unknown>;
type Kind = "es" | "cjs";
type Mode = "default" | "memo";
interface Event {
	file: string;
	version: string;
	phase: "start" | "complete" | "failed";
	key: string;
}
interface Gate {
	entered: { promise: Promise<void>; resolve(): void };
	release: { promise: Promise<void>; resolve(): void };
	pending?: Mod;
}
interface State {
	events: Event[];
	gates: Record<string, Gate>;
	observations: unknown[];
}
const states = new Map<string, State>();
function state(id: string): State {
	let value = states.get(id);
	if (!value) {
		value = { events: [], gates: {}, observations: [] };
		states.set(id, value);
		Reflect.set(globalThis, Symbol.for(`${LOG}.${id}`), value);
	}
	return value;
}
function ref(id: string): string {
	state(id);
	return `globalThis[Symbol.for(${JSON.stringify(`${LOG}.${id}`)})]`;
}
function event(id: string, file: string, kind: Kind, version = "v1", phase = "complete"): string {
	return `${ref(id)}.events.push({file:${JSON.stringify(file)},version:${JSON.stringify(version)},phase:${JSON.stringify(phase)},key:${kind === "es" ? "import.meta.url" : "new Error().stack"}});`;
}
function events(id: string, file: string, phase: Event["phase"] = "complete"): Event[] {
	return state(id).events.filter(e => e.file === file && e.phase === phase);
}
function source(id: string, file: string, kind: Kind = "es", version = "v1", extra = ""): string {
	const body = `{obj:{},version:${JSON.stringify(version)},physical:${kind === "es" ? "import.meta.path" : "__filename"}}`;
	return [
		event(id, file, kind, version),
		kind === "es"
			? `export const value=${body}; export const obj=value.obj; export const version=value.version; export default value;`
			: `module.exports=${body};`,
		extra,
	].join("\n");
}
function record(value: unknown): Mod {
	assert(isRecord(value), "fixture reach must return a module record");
	return value;
}
function call(mod: Mod, name: string, ...args: unknown[]): unknown {
	const fn = mod[name];
	assert(typeof fn === "function", `fixture exports ${name}`);
	return Reflect.apply(fn, undefined, args);
}
function valueOf(namespace: unknown, kind: Kind): Mod {
	const mod = record(namespace);
	return kind === "cjs" ? record(mod.default) : mod;
}
async function load(entry: string, mode: Mode = "default"): Promise<Mod> {
	return record(await loadLegacyPiModule(entry, mode === "memo" ? { reload: false } : {}));
}
async function writePackage(files: Record<string, string | Uint8Array>): Promise<string> {
	const root = await fs.promises.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "omp-context-v50-"));
	roots.push(root);
	for (const [name, content] of Object.entries(files)) await Bun.write(path.join(root, name), content);
	return fs.promises.realpath(root);
}
async function editFile(file: string, content: string | Uint8Array): Promise<void> {
	const before = await fs.promises.stat(file);
	await Bun.write(file, content);
	const next = new Date(Math.ceil(before.mtimeMs) + 2_000);
	await fs.promises.utimes(file, next, next);
}
function pkg(name = "fixture", extra: Mod = {}): string {
	return JSON.stringify({ name, version: "1.0.0", type: "module", ...extra });
}
function rank(key: string): number | null {
	const match = /[?&](?:mtime|omp-context)=(\d+)/.exec(key);
	return match ? Number(match[1]) : null;
}
function codeKeys(file: string): string[] {
	return Object.keys(hostRequire.cache).filter(key => key === file || key.startsWith(`${file}?`));
}
function gate(id: string, name: string): Gate {
	const value = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
	state(id).gates[name] = value;
	return value;
}
function heldCode(id: string, name: string, declarations: string, published: string): string {
	return `${declarations}\nconst g=${ref(id)}.gates[${JSON.stringify(name)}];g.pending={${published}};g.entered.resolve();await g.release.promise;`;
}
async function held(id: string, name: string, entry: string, mode: Mode = "default") {
	const g = gate(id, name);
	const settled = load(entry, mode);
	try {
		await Promise.race([
			g.entered.promise,
			settled.then(() => {
				throw new Error(`${name} did not enter its TLA barrier`);
			}),
		]);
		return { pending: record(g.pending), settled, release: () => g.release.resolve() };
	} catch (error) {
		g.release.resolve();
		throw error;
	}
}
async function outcome(
	run: () => unknown | Promise<unknown>,
): Promise<{ ok: boolean; value?: unknown; error?: unknown }> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		return { ok: false, error };
	}
}
function errorClass(error: unknown): string {
	return error instanceof Error ? error.constructor.name : typeof error;
}
function readCounter(root: string) {
	const counts = new Map<string, { async: number; sync: number }>();
	const bump = (file: unknown, kind: "async" | "sync") => {
		const name = file instanceof URL ? url.fileURLToPath(file) : typeof file === "string" ? file : "";
		if (!name.startsWith(`${root}${path.sep}`)) return;
		const old = counts.get(name) ?? { async: 0, sync: 0 };
		old[kind]++;
		counts.set(name, old);
	};
	const originalFile = Bun.file;
	const originalRead = fs.readFileSync;
	const fileSpy = spyOn(Bun, "file").mockImplementation(
		new Proxy(originalFile, {
			apply(target, receiver, args) {
				const file: BunFile = Reflect.apply(target, receiver, args);
				if (typeof args[0] !== "string" || !args[0].startsWith(`${root}${path.sep}`)) return file;
				const text = file.text.bind(file);
				file.text = () => {
					bump(args[0], "async");
					return text();
				};
				return file;
			},
		}),
	);
	const syncSpy = spyOn(fs, "readFileSync").mockImplementation(
		new Proxy(originalRead, {
			apply(target, receiver, args) {
				bump(args[0], "sync");
				return Reflect.apply(target, receiver, args);
			},
		}),
	);
	return {
		counts,
		snapshot: () => JSON.stringify([...counts].sort(([a], [b]) => a.localeCompare(b))),
		restore() {
			syncSpy.mockRestore();
			fileSpy.mockRestore();
		},
	};
}
function preparationGate(filePath: string, failure?: Error) {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const original = Bun.file;
	let reads = 0;
	Bun.file = new Proxy(original, {
		apply(target, receiver, args) {
			const file: BunFile = Reflect.apply(target, receiver, args);
			if (args[0] !== filePath) return file;
			const text = file.text.bind(file);
			file.text = async () => {
				const body = await text();
				reads++;
				entered.resolve();
				await resume.promise;
				if (failure) throw failure;
				return body;
			};
			return file;
		},
	});
	let restored = false;
	return {
		entered: entered.promise,
		release: () => resume.resolve(),
		reads: () => reads,
		restore() {
			if (!restored) {
				Bun.file = original;
				restored = true;
			}
		},
	};
}
afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
	for (const id of states.keys()) Reflect.deleteProperty(globalThis, Symbol.for(`${LOG}.${id}`));
});

describe("v18 contexts", () => {
	let cell = 0;
	for (const place of ["relative", "node_modules", "workspace"] as const)
		for (const kind of ["cjs", "es"] as const)
			for (const prep of ["AX", "XA"] as const)
				for (const first of ["A", "X"] as const)
					for (const acquire of ["require", "import"] as const) {
						const id = `C${++cell}`;
						it(`inventories context/key/kind transitions ${id} ${place}/${kind}/prepare-${prep}/execute-${first}/${acquire}`, async () => {
							const ext = kind === "cjs" ? "cjs" : "ts";
							const cFile =
								place === "relative"
									? `c.${ext}`
									: `${place === "workspace" ? "packages" : "node_modules"}/shared/c.${ext}`;
							const cName = place === "relative" ? `./${cFile}` : "shared";
							const bName = place === "relative" ? "./b.ts" : "../../b.ts";
							const cBody = `${event(id, "C", kind)}\n${kind === "cjs" ? `module.exports={obj:{},read:()=>require([${JSON.stringify(bName.slice(0, -3))},"ts"].join("."))};` : `export const obj={};export const read=()=>require([${JSON.stringify(bName.slice(0, -3))},"ts"].join("."));`}`;
							const reach = `export const getC=()=>require(${JSON.stringify(cName)});export const importC=()=>import(${JSON.stringify(cName)});export const key=import.meta.url;`;
							const root = await writePackage({
								"package.json": pkg(id),
								"b.ts": source(id, "B"),
								[cFile]: cBody,
								"a.ts": `import * as b from "./b.ts";export {b};${reach}`,
								"x.ts": reach,
								"t.ts": heldCode(id, "T", 'import * as b from "./b.ts";export {b};', "b"),
								...(place === "relative"
									? {}
									: { [`${path.dirname(cFile)}/package.json`]: pkg("shared", { exports: `./c.${ext}` }) }),
							});
							if (place === "workspace") {
								await fs.promises.mkdir(path.join(root, "node_modules"));
								await fs.promises.symlink(
									path.join(root, "packages/shared"),
									path.join(root, "node_modules/shared"),
									"dir",
								);
							}
							const entries: Record<string, Mod> = {};
							for (const who of prep)
								entries[who] = await load(path.join(root, `${who.toLowerCase()}.ts`), "memo");
							expect(events(id, "C"), `${id}: discovery does not execute C`).toEqual([]);
							const t = await held(id, "T", path.join(root, "t.ts"));
							try {
								const cs: Record<string, Mod> = {};
								for (const who of [first, first === "A" ? "X" : "A"]) {
									cs[who] =
										acquire === "require"
											? record(call(entries[who], "getC"))
											: valueOf(await call(entries[who], "importC"), kind);
								}
								expect(cs.A.obj, `${id}: A.C differs from X.C`).not.toBe(cs.X.obj);
								expect(events(id, "C"), `${id}: separate once-per-context C bodies`).toHaveLength(2);
								const check = () => {
									const before = events(id, "B").length;
									expect(record(call(cs.A, "read")).obj, `${id}: A knows B`).toBe(record(entries.A.b).obj);
									const sameMoment = record(hostRequire(path.join(root, "b.ts")));
									expect(record(call(cs.X, "read")).obj, `${id}: X uses same-moment native B`).toBe(
										sameMoment.obj,
									);
									expect(events(id, "B")).toHaveLength(before);
								};
								check();
								t.release();
								await t.settled;
								check();
								await editFile(path.join(root, "b.ts"), source(id, "B", "es", "v2"));
								const next = await load(path.join(root, "a.ts"));
								const nextC =
									acquire === "require"
										? record(call(next, "getC"))
										: valueOf(await call(next, "importC"), kind);
								expect(nextC.obj).not.toBe(cs.A.obj);
								expect(record(call(nextC, "read")).obj).toBe(record(next.b).obj);
								expect(record(next.b).version).toBe("v2");
								check();
								expect(events(id, "C")).toHaveLength(3);
							} finally {
								t.release();
								await t.settled;
							}
						});
					}

	for (const n of [1, 2, 4, 5] as const)
		it(`M${n} canonical memo keeps one graph while edits and other entries create independent contexts`, async () => {
			const id = `M${n}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"b.ts": source(id, "B"),
				"e.ts":
					'import * as b from "./b.ts";export {b};export const version="v1";export const key=import.meta.url;',
				"x.ts": 'export * from "./e.ts";',
			});
			const entry = path.join(root, "e.ts");
			const alias = path.join(root, "alias.ts");
			if (n === 2) await fs.promises.symlink(entry, alias);
			const reads = readCounter(root);
			try {
				const a = await load(entry, "memo");
				const firstReads = reads.snapshot();
				await editFile(
					entry,
					'import * as b from "./b.ts";export {b};export const version="v2";export const key=import.meta.url;',
				);
				await editFile(path.join(root, "b.ts"), source(id, "B", "es", "v2"));
				if (n === 4) {
					const x = await load(path.join(root, "x.ts"), "memo");
					expect(record(x.b).obj).not.toBe(record(a.b).obj);
					expect(x.version).toBe("v2");
				} else if (n === 5) {
					const fresh = await load(entry);
					expect(fresh.version).toBe("v2");
					expect(record(fresh.b).version).toBe("v2");
					expect(record(fresh.b).obj).not.toBe(record(a.b).obj);
				}
				const beforeRepeat = reads.snapshot();
				const again = await load(n === 2 ? alias : entry, "memo");
				expect(reads.snapshot(), `${id}: both async and synchronous reads remain unchanged`).toBe(beforeRepeat);
				expect(again).toBe(a);
				expect(again.version).toBe("v1");
				expect(record(again.b).version).toBe("v1");
				expect(rank(String(again.key))).toBe(rank(String(a.key)));
				expect(events(id, "B")).toHaveLength(n === 4 || n === 5 ? 2 : 1);
				if (n === 1 || n === 2) expect(reads.snapshot()).toBe(firstReads);
			} finally {
				reads.restore();
			}
		});

	it("M3 concurrent canonical entry callers join its one pending TLA import and graph walk", async () => {
		const id = "M3";
		const root = await writePackage({
			"package.json": pkg(id),
			"b.ts": source(id, "B"),
			"e.ts": heldCode(
				id,
				"E",
				`${event(id, "E", "es")}import * as b from "./b.ts";export {b};export const key=import.meta.url;`,
				"b,key",
			),
		});
		const reads = readCounter(root);
		const g = gate(id, "E");
		const first = load(path.join(root, "e.ts"), "memo");
		let second: Promise<Mod> | undefined;
		try {
			await Promise.race([g.entered.promise, first]);
			const snapshot = reads.snapshot();
			second = load(path.join(root, "e.ts"), "memo");
			g.release.resolve();
			const [a, b] = await Promise.all([first, second]);
			expect(reads.snapshot(), "M3: joining never prepares again").toBe(snapshot);
			expect(a).toBe(b);
			expect(events(id, "E")).toHaveLength(1);
			expect(events(id, "B")).toHaveLength(1);
		} finally {
			g.release.resolve();
			await Promise.allSettled([first, ...(second ? [second] : [])]);
			reads.restore();
		}
	});

	it("M8 preflight failures check twice, read no graph, and allocate no rank", async () => {
		const root = await writePackage({
			"package.json": pkg("M8"),
			"ok.ts": "export const key=import.meta.url;",
			"next.ts": "export const key=import.meta.url;",
			"bad?.ts": "export {};",
		});
		const clock = spyOn(Date, "now").mockReturnValue(Date.now());
		const reads = readCounter(root);
		try {
			const before = await load(path.join(root, "ok.ts"), "memo");
			const snapshot = reads.snapshot();
			const errors: unknown[] = [];
			for (let i = 0; i < 2; i++) {
				const result = await outcome(() => load(path.join(root, "bad?.ts"), "memo"));
				expect(result.ok).toBe(false);
				expect(record(result.error).name).toBe("UnloadableModulePathError");
				expect(reads.snapshot()).toBe(snapshot);
				errors.push(result.error);
			}
			expect(errors[0], "M8: each explicit call performs preflight again").not.toBe(errors[1]);
			const next = await load(path.join(root, "next.ts"), "memo");
			expect(rank(String(next.key)), "M8: failed preflight consumes no rank").toBe(
				Number(rank(String(before.key))) + 1,
			);
		} finally {
			reads.restore();
			clock.mockRestore();
		}
	});

	for (const failure of ["parse", "read"] as const)
		it(`M9.${failure} joined preparation failures share one walk/error and recovery gets a new memo`, async () => {
			const id = `M9.${failure}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"e.ts": `${event(id, "E", "es")}export const lazy=()=>import("./bad.ts");export const key=import.meta.url;`,
				"bad.ts": failure === "parse" ? "export const broken = ;" : source(id, "BAD"),
				"rank.ts": "export const key=import.meta.url;",
			});
			const reads = readCounter(root);
			const injected = new Error(`${id}: injected EIO`);
			const clock = spyOn(Date, "now").mockReturnValue(Date.now());
			const pending: Promise<unknown>[] = [];
			const g = preparationGate(path.join(root, "bad.ts"), failure === "read" ? injected : undefined);
			try {
				const first = outcome(() => load(path.join(root, "e.ts"), "memo"));
				pending.push(first);
				await Promise.race([g.entered, first]);
				const second = outcome(() => load(path.join(root, "e.ts"), "memo"));
				pending.push(second);
				g.release();
				const [a, b] = await Promise.all([first, second]);
				expect(a.ok).toBe(false);
				expect(b.ok).toBe(false);
				expect(
					{ reads: g.reads(), sameError: a.error === b.error },
					`${id}: one failed causal walk, including error identity`,
				).toEqual({ reads: 1, sameError: true });
				for (const name of ["e.ts", "bad.ts"])
					expect(reads.counts.get(path.join(root, name))?.async, `${id}: ${name} is read by one preparation`).toBe(
						1,
					);
				expect(events(id, "E")).toEqual([]);
				expect(codeKeys(path.join(root, "e.ts"))).toEqual([]);
				g.restore();
				const intervening = await load(path.join(root, "rank.ts"), "memo");
				await editFile(path.join(root, "bad.ts"), source(id, "BAD", "es", "fixed"));
				const fixed = await load(path.join(root, "e.ts"), "memo");
				expect(rank(String(fixed.key))).toBe(Number(rank(String(intervening.key))) + 1);
				const body = record(await call(fixed, "lazy"));
				expect(body.version).toBe("fixed");
				const snapshot = reads.snapshot();
				expect(await load(path.join(root, "e.ts"), "memo")).toBe(fixed);
				expect(reads.snapshot()).toBe(snapshot);
				expect(events(id, "BAD")).toHaveLength(1);
				expect(events(id, "E")).toHaveLength(1);
			} finally {
				g.release();
				await Promise.allSettled(pending);
				g.restore();
				reads.restore();
				clock.mockRestore();
			}
		});

	for (const failure of ["parse", "read"] as const)
		it(`M10.${failure} a private failed preparation never owns the host record or retains its rank`, async () => {
			const id = `M10.${failure}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"c.ts": source(id, "C"),
				"bad.ts": failure === "parse" ? "export const broken = ;" : "export {};",
				"e.ts": `${event(id, "E", "es")}export const bad=()=>import("./bad.ts");export const c=()=>import("./c.ts");export const key=import.meta.url;`,
				"x.ts": "export const key=import.meta.url;",
			});
			const clock = spyOn(Date, "now").mockReturnValue(Date.now());
			const g = preparationGate(
				path.join(root, "bad.ts"),
				failure === "read" ? new Error("injected EIO") : undefined,
			);
			const pending = outcome(() => load(path.join(root, "e.ts"), "memo"));
			try {
				await Promise.race([g.entered, pending]);
				const x = await load(path.join(root, "x.ts"), "memo"); // X deliberately does not discover C.
				const native = record(hostRequire(path.join(root, "c.ts")));
				const nativeEvents = events(id, "C");
				state(id).observations.push({ phase: "private-host", native, events: nativeEvents });
				g.release();
				const rejected = await pending;
				expect(rejected.ok).toBe(false);
				expect(events(id, "E")).toEqual([]);
				expect(events(id, "C").filter(e => rank(e.key) !== null)).toEqual([]);
				const failedRank = Number(rank(String(x.key))) - 1;
				expect(
					Object.keys(hostRequire.cache).filter(key => key.startsWith(root) && rank(key) === failedRank),
				).toEqual([]);
				g.restore();
				await editFile(path.join(root, "bad.ts"), "export {};");
				const fixed = await load(path.join(root, "e.ts"), "memo");
				expect(rank(String(fixed.key))).toBe(Number(rank(String(x.key))) + 1);
				const c = record(await call(fixed, "c"));
				expect(c.obj).not.toBe(native.obj);
				expect(events(id, "C").filter(e => rank(e.key) === rank(String(fixed.key)))).toHaveLength(1);
				expect(events(id, "C").filter(e => rank(e.key) === failedRank)).toEqual([]);
				const after = record(hostRequire(path.join(root, "c.ts")));
				expect(after.obj).not.toBeUndefined();
				expect(events(id, "C").filter(e => rank(e.key) === failedRank)).toEqual([]);
			} finally {
				g.release();
				await pending;
				g.restore();
				clock.mockRestore();
			}
		});
});

const runtimeForms = [
	["direct", "r(NAME)"],
	["comma", "(0,r)(NAME)"],
	["call", "r.call(null,NAME)"],
	["apply", "r.apply(null,[NAME])"],
	["variable", "(()=>{const saved=r;return saved(NAME)})()"],
	["property", "({read:r}).read(NAME)"],
	["passed", "((fn)=>fn(NAME))(r)"],
	["exported", "capability(NAME)"],
	["returned", "(()=>r)()(NAME)"],
	["eval", "eval('r')(NAME)"],
	["generated", "new Function('fn','name','return fn(name)')(r,NAME)"],
] as const;
function runtimeBody(name: string): string {
	return `return [${runtimeForms.map(([form, expression]) => `{form:${JSON.stringify(form)},value:${expression.replaceAll("NAME", name)}}`).join(",")}];`;
}

describe("v18 reach provenance", () => {
	const discoveries = [
		["D1", "import * as b from './b.ts';export {b};"],
		["D2", "export { value as b } from './b.ts';"],
		["D3", "export * from './barrel.ts';"],
		["D4", "export const get=()=>import('./b.ts');"],
		["D5", "wrapper"],
		["D6", "require"],
		["D7", "import.meta.require"],
		["D8", "stored"],
		["D9", "immediate"],
		["D10", "borrowed"],
	] as const;
	for (const [id, discovery] of discoveries)
		for (const form of id === "D1" || id === "D2" || id === "D3" || id === "D4"
			? ["direct"]
			: ["direct", "call", "apply"])
			for (const alias of id === "D10" ? ["direct", "local", "barrel"] : ["direct"]) {
				it(`inventories literal discovery and edited reloads ${id}/${form}/${alias}`, async () => {
					const invoke = (r: string) =>
						form === "call"
							? `${r}.call(null,"./b.ts")`
							: form === "apply"
								? `${r}.apply(null,["./b.ts"])`
								: `${r}("./b.ts")`;
					let entry = discovery as string;
					const files: Record<string, string> = {
						"package.json": pkg(id),
						"b.ts": source(`${id}.${form}.${alias}`, "B"),
						"barrel.ts": "export {value as b} from './b.ts';",
						"helper.ts":
							"import {createRequire as factory} from 'node:module';export const borrowed=factory(import.meta.url);",
						"reexport.ts": "export {borrowed as borrowed} from './helper.ts';",
					};
					if (id === "D5") {
						files["wrapper.cjs"] = `const b=${invoke("require")};module.exports={get:()=>b};`;
						entry = "import wrapper from './wrapper.cjs';export const get=wrapper.get;";
					} else if (id === "D6" || id === "D7") entry = `export const get=()=>${invoke(discovery)};`;
					else if (id === "D8")
						entry = `import {createRequire as factory} from 'module';const r=factory(import.meta.url);export const get=()=>${invoke("r")};`;
					else if (id === "D9")
						entry = `import {createRequire as factory} from 'node:module';export const get=()=>${form === "direct" ? 'factory(import.meta.url)("./b.ts")' : form === "call" ? 'factory(import.meta.url).call(null,"./b.ts")' : 'factory(import.meta.url).apply(null,["./b.ts"])'};`;
					else if (id === "D10")
						entry = `import {borrowed} from "./${alias === "barrel" ? "reexport" : "helper"}.ts";${alias === "local" ? "const local=borrowed;" : ""}export const get=()=>${invoke(alias === "local" ? "local" : "borrowed")};`;
					files["e.ts"] = entry;
					const root = await writePackage(files);
					const fixture = `${id}.${form}.${alias}`;
					const reach = async (mod: Mod) =>
						id === "D1" || id === "D2" || id === "D3" ? record(mod.b) : record(await call(mod, "get"));
					const a = await load(path.join(root, "e.ts"));
					const av = await reach(a);
					expect(av.version, `${fixture}: discovered literal reaches v1`).toBe("v1");
					expect(await reach(a)).toBe(av);
					await editFile(path.join(root, "b.ts"), source(fixture, "B", "es", "v2"));
					const b = await load(path.join(root, "e.ts"));
					const bv = await reach(b);
					expect(bv.version, `${fixture}: discovered target gets edited export`).toBe("v2");
					expect(bv.obj).not.toBe(av.obj);
					expect(events(fixture, "B").map(e => e.version)).toEqual(["v1", "v2"]);
				});
			}

	it("inventories literal discovery and edited reloads D5.cross-package CommonJS closure returns to the known graph across roots", async () => {
		const id = "D5.cross-package";
		const root = await writePackage({
			"package.json": pkg(id),
			"b.ts": source(id, "B"),
			"e.ts": 'import * as b from "./b.ts";export {b};export const get=()=>require("outer");',
			"node_modules/outer/package.json": pkg("outer", { type: "commonjs", main: "./index.cjs" }),
			"node_modules/outer/index.cjs": `${event(id, "outer", "cjs")}module.exports=require("middle");`,
			"node_modules/middle/package.json": pkg("middle", { type: "commonjs", main: "./index.cjs" }),
			"node_modules/middle/index.cjs": `${event(id, "middle", "cjs")}module.exports=require("../../b.ts");`,
		});
		for (const version of ["v1", "v2"]) {
			if (version === "v2") await editFile(path.join(root, "b.ts"), source(id, "B", "es", version));
			const mod = await load(path.join(root, "e.ts"));
			expect(record(call(mod, "get")).obj).toBe(record(mod.b).obj);
			expect(record(call(mod, "get")).version).toBe(version);
		}
		for (const file of ["B", "outer", "middle"]) expect(events(id, file)).toHaveLength(2);
	});

	for (const form of ["shadow", "foreign", "comma", "generated"] as const) {
		it(`inventories literal discovery and edited reloads D.native-limit/${form} adds no hidden target`, async () => {
			const id = `D.native-limit.${form}`;
			const code =
				form === "shadow"
					? `const require=(p)=>native(p);export const get=()=>require("./hidden.cjs");`
					: form === "foreign"
						? `import {createRequire} from "node:module";const r=createRequire(new URL("./foreign/base.cjs",import.meta.url));export const get=()=>r("./hidden.cjs");`
						: form === "comma"
							? `export const get=()=>(0,require)("./hidden.cjs");`
							: `export const get=()=>new Function('r','return r("./hidden.cjs")')(require);`;
			const root = await writePackage({
				"package.json": pkg(id),
				"e.ts": `import {createRequire as nativeFactory} from "node:module";const native=nativeFactory(import.meta.url);${code}`,
				"hidden.cjs": source(id, "hidden", "cjs"),
				"foreign/hidden.cjs": source(id, "foreign", "cjs"),
			});
			const target = path.join(root, form === "foreign" ? "foreign/hidden.cjs" : "hidden.cjs");
			const a = await load(path.join(root, "e.ts"));
			const first = record(call(a, "get"));
			expect(first).toBe(hostRequire(target));
			await editFile(target, source(id, form === "foreign" ? "foreign" : "hidden", "cjs", "v2"));
			const next = await load(path.join(root, "e.ts"));
			expect(call(next, "get"), "hidden-only target keeps its native record across reload").toBe(first);
			expect(first.version).toBe("v1");
			expect(events(id, form === "foreign" ? "foreign" : "hidden")).toHaveLength(1);
		});
	}

	it("inventories literal discovery and edited reloads D.native-limit/eval adds no hidden target", async () => {
		const id = "D.native-limit.eval";
		// Bun gives a direct eval in an ES module only the bindings in scope, and e.ts
		// declares no require. The graph must not create a require binding that the
		// same-Bun native twin lacks.
		async function fixture(native: boolean) {
			const key = `${id}.${native ? "native" : "owned"}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"e.ts": `import {createRequire as nativeFactory} from "node:module";const native=nativeFactory(import.meta.url);export const get=()=>eval('require')("./hidden.cjs");`,
				"hidden.cjs": source(key, "hidden", "cjs"),
				"foreign/hidden.cjs": source(key, "foreign", "cjs"),
			});
			const entryPath = path.join(root, "e.ts");
			const mod = record(native ? await nativeImport(entryPath) : await load(entryPath));
			const first = await outcome(() => call(mod, "get"));
			return { key, entryPath, target: path.join(root, "hidden.cjs"), mod, first };
		}
		const project = (result: { ok: boolean; error?: unknown }) =>
			result.ok
				? { ok: true, errorClass: null, message: null }
				: {
						ok: false,
						errorClass: errorClass(result.error),
						message: result.error instanceof Error ? result.error.message : String(result.error),
					};
		const native = await fixture(true);
		const owned = await fixture(false);
		const nativeFirst = project(native.first);
		const ownedFirst = project(owned.first);
		console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFirst, graph: ownedFirst }));
		expect(ownedFirst, `${id}: the graph's eval('require') follows its same-Bun native twin`).toEqual(nativeFirst);
		if (nativeFirst.ok) {
			// This Bun build gives the eval a require: the hidden target keeps its native record.
			const first = record(owned.first.value);
			expect(first).toBe(hostRequire(owned.target));
			await editFile(owned.target, source(owned.key, "hidden", "cjs", "v2"));
			const next = await load(owned.entryPath);
			expect(call(next, "get"), "hidden-only target keeps its native record across reload").toBe(first);
			expect(first.version).toBe("v1");
			expect(events(owned.key, "hidden")).toHaveLength(1);
		} else {
			for (const twin of [native, owned])
				expect(
					events(twin.key, "hidden"),
					`${twin.key}: a failed eval('require') evaluates no hidden target`,
				).toHaveLength(0);
			for (const twin of [native, owned]) await editFile(twin.target, source(twin.key, "hidden", "cjs", "v2"));
			const nativeAgain = project(await outcome(() => call(native.mod, "get")));
			const next = await load(owned.entryPath);
			const ownedAgain = project(await outcome(() => call(next, "get")));
			expect(
				ownedAgain,
				`${id}: after the edit and a default reload, the graph still follows its same-Bun native twin`,
			).toEqual(nativeAgain);
			for (const twin of [native, owned])
				expect(
					events(twin.key, "hidden"),
					`${twin.key}: the edit and reload evaluate no hidden target`,
				).toHaveLength(0);
		}
	});

	for (let s = 1; s <= 8; s++)
		for (const order of ["reach-first", "qualifying-first"] as const)
			for (const kind of ["es", "cjs"] as const) {
				const id = `S${s}.${order}.${kind}`;
				it(`${id} exporter provenance and relative/# fixed point classify the target and its child`, async () => {
					const own = s > 4;
					const shape = (s - 1) % 4;
					const pFile = `node_modules/exporter/p.${kind === "es" ? "ts" : "cjs"}`;
					const root = await writePackage({
						"package.json": pkg(id, { imports: { "#p": `./own-p.${kind === "es" ? "ts" : "cjs"}` } }),
						"node_modules/exporter/package.json": pkg("exporter", { exports: "./factory.ts" }),
						"node_modules/exporter/factory.ts":
							"import {createRequire as make} from 'module';export const r=make(import.meta.url);",
						"barrel.ts": "export {r} from 'exporter';",
						[pFile]:
							kind === "es"
								? `import * as child from "./child.ts";${source(id, "P")}export {child};`
								: `${source(id, "P", "cjs")}module.exports.child=require("./child.ts");`,
						"node_modules/exporter/child.ts": source(id, "child"),
					});
					const target = path.join(root, pFile);
					await fs.promises.symlink(
						path.join(root, pFile),
						path.join(root, `own-p.${kind === "es" ? "ts" : "cjs"}`),
					);
					const direct = own ? `import * as ownP from "#p";` : "";
					const primary =
						shape < 2
							? `import * as reached from ${JSON.stringify(shape === 0 ? target : url.pathToFileURL(target).href)};const p=${kind === "cjs" ? "reached.default" : "reached"};`
							: `import {r as exported} from ${JSON.stringify(shape === 2 ? "exporter" : "./barrel.ts")};const local=exported;const p=local(${JSON.stringify(`./p.${kind === "es" ? "ts" : "cjs"}`)});`;
					await Bun.write(
						path.join(root, "e.ts"),
						heldCode(
							id,
							"E",
							`${order === "qualifying-first" ? direct + primary : primary + direct}export {p};`,
							"p",
						),
					);
					const e = await held(id, "E", path.join(root, "e.ts"));
					try {
						const p = record(e.pending.p);
						const before = events(id, "child").length;
						const nativeChild = record(hostRequire(path.join(root, "node_modules/exporter/child.ts")));
						if (own) expect(nativeChild.obj).toBe(record(p.child).obj);
						else expect(nativeChild.obj).not.toBe(record(p.child).obj);
						expect(events(id, "child")).toHaveLength(before + (own ? 0 : 1));
						if (kind === "es") {
							const nativeP = record(hostRequire(target));
							if (own) expect(nativeP.obj).toBe(p.obj);
							else expect(nativeP.obj).not.toBe(p.obj);
						}
						expect(events(id, "P").filter(e => rank(e.key) !== null)).toHaveLength(1);
					} finally {
						e.release();
						await e.settled;
					}
					await editFile(
						target,
						kind === "es"
							? `import * as child from "./child.ts";${source(id, "P", "es", "v2")}export {child};`
							: `${source(id, "P", "cjs", "v2")}module.exports.child=require("./child.ts");`,
					);
					await editFile(path.join(root, "node_modules/exporter/child.ts"), source(id, "child", "es", "v2"));
					const again = await held(id, "E", path.join(root, "e.ts"));
					try {
						expect(record(again.pending.p).version).toBe("v2");
						expect(record(record(again.pending.p).child).version).toBe("v2");
					} finally {
						again.release();
						await again.settled;
					}
				});
			}
});

describe("v18 owned acquisitions", () => {
	let ownId = 0;
	for (const origin of ["wrapper", "bun", "meta", "factory"] as const)
		for (const name of ["literal", "computed"] as const) {
			const id = `O${++ownId}`;
			it(`inventories owned require sources and runtime call forms ${id}/${origin}/${name}`, async () => {
				const common = origin === "wrapper";
				const fixture = `${id}.${origin}.${name}`;
				const cap =
					origin === "wrapper" || origin === "bun"
						? "require"
						: origin === "meta"
							? "import.meta.require"
							: "make(import.meta.url)";
				const declarations = `${origin === "factory" ? 'import {createRequire as make} from "node:module";' : ""}const r=${cap};${common ? "" : "export "}const capability=r;`;
				const known = name === "literal" ? '"./b.ts"' : '["./b","ts"].join(".")';
				const outside = '["./outside","cjs"].join(".")';
				const functions = `function known(){${runtimeBody(known)}}function outside(){${runtimeBody(outside)}}`;
				const root = await writePackage({
					"package.json": pkg(fixture),
					"b.ts": source(fixture, "B"),
					"outside.cjs": source(fixture, "outside", "cjs"),
					[`cap.${common ? "cjs" : "ts"}`]: `${declarations}${functions}${common ? "module.exports={known,outside,capability};" : "export {known,outside};"}`,
					"a.ts": `import * as b from "./b.ts";import ${common ? "cap" : "* as cap"} from "./cap.${common ? "cjs" : "ts"}";export {b,cap};`,
					"x.ts": `import * as b from "./b.ts";import ${common ? "cap" : "* as cap"} from "./cap.${common ? "cjs" : "ts"}";export {b,cap};`,
				});
				const check = (mod: Mod, version: string) => {
					const cap = record(mod.cap);
					const before = events(fixture, "B").length;
					for (const got of call(cap, "known") as { form: string; value: Mod }[]) {
						expect(got.value.obj, `${id}/${got.form}: known target retains origin`).toBe(record(mod.b).obj);
						expect(got.value.version).toBe(version);
					}
					expect(
						record(call(cap, "capability", "./b.ts")).obj,
						`${id}: host calls the exported capability itself`,
					).toBe(record(mod.b).obj);
					const outsidePath = path.join(root, "outside.cjs");
					const native = hostRequire(outsidePath);
					for (const got of call(cap, "outside") as { form: string; value: Mod }[]) {
						expect(got.value, `${id}/${got.form}: outside remains native`).toBe(native);
						expect(got.value.physical).toBe(outsidePath);
					}
					expect(events(fixture, "B")).toHaveLength(before);
				};
				const a = await load(path.join(root, "a.ts"), "memo");
				check(a, "v1");
				const [x, y] = await Promise.all([load(path.join(root, "a.ts")), load(path.join(root, "x.ts"))]);
				check(x, "v1");
				check(y, "v1");
				expect(record(x.b).obj).not.toBe(record(y.b).obj);
				await editFile(path.join(root, "b.ts"), source(fixture, "B", "es", "v2"));
				const edited = await load(path.join(root, "a.ts"));
				check(edited, "v2");
				check(a, "v1");
				expect(events(fixture, "B").map(e => e.version)).toEqual(["v1", "v1", "v1", "v2"]);
				expect(events(fixture, "outside")).toHaveLength(1);
			});
		}

	const acquisitions = [
		["AC1", "import {createRequire as factory} from MODULE;"],
		["AC2", "import * as acquired from MODULE;const factory=acquired.createRequire;"],
		["AC3", "import acquired from MODULE;const factory=acquired.createRequire;"],
		["AC4", 'import {factory} from "./bridge.ts";'],
		["AC5", 'import {acquired} from "./bridge.ts";const factory=acquired.createRequire;'],
		["AC6", 'import * as acquired from "./bridge.ts";const factory=acquired.createRequire;'],
		["AC7", "const {createRequire:factory}=await import(MODULE);"],
		["AC8", "const spec=MODULE;const {createRequire:factory}=await import(spec);"],
		["AC9", "const spec=MODULE;const pending=import(spec);const factory=(await pending).createRequire;"],
		["AC10", "const factory=require(MODULE).createRequire;"],
		["AC11", "const factory=require(MODULE).createRequire;"],
		["AC12", "const factory=import.meta.require(MODULE).createRequire;"],
		[
			"AC13",
			'import {createRequire as seed} from "node:module";const owned=seed(import.meta.url);const factory=owned(MODULE).createRequire;',
		],
	] as const;
	for (const [id, acquisition] of acquisitions)
		for (const moduleName of ["node:module", "module"])
			for (const base of ["own", "foreign"] as const)
				for (const mode of ["default", "memo"] as const)
					for (const order of ["T-first", "entry-first"] as const)
						for (const resultForm of ["stored", "immediate"] as const) {
							it(`inventories builtin acquisitions and native limits ${id}/${moduleName}/${base}/${mode}/${order}/${resultForm}`, async () => {
								await acquisitionCase(
									`${id}.${moduleName}.${base}.${mode}.${order}.${resultForm}`,
									acquisition.replaceAll("MODULE", JSON.stringify(moduleName)),
									{ id, moduleName, base, mode, order, resultForm },
								);
							});
						}
	for (const moduleName of ["node:module", "module"])
		for (const processSource of ["process", "globalThis.process", "importedProcess"])
			for (const sourceBinding of ["direct", "const", "let", "var"] as const)
				for (const read of ["dot", "destructure", "computed", "bracket-literal"] as const)
					for (const argument of ["literal", "computed"] as const)
						for (const binding of ["direct", "const", "let", "var"] as const)
							for (const base of ["own", "foreign"] as const)
								for (const mode of ["default", "memo"] as const)
									for (const order of ["T-first", "entry-first"] as const) {
										const id = `AC14/${moduleName}/${processSource}/${sourceBinding}/${read}/${argument}/${binding}/${base}/${mode}/${order}`;
										it(`inventories builtin acquisitions and native limits ${id}`, async () => {
											const bind = (kind: string, name: string, expression: string) =>
												kind === "direct"
													? ""
													: kind === "const"
														? `const ${name}=${expression};`
														: `${kind} ${name};${name}=${expression};`;
											const p = sourceBinding === "direct" ? processSource : "p";
											const getter =
												read === "dot"
													? `${p}.getBuiltinModule`
													: read === "computed"
														? `${p}[["get","BuiltinModule"].join("")]`
														: read === "bracket-literal"
															? `${p}["getBuiltinModule"]`
															: "destructured";
											const argumentText =
												argument === "literal"
													? JSON.stringify(moduleName)
													: `["${moduleName.startsWith("node:") ? "node:" : ""}","module"].join("")`;
											const acquisition = `import importedProcess from "node:process";${bind(sourceBinding, "p", processSource)}${read === "destructure" ? `const {getBuiltinModule:destructured}=${p};` : ""}${bind(binding, "get", getter)}const factory=${binding === "direct" ? getter : "get"}(${argumentText}).createRequire;export const unrelated=${p}.getBuiltinModule("node:path");`;
											await acquisitionCase(id, acquisition, {
												id: "AC14",
												moduleName,
												base,
												mode,
												order,
												resultForm: "stored",
											});
										});
									}
});

interface AcquisitionRow {
	id: string;
	moduleName: string;
	base: "own" | "foreign";
	mode: Mode;
	order: "T-first" | "entry-first";
	resultForm: "stored" | "immediate";
}
async function acquisitionCase(fixture: string, acquisition: string, row: AcquisitionRow): Promise<void> {
	const common = row.id === "AC10";
	const base =
		row.base === "own"
			? common
				? "__filename"
				: "import.meta.url"
			: common
				? 'require("node:path").join(__dirname,"foreign/base.cjs")'
				: 'new URL("./foreign/base.cjs",import.meta.url)';
	const code = common ? acquisition.replaceAll("export const unrelated=", "const unrelated=") : acquisition;
	const r = row.resultForm === "stored" ? "const r=factory(BASE);" : "const r=(name)=>factory(BASE)(name);";
	const runtime = `${r.replace("BASE", base)}const capability=r;function known(name){${runtimeBody("name")}}function outside(){${runtimeBody('["./outside","cjs"].join(".")')}}`;
	const root = await writePackage({
		"package.json": pkg("acquisition"),
		"b.ts": source(fixture, "B"),
		"outside.cjs": source(fixture, "own-outside", "cjs"),
		"foreign/outside.cjs": source(fixture, "foreign-outside", "cjs"),
		"bridge.ts":
			row.id === "AC4"
				? `export {createRequire as factory} from ${JSON.stringify(row.moduleName)};`
				: row.id === "AC5"
					? `export * as acquired from ${JSON.stringify(row.moduleName)};`
					: `export * from ${JSON.stringify(row.moduleName)};`,
		[`cap.${common ? "cjs" : "ts"}`]: `${code}${runtime}${common ? "module.exports={known,outside};" : "export {known,outside};"}`,
		"e.ts": `import * as b from "./b.ts";import ${common ? "cap" : "* as cap"} from "./cap.${common ? "cjs" : "ts"}";export {b,cap};`,
		"t.ts": heldCode(fixture, "T", 'import * as b from "./b.ts";export {b};', "b"),
	});
	let t: Awaited<Promise<{ pending: Mod; settled: Promise<Mod>; release(): void }>> | undefined;
	try {
		if (row.order === "T-first") t = await held(fixture, "T", path.join(root, "t.ts"));
		const e = await load(path.join(root, "e.ts"), row.mode);
		if (!t) t = await held(fixture, "T", path.join(root, "t.ts"));
		const before = events(fixture, "B").length;
		const target = path.join(root, "b.ts");
		const names = [target, row.base === "own" ? "./b.ts" : "../b.ts"];
		for (const name of names)
			for (const got of call(record(e.cap), "known", name) as { form: string; value: Mod }[]) {
				expect(got.value.obj, `${fixture}/${got.form}: acquisition owns known B`).toBe(record(e.b).obj);
			}
		expect(events(fixture, "B")).toHaveLength(before);
		const outsidePath = path.join(root, row.base === "own" ? "outside.cjs" : "foreign/outside.cjs");
		const native = hostRequire(outsidePath);
		for (const got of call(record(e.cap), "outside") as { form: string; value: Mod }[]) {
			expect(got.value, `${fixture}/${got.form}: native outside identity and base`).toBe(native);
			expect(got.value.physical).toBe(outsidePath);
		}
		expect(events(fixture, row.base === "own" ? "own-outside" : "foreign-outside")).toHaveLength(1);
		expect(events(fixture, row.base === "own" ? "foreign-outside" : "own-outside")).toEqual([]);
		if (row.id === "AC14") expect(record(e.cap).unrelated).toBe(hostRequire("node:path"));
		t.release();
		await t.settled;
		for (const got of call(record(e.cap), "known", target) as { value: Mod }[])
			expect(got.value.obj).toBe(record(e.b).obj);
		await editFile(path.join(root, "b.ts"), source(fixture, "B", "es", "v2"));
		const reloaded = await load(path.join(root, "e.ts"));
		for (const got of call(record(reloaded.cap), "known", target) as { value: Mod }[]) {
			expect(got.value.obj).toBe(record(reloaded.b).obj);
			expect(got.value.version).toBe("v2");
		}
		for (const got of call(record(e.cap), "known", target) as { value: Mod }[]) {
			expect(got.value.obj).toBe(record(e.b).obj);
			expect(got.value.version).toBe("v1");
		}
		expect(record(reloaded.b).obj).not.toBe(record(e.b).obj);
	} finally {
		if (t) {
			t.release();
			await t.settled;
		}
	}
}

describe("v18 owned acquisitions", () => {
	for (const n of [1, 2, 3, 4] as const)
		for (const mechanism of ["eval", "generated"] as const) {
			it(`inventories builtin acquisitions and native limits ACR${n}/${mechanism}`, async () => {
				const id = `ACR${n}.${mechanism}`;
				const fresh =
					mechanism === "eval"
						? `(await eval('import("node:module")')).createRequire`
						: `(await new Function('return import("node:module")')()).createRequire`;
				const acquire =
					n === 1
						? `const factory=${fresh};const r=factory(import.meta.url);`
						: n === 2
							? `const opaque=native("./opaque.cjs");const r=opaque.${mechanism === "eval" ? "returned" : "stored"}(import.meta.url);`
							: n === 3
								? mechanism === "eval"
									? `let p=process;p={getBuiltinModule:()=>native("module")};const r=p.getBuiltinModule("module").createRequire(import.meta.url);`
									: `function shadow(process){return process.getBuiltinModule("module").createRequire(import.meta.url)}const r=shadow({getBuiltinModule:()=>native("module")});`
								: `const r=owned(import.meta.url);`;
				const callCode =
					mechanism === "eval" ? `eval("r")(name)` : `new Function("r","name","return r(name)")(r,name)`;
				const root = await writePackage({
					"package.json": pkg(id),
					"b.ts": source(id, "B"),
					"hidden.cjs": source(id, "hidden", "cjs"),
					"opaque.cjs":
						'const m=require("node:module");module.exports={returned:base=>m.createRequire(base),stored:m.createRequire};',
					"t.ts": heldCode(id, "T", 'import * as b from "./b.ts";export {b};', "b"),
				});
				// Opaque acquisition must actually originate outside the graph. Passing
				// the host's native capability avoids acquiring it through a bound import.
				state(id).observations.push(hostRequire);
				await Bun.write(
					path.join(root, "e.ts"),
					`import {createRequire as owned} from "node:module";import * as b from "./b.ts";export {b};const native=${ref(id)}.observations[0]("node:module").createRequire(import.meta.url);${acquire}export function read(){const name=["./b","ts"].join(".");return ${callCode}}export const hidden=()=>r(["./hidden","cjs"].join("."));`,
				);
				const a = await load(path.join(root, "e.ts"));
				const t = await held(id, "T", path.join(root, "t.ts"));
				try {
					const before = events(id, "B").length;
					const native = record(hostRequire(path.join(root, "b.ts")));
					const read = record(call(a, "read"));
					expect(read.obj).toBe(n === 4 ? record(a.b).obj : native.obj);
					expect(events(id, "B")).toHaveLength(before);
					expect(call(a, "hidden")).toBe(hostRequire(path.join(root, "hidden.cjs")));
					expect(events(id, "hidden")).toHaveLength(1);
				} finally {
					t.release();
					await t.settled;
				}
			});
		}
});

describe("v18 contexts", () => {
	for (const n of [1, 2, 3, 4, 5, 6] as const) {
		const mode: Mode = n === 2 || n >= 4 ? "memo" : "default";
		const kind: Kind = n < 3 ? "cjs" : "es";
		const label = n === 5 ? "F5/M6" : n === 6 ? "F6/M7" : `F${n}`;
		it(`${label} ${kind}/${mode} failed initialization follows a same-Bun native twin`, async () => {
			const id = `FAIL.${n}`;
			async function fixture(native: boolean) {
				const key = `${id}.${native ? "native" : "owned"}`;
				const file = kind === "cjs" ? "body.cjs" : "body.ts";
				const attempt = `${ref(key)}.events.filter(e=>e.file==="body"&&e.phase==="start").length`;
				const fail = `${event(key, "body", kind, "v1", "start")}const attempt=${attempt};${event(key, "body", kind, "v1", "failed")}throw new Error("fixture failure "+attempt);`;
				const firstOnly =
					kind === "cjs"
						? `${event(key, "body", kind, "v1", "start")}if(${attempt}===1){${event(key, "body", kind, "v1", "failed")}throw new Error("first attempt");}${source(key, "body", "cjs")}`
						: fail;
				const entry =
					n === 5
						? firstOnly
						: n === 6
							? `import "./${file}";`
							: `export const read=()=>${kind === "cjs" ? `require("./${file}")` : `import("./${file}")`};`;
				const root = await writePackage({ "package.json": pkg(key), [file]: firstOnly, "e.ts": entry });
				const entryPath = path.join(root, "e.ts");
				const get = () => (native ? nativeImport(entryPath) : load(entryPath, mode));
				const reads = readCounter(root);
				try {
					const entryResult = n > 4 ? undefined : record(await get());
					const run = () => (entryResult ? call(entryResult, "read") : get());
					const first = await outcome(run);
					const cacheTarget = n === 5 ? entryPath : path.join(root, file);
					// Native and contextual keys differ; retain every cached physical record, including duplicates.
					const cacheState = () =>
						codeKeys(cacheTarget)
							.map(key => path.relative(root, key.split("?")[0]))
							.sort();
					const firstCached = cacheState();
					const beforeRepeat = reads.snapshot();
					const second = await outcome(run);
					if (!native && n > 4)
						expect(reads.snapshot(), `${label}: failed entry-import memo does not walk again`).toBe(beforeRepeat);
					return {
						key,
						root,
						first,
						second,
						firstCached,
						finalCached: cacheState(),
						attempts: events(key, "body", "start").length,
						failed: events(key, "body", "failed").length,
						completed: events(key, "body").length,
					};
				} finally {
					reads.restore();
				}
			}
			const native = await fixture(true);
			const owned = await fixture(false);
			expect({
				first: owned.first.ok,
				second: owned.second.ok,
				attempts: owned.attempts,
				failed: owned.failed,
				completed: owned.completed,
				sameError: owned.first.error === owned.second.error,
				cachedAfterFirst: owned.firstCached,
				cachedFinally: owned.finalCached,
			}).toEqual({
				first: native.first.ok,
				second: native.second.ok,
				attempts: native.attempts,
				failed: native.failed,
				completed: native.completed,
				sameError: native.first.error === native.second.error,
				cachedAfterFirst: native.firstCached,
				cachedFinally: native.finalCached,
			});
			if (!native.first.ok) expect(errorClass(owned.first.error)).toBe(errorClass(native.first.error));
		});
	}
	for (const order of ["owner-first", "entry-first"] as const)
		for (const commonType of [false, true]) {
			const id = commonType ? "K2" : "K1";
			it(`inventories context/key/kind transitions ${id}/${order} keeps each walk's kind for a later lazy importer`, async () => {
				const fixture = `${id}.${order}`;
				const body = `${ref(fixture)}.observations.push(typeof arguments==="object"?"cjs":"es");if(typeof arguments==="object")Reflect.set(arguments[2],"exports",{obj:{},kind:"cjs"});`;
				const root = await writePackage({
					"package.json": pkg(fixture, { type: commonType ? "commonjs" : undefined }),
					"x.js": body,
					"a.ts": "import * as x from './x.js';export {x};export const lazy=()=>import('./lazy.ts');",
					"lazy.ts": "import * as x from './x.js';export {x};export const read=()=>require('./x.js');",
				});
				let a: Mod;
				let x: Mod;
				if (order === "entry-first") {
					x = await load(path.join(root, "x.js"), "memo");
					a = await load(path.join(root, "a.ts"), "memo");
				} else {
					a = await load(path.join(root, "a.ts"), "memo");
					x = await load(path.join(root, "x.js"), "memo");
				}
				const lazy = record(await call(a, "lazy"));
				expect(lazy.x, `${fixture}: later walk cannot rewrite A's target kind`).toBe(a.x);
				const initial = record(a.x);
				const target = isRecord(initial.default) ? initial.default : initial;
				const required = record(call(lazy, "read"));
				expect(required).toBe(target);
				expect(x).not.toBe(a.x);
				expect(state(fixture).observations.filter(x => x === "cjs")).toHaveLength(1);
				expect(state(fixture).observations.filter(x => x === "es")).toHaveLength(1);
			});
		}
	for (const primitive of [17, "primitive", null]) {
		it(`inventories context/key/kind transitions K3 primitive CommonJS ${JSON.stringify(primitive)} retains native exports`, async () => {
			const id = `K3.${JSON.stringify(primitive)}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"p.cjs": `${event(id, "P", "cjs")}module.exports=${JSON.stringify(primitive)};`,
				"e.ts": "import p from './p.cjs';export {p};export const read=()=>require('./p.cjs');",
			});
			for (const mode of ["memo", "default"] as const) {
				const e = await load(path.join(root, "e.ts"), mode);
				expect(e.p).toBe(primitive);
				expect(call(e, "read")).toBe(primitive);
			}
			expect(events(id, "P")).toHaveLength(2);
		});
	}
	it("inventories context/key/kind transitions K4 saved native CommonJS holders and plain record survive a tagging flight", async () => {
		const id = "K4";
		const root = await writePackage({
			"package.json": pkg(id),
			"p.cjs": source(id, "P", "cjs"),
			"e.ts": heldCode(
				id,
				"E",
				'import p from "./p.cjs";export {p};export const read=()=>require("./p.cjs");',
				"p,read",
			),
		});
		const target = path.join(root, "p.cjs");
		const native = hostRequire(target);
		const nativeRecord = hostRequire.cache[target];
		const e = await held(id, "E", path.join(root, "e.ts"));
		try {
			expect(e.pending.p).not.toBe(native);
			expect(call(e.pending, "read")).toBe(e.pending.p);
			expect(hostRequire(target)).toBe(e.pending.p);
			expect(nativeRecord?.exports).toBe(native);
		} finally {
			e.release();
			await e.settled;
		}
		expect(hostRequire(target)).toBe(native);
		expect(hostRequire.cache[target]).toBe(nativeRecord);
		expect(events(id, "P")).toHaveLength(2);
	});
	for (const mode of ["default", "memo"] as const) {
		const id = mode === "default" ? "K5/E1" : "K6";
		it(`inventories context/key/kind transitions ${id} CJS-to-ES edit preserves old context and first ES-own transition`, async () => {
			const fixture = id.replace("/", ".");
			const root = await writePackage({
				"package.json": pkg(fixture, { type: undefined }),
				"p.js": source(fixture, "P", "cjs"),
				"e.ts": "import * as p from './p.js';export {p};export const key=import.meta.url;",
			});
			const first = await load(path.join(root, "e.ts"), "memo");
			const old = record(record(first.p).default);
			const holder = hostRequire(path.join(root, "p.js"));
			await editFile(path.join(root, "p.js"), source(fixture, "P", "es", "v2"));
			const second = await load(path.join(root, "e.ts"), mode);
			if (mode === "memo") {
				expect(second).toBe(first);
				expect(record(record(second.p).default).version).toBe("v1");
			} else {
				expect(record(second.p).version).toBe("v2");
				expect(record(second.p).obj).not.toBe(old.obj);
				expect(
					hostRequire.cache[path.join(root, "p.js")],
					"E1: the earlier CJS-own join did not consume ES-own removal",
				).toBeUndefined();
			}
			expect(old.version).toBe("v1");
			expect(record(holder).version).toBe("v1");
		});
	}

	for (const competing of ["same-kind", "cross-kind"] as const) {
		const id = competing === "same-kind" ? "Q1" : "Q2";
		it(`${id} publication and lazy preparation facts belong to one context (${competing})`, async () => {
			if (competing === "cross-kind") {
				await crossKindPublication(id);
				return;
			}
			const root = await writePackage({
				"package.json": pkg(id),
				"b.ts": source(id, "B"),
				"a.ts": "import * as b from './b.ts';export {b};export const lazy=()=>import('./factory.cjs');",
				"factory.cjs": `${event(id, "factory", "cjs")}const pending=import("node:module");module.exports={read:()=>require(["./b","ts"].join(".")),factory:async()=>(await pending).createRequire(__filename)(["./b","ts"].join("."))};`,
				"x.ts": "export const block=()=>import('./block.ts');export const lazy=()=>import('./factory.cjs');",
				"block.ts": "export {};",
				"t.ts": heldCode(id, "T", "import * as b from './b.ts';export {b};", "b"),
			});
			const a = await load(path.join(root, "a.ts"), "memo");
			const t = await held(id, "T", path.join(root, "t.ts"));
			const g = preparationGate(path.join(root, "block.ts"));
			const x = load(path.join(root, "x.ts"), "memo");
			try {
				await Promise.race([g.entered, x]);
				const f = valueOf(await call(a, "lazy"), "cjs");
				expect(record(call(f, "read")).obj).toBe(record(a.b).obj);
				expect(record(await call(f, "factory")).obj).toBe(record(a.b).obj);
				g.release();
				await x;
				expect(record(call(f, "read")).obj).toBe(record(a.b).obj);
				expect(events(id, "factory")).toHaveLength(1);
			} finally {
				g.release();
				await Promise.allSettled([x]);
				g.restore();
				t.release();
				await t.settled;
			}
		});
	}
	it("Q3 cleanup of A cannot consume B's queued lazy source/default shape; settled first lazy reads are fresh", async () => {
		const id = "Q3";
		const root = await writePackage({
			"package.json": pkg(id),
			"f.ts": source(id, "F"),
			"a.ts": heldCode(id, "A", 'export const lazy=()=>import("./f.ts");', "lazy"),
			"b.ts": heldCode(id, "B", 'export const lazy=()=>import("./f.ts");', "lazy"),
			"c.ts": 'export const lazy=()=>import("./f.ts");',
		});
		const a = await held(id, "A", path.join(root, "a.ts"), "memo");
		let b: { pending: Mod; release(): void; settled: Promise<Mod> } | undefined;
		try {
			b = await held(id, "B", path.join(root, "b.ts"), "memo");
			await editFile(
				path.join(root, "f.ts"),
				`${event(id, "F", "es", "v2")}export const obj={};export const version="v2";`,
			);
			a.release();
			await a.settled;
			const fromB = record(await call(b.pending, "lazy"));
			expect(fromB.version, "B still owns its queued v1 source").toBe("v1");
			expect(Object.hasOwn(fromB, "default")).toBe(true);
			expect(await call(b.pending, "lazy")).toBe(fromB);
			const host = record(hostRequire(path.join(root, "f.ts")));
			expect(host.obj).not.toBe(fromB.obj); // Earliest retained A, not B.
			b.release();
			await b.settled;
			const c = await load(path.join(root, "c.ts"), "memo");
			await editFile(path.join(root, "f.ts"), source(id, "F", "es", "v3"));
			const fresh = record(await call(c, "lazy"));
			expect(fresh.version).toBe("v3");
			expect(await call(c, "lazy")).toBe(fresh);
			expect(events(id, "F").filter(e => e.version === "v1")).toHaveLength(1);
			expect(events(id, "F").filter(e => e.version === "v3")).toHaveLength(1);
		} finally {
			a.release();
			b?.release();
			await Promise.allSettled([a.settled, ...(b ? [b.settled] : [])]);
		}
	});
});

describe("v18 keys and diagnostics", () => {
	let ky = 0;
	for (const own of [true, false])
		for (const kind of ["es", "cjs"] as const)
			for (const mode of ["default", "memo"] as const) {
				const id = `KY${++ky}`;
				it(`${id} ${own ? "own" : "dependency"}/${kind}/${mode} contextual cache keys, physical aliases and source diagnostics`, async () => {
					const suffix = kind === "es" ? "ts" : "cjs";
					const targetName = own ? `target.${suffix}` : `node_modules/leaf/index.${suffix}`;
					const targetSpecifier = own ? `./${targetName}` : "middle";
					const es = `import {fileURLToPath} from "node:url";export const metadata={filename:__filename,dirname:__dirname,url:import.meta.url,path:import.meta.path,dir:import.meta.dir,fromURL:fileURLToPath(import.meta.url)};export function fail(){throw new Error("diagnostic")};export const missing=()=>import("./absent.ts");`;
					const cjs = `module.exports.metadata={filename:__filename,dirname:__dirname};module.exports.fail=()=>{throw new Error("diagnostic")};module.exports.missing=()=>require("./absent.ts");`;
					const targetSource = `${source(id, "target", kind)}${kind === "es" ? es : cjs}`;
					const files = {
						"package.json": pkg(id),
						[targetName]: targetSource,
						"node_modules/middle/package.json": pkg("middle", { exports: "./index.ts" }),
						"node_modules/middle/index.ts": `export * from "leaf";${kind === "cjs" ? 'export {default} from "leaf";' : ""}`,
						"node_modules/leaf/package.json": pkg("leaf", { exports: `./index.${suffix}` }),
						"reader.cjs":
							'module.exports={keys:()=>Object.keys(require.cache),failed:()=>require("./failed.cjs")};',
						"failed.cjs": `${event(id, "failed", "cjs", "v1", "start")}throw new Error("owned CJS failure");`,
						"e.ts": `import ${kind === "es" ? "* as target" : "target"} from ${JSON.stringify(targetSpecifier)};import reader from "./reader.cjs";export {target,reader};export const discover=()=>import("./failed.cjs");export const key=import.meta.url;`,
					};
					const root = await writePackage(files);
					const nativeRoot = await writePackage({
						"package.json": pkg(`${id}-native`),
						[targetName]: targetSource,
					});
					const native =
						kind === "es"
							? record(await nativeImport(path.join(nativeRoot, targetName)))
							: record(hostRequire(path.join(nativeRoot, targetName)));
					const mod = await load(path.join(root, "e.ts"), mode);
					const target = record(mod.target);
					const physical = path.join(root, targetName);
					const entryRank = rank(String(mod.key));
					const keys = codeKeys(physical);
					expect(
						keys.filter(k => k === physical),
						`${id}: owned code never takes the plain key`,
					).toEqual([]);
					expect(keys.some(key => /\?omp-untagged/.test(key))).toBe(false);
					expect(keys.filter(key => rank(key) === entryRank)).toHaveLength(1);
					const key = keys.find(key => rank(key) === entryRank);
					assert(key);
					expect(entryRank, `${id}: both key families use the load's rank`).not.toBeNull();
					expect(key).toMatch(mode === "default" && own ? /\?mtime=\d+$/ : /\?omp-context=\d+$/);
					const graphKeys = call(record(mod.reader), "keys") as string[];
					if (kind === "es") expect(graphKeys).not.toContain(key);
					else expect(graphKeys).toContain(key);
					const metadata = record(target.metadata);
					expect(metadata.filename).toBe(physical);
					expect(metadata.dirname).toBe(path.dirname(physical));
					if (kind === "es") {
						expect(url.fileURLToPath(String(metadata.url))).toBe(physical);
						expect(metadata.fromURL).toBe(physical);
						expect(rank(String(metadata.url))).toBe(entryRank);
						expect(metadata.path).toBe(physical);
						expect(metadata.dir).toBe(path.dirname(physical));
						const nativeMetadata = record(native.metadata);
						expect(path.relative(nativeRoot, String(nativeMetadata.path))).toBe(targetName);
						expect(path.relative(nativeRoot, String(nativeMetadata.dir))).toBe(
							path.dirname(targetName) === "." ? "" : path.dirname(targetName),
						);
					}
					for (const name of ["fail", "missing"]) {
						const failed = await outcome(() => call(target, name));
						expect(failed.ok, `${id}: ${name} reaches the actual failure`).toBe(false);
						const error = record(failed.error);
						const diagnostic = `${String(error.message)}\n${String(error.stack)}`;
						expect(diagnostic, `${id}: ${name} identifies physical source`).toContain(physical);
						expect(diagnostic, `${id}: ${name} identifies contextual source query`).toContain(
							key.slice(key.indexOf("?")),
						);
					}
					for (let attempt = 0; attempt < 2; attempt++) {
						expect((await outcome(() => call(record(mod.reader), "failed"))).ok).toBe(false);
						expect(
							codeKeys(path.join(root, "failed.cjs")).filter(key => key === path.join(root, "failed.cjs")),
						).toEqual([]);
					}
					expect(events(id, "failed", "start")).toHaveLength(2);
				});
			}
});

// H2 cache records. An ES entry imports a CommonJS file and then requires it. Natively the
// file's one require-cache key holds the CommonJS record whose `exports` is the object that
// `require` returned and the namespace's default. Through the loader the file's one key has
// the load's rank, and the record under it must be that CommonJS record, as host code and a
// graph CommonJS reader see it; the reader still never lists the load's key of an ES file.
describe("H2 cache records", () => {
	interface CacheRecordView {
		tag: string;
		loaded: unknown;
		holdsReturned: boolean;
		holdsDefault: boolean;
	}
	interface CacheRecordFacts {
		/** The record under the side's key of the file, as host code reads it. */
		host: CacheRecordView | null;
		/** The record under the same key as the graph reader reads it; null when the reader does not list the key. */
		reader: CacheRecordView | null;
	}
	interface ReaderRow {
		key: string;
		tag: string;
		loaded: unknown;
		holds: boolean;
	}
	// The same bytes for the loader's root and the native root.
	const files = {
		"package.json": pkg("cache-records"),
		"dep.cjs": 'module.exports = { name: "dep", obj: {} };\n',
		"esdep.ts": "export const key = import.meta.url;\n",
		"reader.cjs": [
			"module.exports = (file, value) => {",
			"\tconst cache = require.cache;",
			"\treturn Object.keys(cache)",
			'\t\t.filter(key => key === file || key.startsWith(file + "?"))',
			"\t\t.map(key => {",
			"\t\t\tconst entry = cache[key] || {};",
			"\t\t\treturn {",
			"\t\t\t\tkey,",
			"\t\t\t\ttag: Object.prototype.toString.call(entry.exports),",
			"\t\t\t\tloaded: entry.loaded,",
			"\t\t\t\tholds: entry.exports === value,",
			"\t\t\t};",
			"\t\t});",
			"};",
			"",
		].join("\n"),
		"entry.mjs": [
			'import * as ns from "./dep.cjs";',
			'import * as esdep from "./esdep.ts";',
			'import reader from "./reader.cjs";',
			"export { ns, esdep, reader };",
			'export const requireDep = () => import.meta.require("./dep.cjs");',
			"export const key = import.meta.url;",
			"",
		].join("\n"),
	};
	function recordView(
		entry: { exports: unknown; loaded: unknown } | undefined,
		returned: unknown,
		namespaceDefault: unknown,
	): CacheRecordView | null {
		if (entry === undefined) return null;
		return {
			tag: Object.prototype.toString.call(entry.exports),
			loaded: entry.loaded,
			holdsReturned: entry.exports === returned,
			holdsDefault: entry.exports === namespaceDefault,
		};
	}
	function readerRows(mod: Mod, file: string, value: unknown): ReaderRow[] {
		const rows = call(mod, "reader", file, value);
		assert(Array.isArray(rows), "the graph reader returns its rows");
		return rows as ReaderRow[];
	}
	/** One side's facts of the file's record under that side's key, read after the entry's require call. */
	function cacheRecordFacts(mod: Mod, file: string, key: string, returned: unknown): CacheRecordFacts {
		const namespaceDefault = record(mod.ns).default;
		const host = recordView(hostRequire.cache[key], returned, namespaceDefault);
		const byReturned = readerRows(mod, file, returned).find(row => row.key === key);
		const byDefault = readerRows(mod, file, namespaceDefault).find(row => row.key === key);
		if (!byReturned || !byDefault) return { host, reader: null };
		return {
			host,
			reader: {
				tag: byReturned.tag,
				loaded: byReturned.loaded,
				holdsReturned: byReturned.holds,
				holdsDefault: byDefault.holds,
			},
		};
	}
	/**
	 * The differences between native's record and the loader's. Native's plain key maps to the
	 * loader's one key of the load's rank: each side's facts are read under its own key, so no
	 * difference is a key's text.
	 */
	function compareCacheRecords(native: CacheRecordFacts, loader: CacheRecordFacts): string[] {
		const differences: string[] = [];
		for (const side of ["host", "reader"] as const) {
			const nativeView = native[side];
			const loaderView = loader[side];
			if (nativeView === null || loaderView === null) {
				const presence = side === "host" ? "host.present" : "reader.listed";
				if (nativeView !== loaderView)
					differences.push(`${presence}: native ${nativeView !== null}, loader ${loaderView !== null}`);
				continue;
			}
			for (const field of ["tag", "loaded", "holdsReturned", "holdsDefault"] as const)
				if (!Object.is(nativeView[field], loaderView[field]))
					differences.push(
						`${side}.${field}: native ${JSON.stringify(nativeView[field])}, loader ${JSON.stringify(loaderView[field])}`,
					);
		}
		return differences;
	}
	/** The native side: the entry's import and require run natively, and the file keeps its one plain key. */
	async function nativeSide(id: string) {
		const root = await writePackage(files);
		const mod = record(await nativeImport(path.join(root, "entry.mjs")));
		const returned = call(mod, "requireDep");
		const file = path.join(root, "dep.cjs");
		expect(codeKeys(file), `${id}: native code keeps the one plain key of dep.cjs`).toEqual([file]);
		return { ns: record(mod.ns), returned, facts: cacheRecordFacts(mod, file, file, returned) };
	}

	for (const family of ["mtime", "omp-context"] as const)
		it(`CR-${family} a CommonJS file that an ES entry imports and then requires keeps its CommonJS record under the load's key, as native`, async () => {
			const id = `CR-${family}`;
			const native = await nativeSide(id);
			const root = await writePackage(files);
			const mod = await load(path.join(root, "entry.mjs"), family === "mtime" ? "default" : "memo");
			const returned = call(mod, "requireDep");
			const file = path.join(root, "dep.cjs");
			const loadRank = rank(String(mod.key));
			expect(loadRank, `${id}: the entry's key has the load's rank`).not.toBeNull();
			const keys = codeKeys(file);
			expect(
				keys.filter(key => key === file),
				`${id}: the CommonJS file takes no plain key`,
			).toEqual([]);
			expect(keys, `${id}: exactly one host key of dep.cjs`).toHaveLength(1);
			const [key] = keys;
			assert(key);
			expect(rank(key), `${id}: the key has the load's rank`).toBe(loadRank);
			expect(key, `${id}: the key has the load's family`).toMatch(
				family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/,
			);
			const esFile = path.join(root, "esdep.ts");
			const esKeys = codeKeys(esFile).filter(esKey => rank(esKey) === loadRank);
			expect(esKeys, `${id}: host code lists the load's key of the ES file`).toHaveLength(1);
			expect(
				readerRows(mod, esFile, undefined).map(row => row.key),
				`${id}: the graph reader does not list the ES file's key`,
			).not.toContain(esKeys[0]);
			expect(
				compareCacheRecords(native.facts, cacheRecordFacts(mod, file, key, returned)),
				`${id}: the record under the load's key, as native`,
			).toEqual([]);
		});

	it("CR-control the cache-record comparator fails a planted ES record, a planted copy of exports and a hidden key", async () => {
		const id = "CR-control";
		const native = await nativeSide(id);
		const copy = { ...record(native.returned) };
		const cases = [
			{
				// A module namespace: tagged `[object Module]`, neither the returned object nor the default.
				name: "ES record",
				facts: {
					...native.facts,
					host: recordView({ exports: native.ns, loaded: true }, native.returned, native.ns.default),
				},
				fields: ["host.tag", "host.holdsReturned", "host.holdsDefault"],
			},
			{
				name: "copy of exports",
				facts: {
					...native.facts,
					host: recordView({ exports: copy, loaded: true }, native.returned, native.ns.default),
				},
				fields: ["host.holdsReturned", "host.holdsDefault"],
			},
			{ name: "hidden key", facts: { ...native.facts, reader: null }, fields: ["reader.listed"] },
		];
		for (const item of cases) {
			const differences = compareCacheRecords(native.facts, item.facts);
			for (const field of item.fields)
				expect(
					differences.filter(difference => difference.startsWith(`${field}:`)),
					`${id}: the planted ${item.name} differs at ${field}`,
				).toHaveLength(1);
		}
	});

	// Before the first require. The entry imports dep.cjs, statically or by a dynamic import() it makes
	// later, and nothing has required the file yet: natively its one key already holds the CommonJS
	// record that the body filled. The native twin is an isolated child with no Bun plugin; its driver
	// reads, under native's plain key, the facts that `cacheRecordFacts` reads here. No require has
	// returned a value yet, so `holdsReturned` is read against the body's own `module.exports`, the
	// object that a later require returns.
	interface ImportRecordFacts {
		cache: CacheRecordFacts;
		/** The record under the key is the module object that the body got. */
		record: boolean;
		keys: number;
		/** A second import of the key gives the first import's namespace. */
		again: boolean;
	}
	/** Whether a native child's logged facts have the shape that {@link compareCacheRecords} reads. */
	function isImportRecordFacts(value: unknown): value is ImportRecordFacts {
		const isView = (view: unknown) =>
			view === null ||
			(isRecord(view) &&
				typeof view.tag === "string" &&
				typeof view.holdsReturned === "boolean" &&
				typeof view.holdsDefault === "boolean");
		return (
			isRecord(value) &&
			isRecord(value.cache) &&
			isView(value.cache.host) &&
			isView(value.cache.reader) &&
			typeof value.record === "boolean" &&
			typeof value.keys === "number" &&
			typeof value.again === "boolean"
		);
	}
	/** {@link files} with a logged dep.cjs, an entry that imports it dynamically, and the native twin's driver. */
	function importFiles(name: string, reach: "static" | "dynamic"): Record<string, string> {
		return {
			...files,
			"dep.cjs": [
				event(name, "dep", "cjs"),
				'module.exports = { name: "dep", obj: {} };',
				`${ref(name)}.observations.push(module);`,
				"",
			].join("\n"),
			"dynamic.mjs": [
				'import reader from "./reader.cjs";',
				"export { reader };",
				"export let ns;",
				"export const importDep = async () => {",
				'\tns = await import("./dep.cjs");',
				"};",
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			"drive.mjs": [
				'import { createRequire } from "node:module";',
				`const log = ${ref(name)};`,
				"const cache = createRequire(import.meta.url).cache;",
				'const file = import.meta.dir + "/dep.cjs";',
				`const mod = await import(${JSON.stringify(reach === "static" ? "./entry.mjs" : "./dynamic.mjs")});`,
				...(reach === "dynamic" ? ["await mod.importDep();"] : []),
				"const [depModule] = log.observations;",
				"const returned = depModule.exports;",
				"const namespaceDefault = mod.ns.default;",
				"const view = entry =>",
				"\tentry === undefined",
				"\t\t? null",
				"\t\t: {",
				"\t\t\t\ttag: Object.prototype.toString.call(entry.exports),",
				"\t\t\t\tloaded: entry.loaded,",
				"\t\t\t\tholdsReturned: entry.exports === returned,",
				"\t\t\t\tholdsDefault: entry.exports === namespaceDefault,",
				"\t\t\t};",
				"const host = view(cache[file]);",
				"const byReturned = mod.reader(file, returned).find(row => row.key === file);",
				"const byDefault = mod.reader(file, namespaceDefault).find(row => row.key === file);",
				"const reader =",
				"\tbyReturned && byDefault",
				"\t\t? {",
				"\t\t\t\ttag: byReturned.tag,",
				"\t\t\t\tloaded: byReturned.loaded,",
				"\t\t\t\tholdsReturned: byReturned.holds,",
				"\t\t\t\tholdsDefault: byDefault.holds,",
				"\t\t\t}",
				"\t\t: null;",
				"const record = cache[file] === depModule;",
				'const keys = Object.keys(cache).filter(key => key === file || key.startsWith(file + "?")).length;',
				"const again = (await import(file)) === mod.ns;",
				"log.events.push({",
				'\tfile: "record",',
				'\tphase: "complete",',
				"\tfacts: { cache: { host, reader }, record, keys, again },",
				"});",
				"",
			].join("\n"),
		};
	}

	for (const reach of ["static", "dynamic"] as const)
		for (const family of ["mtime", "omp-context"] as const)
			it(`CR-IMPORT.${reach}/${family} a CommonJS file that an ES entry imports holds its CommonJS record under the load's key before the first require, as native`, async () => {
				const id = `CR-IMPORT.${reach}.${family}`;
				const nativeId = `${id}.native`;
				const nativeRoot = await writePackage(importFiles(nativeId, reach));
				const nativeEntry = await nativeChildImport(nativeRoot, "drive.mjs", nativeId);
				const [native] = loggedFacts(nativeId, "record");
				assert(
					nativeEntry.ok && isImportRecordFacts(native),
					`${id}: setup: the native child's driver logs its record facts`,
				);
				const root = await writePackage(importFiles(id, reach));
				const mod = await load(
					path.join(root, reach === "static" ? "entry.mjs" : "dynamic.mjs"),
					family === "mtime" ? "default" : "memo",
				);
				if (reach === "dynamic") await call(mod, "importDep");
				const file = path.join(root, "dep.cjs");
				const loadRank = rank(String(mod.key));
				assert(loadRank !== null, `${id}: setup: the entry's key has the load's rank`);
				const key = `${file}?${family}=${loadRank}`;
				const depModule = state(id).observations[0];
				const returned = record(depModule).exports;
				const ns = record(mod.ns);
				// The same reads in the same order as the native driver, and no require before them.
				const facts = cacheRecordFacts(mod, file, key, returned);
				const recordHeld = hostRequire.cache[key] === depModule;
				const keys = codeKeys(file);
				expect(keys, `${id}: setup: host code lists the load's key of dep.cjs`).toContain(key);
				const again = (await nativeImport(key)) === ns;
				const planted = compareCacheRecords(native.cache, {
					...native.cache,
					host: recordView({ exports: ns, loaded: true }, returned, ns.default),
				});
				expect(
					planted.map(difference => difference.slice(0, difference.indexOf(":"))),
					`${id}: the comparison fails a planted ES record`,
				).toEqual(["host.tag", "host.holdsReturned", "host.holdsDefault"]);
				expect(
					{
						differences: compareCacheRecords(native.cache, facts),
						record: recordHeld,
						keys: keys.length,
						again,
						evaluations: events(id, "dep").length,
					},
					`${id}: the record under the load's key before the first require, as native`,
				).toEqual({
					differences: [],
					record: native.record,
					keys: native.keys,
					again: native.again,
					evaluations: events(nativeId, "dep").length,
				});
			});
});

describe("v18 host selection", () => {
	for (const kind of ["es", "cjs"] as const)
		for (const order of ["AX", "XA"] as const)
			for (const evaluated of ["neither", "A", "X", "both"] as const) {
				const n = evaluated === "neither" ? 3 : evaluated === "A" ? 4 : evaluated === "X" ? 5 : 6;
				const id = `HS${n}.${kind}.${order}`;
				it(`${id} no-tagger selection follows retained start rank with ${evaluated} C evaluations`, async () => {
					const ext = kind === "es" ? "ts" : "cjs";
					const root = await writePackage({
						"package.json": pkg(id),
						"b.ts": source(id, "B"),
						[`c.${ext}`]: `${event(id, "C", kind)}${kind === "es" ? 'export const obj={};export const read=()=>require(["./b","ts"].join("."));' : 'module.exports={obj:{},read:()=>require(["./b","ts"].join("."))};'}`,
						"a.ts": `import * as b from "./b.ts";export {b};export const c=()=>import("./c.${ext}");export const key=import.meta.url;`,
						"x.ts": `export const c=()=>import("./c.${ext}");export const key=import.meta.url;`,
						"t.ts": heldCode(id, "T", 'import * as b from "./b.ts";export {b};', "b"),
					});
					const modules: Record<string, Mod> = {};
					for (const who of order) modules[who] = await load(path.join(root, `${who.toLowerCase()}.ts`), "memo");
					const cs: Record<string, Mod> = {};
					for (const who of ["A", "X"])
						if (evaluated === who || evaluated === "both") cs[who] = valueOf(await call(modules[who], "c"), kind);
					const t = await held(id, "T", path.join(root, "t.ts"));
					try {
						const selected = record(hostRequire(path.join(root, `c.${ext}`)));
						const first = order[0];
						cs[first] ??= valueOf(await call(modules[first], "c"), kind);
						expect(selected.obj, `${id}: host materializes earliest retained context`).toBe(cs[first].obj);
						const expectedB = first === "A" ? record(modules.A.b) : record(hostRequire(path.join(root, "b.ts")));
						expect(record(call(selected, "read")).obj).toBe(expectedB.obj);
						expect(events(id, "C")).toHaveLength(
							evaluated === "both" ? 2 : evaluated === "neither" || evaluated === first ? 1 : 2,
						);
						t.release();
						await t.settled;
						expect(record(hostRequire(path.join(root, `c.${ext}`))).obj).toBe(cs[first].obj);
						expect(record(call(selected, "read")).obj).toBe(
							first === "A" ? record(modules.A.b).obj : record(hostRequire(path.join(root, "b.ts"))).obj,
						);
					} finally {
						t.release();
						await t.settled;
					}
				});
			}
	for (const count of [1, 2] as const)
		for (const kind of ["es", "cjs"] as const) {
			const id = `HS${count}.${kind}`;
			it(`${id} smallest eligible in-flight tag wins before first materialization and after the later tag settles`, async () => {
				const file = `c.${kind === "es" ? "ts" : "cjs"}`;
				const root = await writePackage({
					"package.json": pkg(id),
					[file]: source(id, "C", kind),
					"a.ts": heldCode(
						id,
						"A",
						`export const c=()=>import("./${file}");export const key=import.meta.url;`,
						"c,key",
					),
					"x.ts": heldCode(
						id,
						"X",
						`export const c=()=>import("./${file}");export const key=import.meta.url;`,
						"c,key",
					),
				});
				const a = await held(id, "A", path.join(root, "a.ts"));
				let x: { pending: Mod; settled: Promise<Mod>; release(): void } | undefined;
				try {
					if (count === 2) x = await held(id, "X", path.join(root, "x.ts"));
					expect(events(id, "C")).toEqual([]);
					const host = record(hostRequire(path.join(root, file)));
					const ac = valueOf(await call(a.pending, "c"), kind);
					expect(host.obj).toBe(ac.obj);
					expect(events(id, "C")).toHaveLength(1);
					if (x) {
						const xc = valueOf(await call(x.pending, "c"), kind);
						expect(xc.obj).not.toBe(ac.obj);
						x.release();
						await x.settled;
					}
					expect(record(hostRequire(path.join(root, file))).obj).toBe(ac.obj);
					a.release();
					await a.settled;
					expect(record(hostRequire(path.join(root, file))).obj).toBe(ac.obj);
				} finally {
					a.release();
					x?.release();
					await Promise.allSettled([a.settled, ...(x ? [x.settled] : [])]);
				}
			});
		}
	for (const n of [7, 8, 9, 10, 11] as const)
		for (const kind of (n < 9 ? ["es", "cjs"] : ["es"]) as Kind[]) {
			it(`HS${n}/${kind} preparation publication and first execution cannot replace retained start order`, async () => {
				const id = `HS${n}.${kind}`;
				const cFile = `c.${kind === "es" ? "ts" : "cjs"}`;
				const declarations = `export const block=()=>import("./block.ts");export const c=()=>import("./${cFile}");export const key=import.meta.url;`;
				const root = await writePackage({
					"package.json": pkg(id),
					[cFile]: source(id, "C", kind),
					"block.ts": n === 10 ? "export const broken=;" : "export {};",
					"a.ts": n === 11 ? heldCode(id, "A", declarations, "c,key") : declarations,
					"x.ts": `export const c=()=>import("./${cFile}");export const key=import.meta.url;`,
				});
				const g = preparationGate(path.join(root, "block.ts"));
				const pending = outcome(() => load(path.join(root, "a.ts"), n === 11 ? "default" : "memo"));
				const tla = n === 11 ? gate(id, "A") : undefined;
				try {
					await Promise.race([
						g.entered,
						pending.then(() => {
							throw new Error(`${id}: failed setup: the load settled before entering its preparation gate`);
						}),
					]);
					const x = await load(path.join(root, "x.ts"), "memo");
					let xc: Mod | undefined;
					if (n === 8 || n >= 9) xc = valueOf(await call(x, "c"), kind);
					const firstHost = n >= 9 ? record(hostRequire(path.join(root, cFile))) : undefined;
					if (firstHost) expect(firstHost.obj).toBe(xc?.obj);
					g.release();
					if (n === 11) {
						assert(tla);
						await Promise.race([
							tla.entered.promise,
							pending.then(() => {
								throw new Error(`${id}: failed setup: the load settled before entering its TLA barrier`);
							}),
						]);
						const a = record(tla.pending);
						const ac = valueOf(await call(a, "c"), kind);
						expect(
							record(hostRequire(path.join(root, cFile))).obj,
							"HS11: entering flight invalidates only the old loader forwarder",
						).toBe(ac.obj);
						expect(ac.obj).not.toBe(xc?.obj);
						tla.release.resolve();
						const result = await pending;
						expect(result.ok, `${id}: the released load settles successfully`).toBe(true);
					} else {
						const result = await pending;
						if (n === 10) {
							expect(result.ok).toBe(false);
							expect(record(hostRequire(path.join(root, cFile))).obj).toBe(xc?.obj);
						} else {
							expect(result.ok).toBe(true);
							const a = record(result.value);
							const ac = valueOf(await call(a, "c"), kind);
							expect(
								record(hostRequire(path.join(root, cFile))).obj,
								`HS${n}: earlier start wins after successful publication`,
							).toBe(ac.obj);
							if (xc) expect(ac.obj).not.toBe(xc.obj);
							const rankOfA = rank(String(a.key));
							const rankOfX = rank(String(x.key));
							expect(String(rankOfA), `HS${n}: A's start rank`).toMatch(/^\d+$/);
							expect(String(rankOfX), `HS${n}: X's start rank`).toMatch(/^\d+$/);
							expect(Number(rankOfA), `HS${n}: A started first`).toBeLessThan(Number(rankOfX));
							expect(events(id, "C").filter(e => rank(e.key) === rank(String(a.key)))).toHaveLength(1);
						}
					}
				} finally {
					g.release();
					tla?.release.resolve();
					await pending;
					g.restore();
				}
			});
		}

	let hp = 0;
	for (const order of ["AX", "XA"] as const)
		for (const first of ["import", "require"] as const) {
			const id = `HP${++hp}`;
			it(`${id} package plain record is owner-free (${order}/${first}-first)`, async () => {
				const root = await writePackage({
					"package.json": pkg(id),
					"b.ts": source(id, "B"),
					"node_modules/p/package.json": pkg("p", { exports: "./index.ts" }),
					"node_modules/p/index.ts": `${event(id, "P", "es")}export const obj={};export const read=()=>require(["../../b","ts"].join("."));`,
					"a.ts": 'import * as b from "./b.ts";import * as p from "p";export {b,p};',
					"x.ts": 'import * as p from "p";export {p};',
					"t.ts": heldCode(id, "T", 'import * as b from "./b.ts";export {b};', "b"),
				});
				const modules: Record<string, Mod> = {};
				for (const who of order) modules[who] = await load(path.join(root, `${who.toLowerCase()}.ts`), "memo");
				const target = path.join(root, "node_modules/p/index.ts");
				const native = first === "import" ? record(await nativeImport(target)) : record(hostRequire(target));
				const other = first === "import" ? record(hostRequire(target)) : record(await nativeImport(target));
				expect(native.obj).toBe(other.obj);
				for (const who of ["A", "X"]) expect(record(modules[who].p).obj).not.toBe(native.obj);
				expect(record(modules.A.p).obj).not.toBe(record(modules.X.p).obj);
				const t = await held(id, "T", path.join(root, "t.ts"));
				try {
					for (const stage of ["held", "settled"]) {
						expect(record(call(native, "read")).obj).toBe(record(hostRequire(path.join(root, "b.ts"))).obj);
						expect(record(call(record(modules.A.p), "read")).obj).toBe(record(modules.A.b).obj);
						if (stage === "held") {
							t.release();
							await t.settled;
						}
					}
					expect(events(id, "P")).toHaveLength(3);
					expect(events(id, "P").filter(e => rank(e.key) === null)).toHaveLength(1);
				} finally {
					t.release();
					await t.settled;
				}
			});
		}

	for (const n of [1, 2, 3, 4, 5, 6] as const)
		for (const edge of n === 1
			? ["absolute", "file"]
			: n === 4
				? ["absolute", "file", "package"]
				: n === 2
					? ["borrowed", "barrel"]
					: n === 5
						? ["relative", "imports"]
						: ["package"]) {
			it(`${n === 6 ? "H6/E5" : `H${n}`}/${edge} exception precedence while a tagging owner holds and after it settles`, async () => {
				const id = `H${n}.${edge}`;
				if (n === 6) {
					await unknownKindCache();
					return;
				}
				const file = "p.ts";
				const root = await writePackage({
					"package.json": pkg(id, { imports: { "#p": `./${file}` }, exports: `./${file}` }),
					[file]: source(id, "P"),
					"node_modules/exporter/package.json": pkg("exporter", { exports: "./index.ts" }),
					"node_modules/exporter/index.ts":
						"import {createRequire} from 'node:module';export const r=createRequire(import.meta.url);",
					"barrel.ts": "export {r} from 'exporter';",
				});
				const target = path.join(root, file);
				if (edge === "package") await fs.promises.symlink(root, path.join(root, "node_modules/p"), "dir");
				let native: Mod | undefined;
				if (n === 3) native = record(hostRequire(target));
				const dependency =
					edge === "absolute"
						? target
						: edge === "file"
							? url.pathToFileURL(target).href
							: edge === "relative"
								? `./${file}`
								: edge === "imports"
									? "#p"
									: "p";
				const reach =
					edge === "borrowed" || edge === "barrel"
						? `import {r} from ${JSON.stringify(edge === "borrowed" ? "exporter" : "./barrel.ts")};const p=r(${JSON.stringify(`../../${file}`)});export {p};`
						: `import * as p from ${JSON.stringify(dependency)};export {p};`;
				await Bun.write(path.join(root, "e.ts"), reach);
				const e = await load(path.join(root, "e.ts"), "memo");
				await Bun.write(
					path.join(root, "t.ts"),
					heldCode(id, "T", `import * as p from "./${file}";export {p};`, "p"),
				);
				const t = await held(id, "T", path.join(root, "t.ts"));
				try {
					const before = events(id, "P").length;
					const host = record(hostRequire(target));
					if (n === 5) expect(host.obj).toBe(record(t.pending.p).obj);
					else if (native) expect(host).toBe(native);
					else {
						expect(host.obj).not.toBe(record(t.pending.p).obj);
						expect(host.obj).not.toBe(record(e.p).obj);
					}
					expect(events(id, "P")).toHaveLength(before + (n === 5 || native ? 0 : 1));
					t.release();
					await t.settled;
					if (n === 5) expect(record(hostRequire(target)).obj).toBe(record(e.p).obj);
					else expect(record(hostRequire(target)).obj).toBe(host.obj);
					expect(record(e.p).obj).not.toBe(record(t.pending.p).obj);
				} finally {
					t.release();
					await t.settled;
				}
			});
		}

	for (const n of [2, 3, 4, 6] as const) {
		it(`E${n} plain-cache reservations retain exact native records without context adoption`, async () => {
			const id = `E${n}`;
			const file = "p.ts";
			const root = await writePackage({
				"package.json": pkg(id),
				[file]: source(id, "P"),
				"e.ts": `export * from "./${file}";`,
			});
			const target = path.join(root, file);
			let native: unknown;
			if (n === 3 || n === 6) native = n === 6 ? await nativeImport(target) : hostRequire(target);
			if (n === 2 || n === 3 || n === 4) {
				await Bun.write(
					path.join(root, "dep.ts"),
					`export * from ${JSON.stringify(n === 4 ? url.pathToFileURL(target).href : target)};`,
				);
				const dep = await load(path.join(root, "dep.ts"), "memo");
				const plain = hostRequire(target);
				if (native) expect(plain).toBe(native);
				native = plain;
				expect(record(dep).obj).not.toBe(record(plain).obj);
			}
			const nativeRecord = hostRequire.cache[target];
			const own = await load(path.join(root, "e.ts"));
			if (n === 6) {
				expect(
					hostRequire.cache[target],
					"native ES namespaces are not qualifying CommonJS records",
				).toBeUndefined();
				expect(record(own).obj).not.toBe(record(native).obj);
			} else {
				expect(hostRequire.cache[target]).toBe(nativeRecord);
				expect(hostRequire(target)).toBe(native);
			}
		});
	}
});

describe("v18 native parity", () => {
	for (const link of ["real", "symlink"] as const)
		for (const mode of ["default", "memo"] as const) {
			it(`NP1 ${link}/${mode} resolves imports, self names, conditions and metadata from physical bases`, async () => {
				async function fixture(native: boolean) {
					const id = `NP1.${link}.${mode}.${native}`;
					const root = await writePackage({
						"package.json": pkg(id),
						"packages/self/package.json": pkg("self", {
							exports: { ".": "./main.ts", "./value": "./sibling.js" },
							imports: { "#value": "./sibling.js" },
						}),
						"packages/self/sibling.js": `${event(id, "sibling", "es")}export const version='value';export const obj={};`,
						"packages/self/main.ts": [
							'import * as bare from "dep";import * as internal from "#value";import * as self from "self/value";',
							'import {createRequire} from "node:module";import * as builtin from "node:path";',
							"const req=createRequire(import.meta.url);",
							'export {bare,internal,self,builtin};export const meta={resolved:import.meta.resolve("#value"),sibling:new URL("./sibling.js",import.meta.url).href,required:req("dep"),requirePath:req.resolve("dep"),filename:__filename,dirname:__dirname};',
							'export async function read(){const bareName=["d","ep"].join("");const hashName=["#","value"].join("");return {bare:await import(bareName),internal:await import(hashName),self:await import("self/value")}}',
						].join("\n"),
						"packages/self/node_modules/dep/package.json": pkg("dep", {
							exports: { ".": { import: "./import.ts", require: "./require.cjs" } },
						}),
						"packages/self/node_modules/dep/import.ts": `${event(id, "import-branch", "es")}export const branch='import';export const obj={};`,
						"packages/self/node_modules/dep/require.cjs": `${event(id, "require-branch", "cjs")}module.exports={branch:'require',obj:{}};`,
					});
					await fs.promises.mkdir(path.join(root, "node_modules"));
					await fs.promises.symlink(path.join(root, "packages/self"), path.join(root, "node_modules/self"), "dir");
					const entry = path.join(root, link === "real" ? "packages/self/main.ts" : "node_modules/self/main.ts");
					return { id, root, mod: record(await (native ? nativeImport(entry) : load(entry, mode))) };
				}
				const native = await fixture(true);
				const owned = await fixture(false);
				for (const { root, mod } of [native, owned]) {
					const dynamic = record(await call(mod, "read"));
					expect(dynamic.bare).toBe(mod.bare);
					expect(dynamic.internal).toBe(mod.internal);
					expect(dynamic.self).toBe(mod.self);
					expect(record(mod.internal).obj).toBe(record(mod.self).obj);
					expect(record(mod.bare).branch).toBe("import");
					expect(record(record(mod.meta).required).branch).toBe("require");
					expect(mod.builtin).toBe(await nativeImport("node:path"));
					const physical = path.join(root, "packages/self");
					const id = root === native.root ? native.id : owned.id;
					for (const file of ["sibling", "import-branch", "require-branch"])
						expect(events(id, file)).toHaveLength(1);
					expect(url.fileURLToPath(String(record(mod.meta).resolved))).toBe(path.join(physical, "sibling.js"));
					expect(url.fileURLToPath(String(record(mod.meta).sibling))).toBe(path.join(physical, "sibling.js"));
					expect(record(mod.meta).filename).toBe(path.join(physical, "main.ts"));
					expect(record(mod.meta).dirname).toBe(physical);
					expect(record(mod.meta).requirePath).toBe(path.join(physical, "node_modules/dep/require.cjs"));
				}
				expect(Object.keys(owned.mod).sort()).toEqual(Object.keys(native.mod).sort());
				expect(record(owned.mod.internal).obj).not.toBe(record(native.mod.internal).obj);
			});
		}

	const assetTypes = [
		"json",
		"jsonc",
		"toml",
		"yaml",
		"xml",
		"md",
		"text",
		"file",
		"sqlite",
		"css",
		"html",
		"wasm",
		"napi",
		"bytes",
		"js",
		"unknown",
	] as const;
	for (const type of assetTypes)
		for (const form of ["static", "dynamic", "runtime"] as const)
			for (const importer of ["own", "dependency"] as const)
				for (const mode of ["default", "memo"] as const) {
					it(`inventories native asset interpretations NP2/${type}/${form}/${importer}/${mode}`, async () => {
						const id = `NP2.${type}.${form}.${importer}.${mode}`;
						const make = async (native: boolean, version: number) => {
							const root = await writePackage({ "package.json": pkg("assets") });
							const dir = importer === "own" ? root : path.join(root, "node_modules/holder");
							const asset = path.join(dir, "asset.js");
							const bytes = assetBytes(type, version);
							if (type === "sqlite") {
								await fs.promises.mkdir(dir, { recursive: true });
								const db = new Database(asset, { create: true });
								try {
									db.run("CREATE TABLE values_table (value INTEGER)");
									db.query("INSERT INTO values_table VALUES (?)").run(version);
								} finally {
									db.close();
								}
							} else await Bun.write(asset, bytes);
							const code = assetImporter(type, form, version);
							await Bun.write(path.join(dir, "importer.ts"), code);
							if (importer === "dependency") {
								await Bun.write(path.join(dir, "package.json"), pkg("holder", { exports: "./importer.ts" }));
								await Bun.write(
									path.join(root, "node_modules/outer/package.json"),
									pkg("outer", { exports: "./index.ts" }),
								);
								await Bun.write(path.join(root, "node_modules/outer/index.ts"), 'export * from "holder";');
							}
							await Bun.write(
								path.join(root, "e.ts"),
								importer === "own" ? 'export * from "./importer.ts";' : 'export * from "outer";',
							);
							const run = () =>
								native ? nativeImport(path.join(root, "e.ts")) : load(path.join(root, "e.ts"), mode);
							const result = await outcome(run);
							return { root, dir, asset, result, run };
						};
						const native = await make(true, 1);
						const owned = await make(false, 1);
						const nativeResult = await observeAsset(native.result, native.root, type, form);
						const ownedResult = await observeAsset(owned.result, owned.root, type, form);
						expect(ownedResult, `${id}: native twin decides success or unsupported/error outcome`).toEqual(
							nativeResult,
						);
						expect(
							events("asset-code", "asset").filter(e => e.key.includes(`${owned.root}/`)).length,
							`${id}: native asset/code evaluation count`,
						).toBe(events("asset-code", "asset").filter(e => e.key.includes(`${native.root}/`)).length);
						if (record(nativeResult).ok === true && owned.result.ok) {
							const before = record(owned.result.value);
							const first = await assetValue(before, type, form);
							const repeated = await assetValue(before, type, form);
							expect(repeated.value, `${id}: repeated reach retains its asset record`).toBe(first.value);
							if (type === "sqlite") {
								const db = new Database(owned.asset);
								try {
									db.run("UPDATE values_table SET value=2");
								} finally {
									db.close();
								}
							} else await editFile(owned.asset, assetBytes(type, 2));
							await editFile(path.join(owned.dir, "importer.ts"), assetImporter(type, form, 2));
							const changed = await outcome(owned.run);
							if (mode === "memo") {
								expect(changed.value).toBe(owned.result.value);
								expect(record(changed.value).version).toBe(1);
								if (type === "sqlite") {
									// A native SQLite import can expose a live handle. Compare that
									// behavior with the retained native twin rather than invent a snapshot.
									const db = new Database(native.asset);
									try {
										db.run("UPDATE values_table SET value=2");
									} finally {
										db.close();
									}
									expect(await observeAsset(changed, owned.root, type, form)).toEqual(
										await observeAsset(native.result, native.root, type, form),
									);
								} else expect(await observeAsset(changed, owned.root, type, form)).toEqual(ownedResult);
							} else {
								const secondNative = await make(true, 2);
								expect(await observeAsset(changed, owned.root, type, form)).toEqual(
									await observeAsset(secondNative.result, secondNative.root, type, form),
								);
								expect(
									events("asset-code", "asset").filter(
										e => e.key.includes(`${owned.root}/`) && e.version === "2",
									).length,
								).toBe(
									events("asset-code", "asset").filter(
										e => e.key.includes(`${secondNative.root}/`) && e.version === "2",
									).length,
								);
								expect(record(changed.value).version).toBe(2);
							}
						} else {
							// Unsupported native interpretations remain error rows, not skips.
							expect(await observeAsset(owned.result, owned.root, type, form)).toEqual(
								await observeAsset(native.result, native.root, type, form),
							);
						}
					});
				}

	for (const form of ["static", "dynamic", "runtime"] as const)
		for (const importer of ["own", "dependency"] as const)
			for (const mode of ["default", "memo"] as const) {
				it(`inventories native asset interpretations NP2/napi-valid/${form}/${importer}/${mode}`, async () => {
					const id = `NP2.napi-valid.${form}.${importer}.${mode}`;
					const payload = await pinnedAddonPayload();
					const run = async (native: boolean) => {
						const work = await writePackage({ "package.json": pkg(id) });
						return runAddonChild(
							work,
							[
								'import assert from "node:assert/strict";import * as fs from "node:fs";import * as path from "node:path";',
								...(native
									? []
									: [
											`import {loadLegacyPiModule} from ${JSON.stringify(import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"))};`,
										]),
								`const row=${JSON.stringify({ native, form, importer, mode })};const payload=${JSON.stringify(payload)};`,
								NAPI_SCENARIO,
							].join("\n"),
							`${id}/${native ? "native" : "graph"}`,
						);
					};
					const native = await run(true);
					const owned = await run(false);
					console.info(
						JSON.stringify({ case: id, bun: Bun.version, sha256: payload.sha256, native, graph: owned }),
					);
					expect(owned.result, `${id}: a valid addon follows its same-Bun typed-import outcome`).toEqual(
						native.result,
					);
				}, 120_000);
			}

	for (const behavior of ["dynamic", "primitive", "late"] as const) {
		const run = async (native: boolean, mode: "es-import" | "require") => {
			const id = `NP3.${behavior}.${mode}.${native}`;
			const body =
				behavior === "primitive"
					? "module.exports=29;"
					: behavior === "dynamic"
						? 'exports["dy"+"namic"]=3;Object.defineProperty(exports,"defined",{enumerable:true,value:7});'
						: "module.exports={value:1};module.exports.change=()=>{module.exports.value=2};module.exports.replace=()=>{module.exports={value:3}};";
			const root = await writePackage({
				"package.json": pkg(id),
				"a.cjs": `${event(id, "A", "cjs")}${body}`,
				"b.cjs": 'const a=require("./a.cjs");module.exports={partial:a.name,loadedDuring:a.loading};',
				"star.ts": 'export * from "./a.cjs";',
				"e.ts":
					'import a from "./a.cjs";export {a};export * from "./a.cjs";export const read=()=>require("./a.cjs");',
				"e.cjs":
					'const a=require("./a.cjs");const star=require("./star.ts");module.exports={a,star,read:()=>require("./a.cjs")};',
			});
			const entry = path.join(root, mode === "es-import" ? "e.ts" : "e.cjs");
			const mod =
				mode === "es-import"
					? record(await (native ? nativeImport(entry) : load(entry)))
					: native
						? record(hostRequire(entry))
						: valueOf(await load(entry), "cjs");
			const first = mod.a;
			const star = mode === "es-import" ? mod : record(mod.star);
			const exportNames = Object.keys(Object(first)).sort();
			const starBefore = behavior === "dynamic" ? { dynamic: star.dynamic, defined: star.defined } : star.value;
			expect(call(mod, "read")).toBe(first);
			let changed: unknown;
			let replaced: unknown;
			let changedNames: string[] | undefined;
			let replacedNames: string[] | undefined;
			let starChanged: unknown;
			if (behavior === "late") {
				const held = record(first);
				call(held, "change");
				const afterChange = record(call(mod, "read"));
				expect(afterChange).toBe(held);
				changed = afterChange.value;
				changedNames = Object.keys(afterChange).sort();
				starChanged = star.value;
				call(held, "replace");
				const afterReplace = record(call(mod, "read"));
				expect(afterReplace).not.toBe(held);
				expect(call(mod, "read")).toBe(afterReplace);
				replaced = afterReplace.value;
				replacedNames = Object.keys(afterReplace).sort();
			}
			expect(events(id, "A")).toHaveLength(1);
			return {
				names: Object.keys(mod).sort(),
				exportNames,
				star: {
					names: Object.keys(star).sort(),
					before: starBefore,
					changed: starChanged,
					after: behavior === "dynamic" ? { dynamic: star.dynamic, defined: star.defined } : star.value,
				},
				value:
					behavior === "primitive"
						? first
						: behavior === "dynamic"
							? { dynamic: record(first).dynamic, defined: record(first).defined }
							: { changed, replaced, held: record(first).value },
				changedNames,
				replacedNames,
				order: state(id).events.map(({ file, phase, version }) => ({ file, phase, version })),
			};
		};
		for (const mode of ["es-import", "require"] as const) {
			it(`NP3/${behavior}/${mode} preserves CommonJS exports, star values and late changes beside its same-mode native twin`, async () => {
				const owned = await run(false, mode);
				const native = await run(true, mode);
				expect(owned).toEqual(native);
			});
		}
	}

	for (const mode of ["es-import", "require"] as const) {
		it(`NP3/cycle/${mode} preserves partial exports, module.loaded, export names and evaluation order beside its same-mode native twin`, async () => {
			const run = async (native: boolean) => {
				const id = `NP3.cycle.${mode}.${native}`;
				const root = await writePackage({
					"package.json": pkg(id),
					"a.cjs": `${event(id, "A", "cjs", "v1", "start")}exports.name="a";exports.loading=module.loaded;const b=require("./b.cjs");exports.partial=b.partial;exports.bLoaded=b.ownLoaded;exports.loadedDuring=b.loadedDuring;${event(id, "A", "cjs")}`,
					"b.cjs": `${event(id, "B", "cjs", "v1", "start")}const own=module.loaded;const a=require("./a.cjs");module.exports={partial:a.name,loadedDuring:a.loading,ownLoaded:own};${event(id, "B", "cjs")}`,
					"e.ts":
						'import a from "./a.cjs";export {a};export * from "./a.cjs";export const read=()=>require("./a.cjs");',
					"e.cjs": 'const a=require("./a.cjs");module.exports={a,read:()=>require("./a.cjs")};',
				});
				const entry = path.join(root, mode === "es-import" ? "e.ts" : "e.cjs");
				const mod =
					mode === "es-import"
						? record(await (native ? nativeImport(entry) : load(entry)))
						: native
							? record(hostRequire(entry))
							: valueOf(await load(entry), "cjs");
				const first = record(mod.a);
				expect(call(mod, "read")).toBe(first);
				expect(first.partial).toBe("a");
				for (const file of ["A", "B"]) {
					expect(events(id, file, "start")).toHaveLength(1);
					expect(events(id, file)).toHaveLength(1);
				}
				return {
					loaded: { a: first.loading, b: first.bLoaded },
					observables: {
						names: Object.keys(mod).sort(),
						exportNames: Object.keys(first).sort(),
						name: first.name,
						partial: first.partial,
						star: mode === "es-import" ? { name: mod.name, partial: mod.partial } : undefined,
						order: state(id).events.map(({ file, phase, version }) => ({ file, phase, version })),
					},
				};
			};
			const owned = await run(false);
			const native = await run(true);
			console.info(
				JSON.stringify({
					case: "NP3/cycle",
					mode,
					bun: Bun.version,
					graphLoaded: owned.loaded,
					nativeLoaded: native.loaded,
				}),
			);
			expect(owned.loaded, `NP3/cycle/${mode}: module.loaded while a is still running`).toEqual(native.loaded);
			expect(owned.observables).toEqual(native.observables);
		});
	}
	for (const behavior of ["simple-cycle", "package-cycle", "live", "default-shape", "interop"] as const) {
		it(`NP4/${behavior} ES live values, cycles and default/__esModule shape match native`, async () => {
			const run = async (native: boolean) => {
				const id = `NP4.${behavior}.${native}`;
				const inPackage = behavior === "package-cycle";
				const base = inPackage ? "node_modules/live/" : "";
				const body =
					behavior === "interop"
						? "export const __esModule=true;export default {value:1};export const obj={};"
						: behavior === "live"
							? "export let value=1;export const obj={};export const read=()=>value;export const change=()=>{value++};export default obj;"
							: 'import {readA} from "./b.ts";export let value=1;export const obj={};export const read=()=>readA();export const change=()=>{value++};export default obj;';
				const root = await writePackage({
					"package.json": pkg(id),
					[`${base}a.ts`]: `${event(id, "A", "es")}${body}`,
					[`${base}b.ts`]: 'import {value} from "./a.ts";export const readA=()=>value;',
					...(inPackage ? { "node_modules/live/package.json": pkg("live", { exports: "./a.ts" }) } : {}),
					"e.ts": `import * as a from ${JSON.stringify(inPackage ? "live" : "./a.ts")};export {a};`,
				});
				const mod = record(await (native ? nativeImport(path.join(root, "e.ts")) : load(path.join(root, "e.ts"))));
				const a = record(mod.a);
				if (behavior !== "interop") {
					expect(call(a, "read")).toBe(1);
					call(a, "change");
					expect(a.value).toBe(2);
					expect(call(a, "read")).toBe(2);
				}
				const shapes = [Object.keys(a).sort()];
				if (behavior === "default-shape") {
					for (const hasDefault of [false, true]) {
						await editFile(
							path.join(root, "a.ts"),
							`${event(id, "A", "es", hasDefault ? "added" : "removed")}export const obj={};export const value=3;${hasDefault ? "export default obj;" : ""}`,
						);
						const next = native
							? record(await nativeImport(`${path.join(root, "a.ts")}?native-version=${hasDefault}`))
							: record((await load(path.join(root, "e.ts"))).a);
						shapes.push(Object.keys(next).sort());
						expect(Object.hasOwn(next, "default")).toBe(hasDefault);
					}
				}
				expect(events(id, "A")).toHaveLength(behavior === "default-shape" ? 3 : 1);
				return {
					shapes,
					value: a.value,
					esModule: a.__esModule,
					defaultShape: isRecord(a.default) ? Object.keys(a.default).sort() : typeof a.default,
				};
			};
			expect(await run(false)).toEqual(await run(true));
		});
	}

	for (const place of ["own", "dependency"] as const)
		for (const mode of ["default", "memo"] as const) {
			it(`NP5/${place}/${mode} pending and settled TLA owned require follows the same-Bun refusal without another evaluation`, async () => {
				const run = async (native: boolean) => {
					const id = `NP5.${place}.${mode}.${native}`;
					const target = place === "own" ? "target.ts" : "node_modules/tla/index.ts";
					const spec = place === "own" ? "./target.ts" : "tla";
					const root = await writePackage({
						"package.json": pkg(id),
						[target]:
							heldCode(id, "target", `${event(id, "target", "es", "v1", "start")}export const obj={};`, "obj") +
							event(id, "target", "es"),
						"node_modules/tla/package.json": pkg("tla", { exports: "./index.ts" }),
						"e.ts": `export const start=()=>import(${JSON.stringify(spec)});export const read=()=>require(${JSON.stringify(spec)});`,
					});
					const entry = record(
						await (native ? nativeImport(path.join(root, "e.ts")) : load(path.join(root, "e.ts"), mode)),
					);
					const g = gate(id, "target");
					const pending = Promise.resolve(call(entry, "start"));
					try {
						await Promise.race([g.entered.promise, pending]);
						const refused = await outcome(() => call(entry, "read"));
						expect(events(id, "target", "start")).toHaveLength(1);
						g.release.resolve();
						const ns = record(await pending);
						const settled = await outcome(() => call(entry, "read"));
						expect(settled.ok).toBe(true);
						expect(record(settled.value).obj).toBe(ns.obj);
						expect(events(id, "target")).toHaveLength(1);
						return {
							refused: refused.ok,
							error: errorClass(refused.error),
							starts: events(id, "target", "start").length,
						};
					} finally {
						g.release.resolve();
						await pending;
					}
				};
				expect(await run(false)).toEqual(await run(true));
			});
		}
	it("NP6 lazy first reach reads disk, later reaches reuse the record, default reload reads a later edit beside native twins", async () => {
		for (const native of [true, false]) {
			const id = `NP6.${native}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"f.ts": source(id, "F"),
				"e.ts": 'export const lazy=()=>import("./f.ts");',
			});
			const e = record(
				await (native ? nativeImport(path.join(root, "e.ts")) : load(path.join(root, "e.ts"), "memo")),
			);
			await editFile(path.join(root, "f.ts"), source(id, "F", "es", "v2"));
			const first = record(await call(e, "lazy"));
			expect(first.version).toBe("v2");
			expect(await call(e, "lazy")).toBe(first);
			await editFile(
				path.join(root, "f.ts"),
				`${event(id, "F", "es", "v3")}export const version="v3";export const obj={};`,
			);
			expect(await call(e, "lazy")).toBe(first);
			const next = native
				? record(await nativeImport(`${path.join(root, "f.ts")}?native-reload=3`))
				: record(await call(await load(path.join(root, "e.ts")), "lazy"));
			expect(next.version).toBe("v3");
			expect(Object.hasOwn(next, "default")).toBe(false);
			expect(next.obj).not.toBe(first.obj);
			expect(events(id, "F").map(e => e.version)).toEqual(["v2", "v3"]);
		}
	});
	it("NP7 discloses the unowned plain typed-import outcome without calling it graph asset parity", async () => {
		const id = "NP7";
		const root = await writePackage({
			"package.json": pkg(id),
			"asset.js": `${source(id, "code")}export const marker="code";`,
			"e.ts": 'export * from "./asset.js";',
		});
		const mod = await load(path.join(root, "e.ts"));
		const observed = await outcome(() => nativeImport(path.join(root, "asset.js"), { with: { type: "text" } }));
		state(id).observations.push({
			bun: Bun.version,
			codeObject: mod.obj,
			outcome: observed,
			evaluations: events(id, "code"),
		});
		console.info(
			JSON.stringify({
				case: id,
				bun: Bun.version,
				outcome: observed.ok
					? {
							ok: true,
							exports: Object.keys(record(observed.value)).sort(),
							defaultType: typeof record(observed.value).default,
						}
					: { ok: false, error: errorClass(observed.error) },
				events: events(id, "code"),
			}),
		);
		// The raw outcome is the disclosure evidence. This assertion protects the
		// already-created graph record, not an unsupported promise for host assets.
		expect(mod.version).toBe("v1");
		expect(events(id, "code").filter(e => rank(e.key) === rank(events(id, "code")[0].key))).toHaveLength(1);
	});
});

function assetBytes(type: string, version: number): string | Uint8Array {
	switch (type) {
		case "json":
			return `{"value":${version}}\n`;
		case "jsonc":
			return `// asset\n{"value":${version},}\n`;
		case "toml":
			return `value = ${version}\n`;
		case "yaml":
			return `value: ${version}\n`;
		case "xml":
			return `<value>${version}</value>`;
		case "md":
			return `# Asset ${version}\n`;
		case "text":
			return `\tasset ${version}\n`;
		case "css":
			return `.asset { opacity: ${version / 10}; }\n`;
		case "html":
			return `<html><body>asset ${version}</body></html>`;
		case "wasm":
			return new Uint8Array([
				0,
				97,
				115,
				109,
				1,
				0,
				0,
				0,
				1,
				5,
				1,
				96,
				0,
				1,
				127,
				3,
				2,
				1,
				0,
				7,
				7,
				1,
				3,
				114,
				117,
				110,
				0,
				0,
				10,
				6,
				1,
				4,
				0,
				65,
				version,
				11,
			]);
		case "napi":
			return "not a native shared object\n";
		default:
			return `${event("asset-code", "asset", "es", String(version))}export const value=${version};export default {value};\n`;
	}
}
function assetImporter(type: string, form: string, version: number): string {
	// These literal import forms are the loading boundary under test.
	const body =
		form === "static"
			? `import data from "./asset.js" with {type:${JSON.stringify(type)}};export const read=()=>data;`
			: form === "dynamic"
				? `export const read=()=>import("./asset.js",{with:{type:${JSON.stringify(type)}}}).then(m=>m.default);`
				: 'export const read=options=>import("./asset.js",options).then(m=>m.default);';
	return `${body}export const version=${version};`;
}
async function assetValue(mod: Mod, type: string, form: string): Promise<{ value: unknown; reads: string[] }> {
	const reads: string[] = [];
	const logged = (name: string, value: Mod) =>
		new Proxy(value, {
			get(target, key, receiver) {
				reads.push(`${name}.get:${String(key)}`);
				return Reflect.get(target, key, receiver);
			},
			ownKeys(target) {
				reads.push(`${name}.keys`);
				return Reflect.ownKeys(target);
			},
			getOwnPropertyDescriptor(target, key) {
				reads.push(`${name}.descriptor:${String(key)}`);
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
	const options = logged("options", { with: logged("attributes", { type }) });
	return { value: await call(mod, "read", ...(form === "runtime" ? [options] : [])), reads };
}
async function assetObservation(value: unknown, root: string): Promise<unknown> {
	if (typeof value === "string") return value.replaceAll(root, "<root>");
	if (value instanceof Uint8Array) return [...value];
	if (value instanceof ArrayBuffer) return [...new Uint8Array(value)];
	if (value instanceof WebAssembly.Module) {
		const instance = new WebAssembly.Instance(value);
		const run = Reflect.get(instance.exports, "run");
		return {
			exports: WebAssembly.Module.exports(value),
			imports: WebAssembly.Module.imports(value),
			run: typeof run === "function" ? run() : undefined,
		};
	}
	if (value instanceof WebAssembly.Instance) {
		const run = Reflect.get(value.exports, "run");
		return { names: Object.keys(value.exports), run: typeof run === "function" ? run() : undefined };
	}
	if (value instanceof Database) return value.query("SELECT value FROM values_table").get();
	if (Array.isArray(value)) return Promise.all(value.map(v => assetObservation(v, root)));
	if (isRecord(value)) {
		const result: Mod = {};
		for (const key of Object.keys(value).sort())
			result[key] = typeof value[key] === "function" ? "function" : await assetObservation(value[key], root);
		return result;
	}
	return value;
}
async function observeAsset(
	result: { ok: boolean; value?: unknown; error?: unknown },
	root: string,
	type: string,
	form: string,
): Promise<unknown> {
	if (!result.ok) return { ok: false, error: errorClass(result.error) };
	const observed = await outcome(() => assetValue(record(result.value), type, form));
	if (!observed.ok) return { ok: false, error: errorClass(observed.error) };
	const value = observed.value as { value: unknown; reads: string[] };
	return {
		ok: true,
		version: record(result.value).version,
		value: await assetObservation(value.value, root),
		reads: value.reads,
	};
}

async function runAddonChild(work: string, program: string, title: string): Promise<Mod> {
	const runner = path.join(work, "runner.ts");
	await Bun.write(runner, program);
	const child = Bun.spawn([process.execPath, runner], {
		cwd: work,
		env: {
			...process.env,
			HOME: path.join(work, "home"),
			TMPDIR: work,
			PI_CODING_AGENT_DIR: path.join(work, "agent"),
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(work, "cache"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exit, `${title}: isolated addon assertions\n${stdout}\n${stderr}`).toBe(0);
	return record(JSON.parse(stdout));
}

interface AddonPayload {
	file: string;
	sha256: string;
	control: Mod;
}
let addonPayloadPromise: Promise<AddonPayload> | undefined;
async function pinnedAddonPayload(): Promise<AddonPayload> {
	if (addonPayloadPromise) return addonPayloadPromise;
	addonPayloadPromise = (async () => {
		const nativeDir = path.dirname(url.fileURLToPath(import.meta.resolve("@oh-my-pi/pi-natives")));
		const tag = `${process.platform}-${process.arch}`;
		const names =
			process.arch === "x64"
				? [`pi_natives.${tag}-modern.node`, `pi_natives.${tag}-baseline.node`, `pi_natives.${tag}.node`]
				: [`pi_natives.${tag}.node`];
		const candidates = names.map(name => path.join(nativeDir, name));
		let file: string | undefined;
		let sha256: string | undefined;
		for (const candidate of candidates) {
			try {
				sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(candidate).arrayBuffer()).digest("hex");
				file = candidate;
				break;
			} catch (error) {
				if (!isRecord(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) throw error;
			}
		}
		assert(
			file && sha256,
			`NP2/napi-valid requires the provisioned repository addon; expected one of: ${candidates.join(", ")}`,
		);
		const work = await writePackage({ "package.json": pkg("addon-control") });
		const control = await runAddonChild(
			work,
			[
				'import assert from "node:assert/strict";import {createRequire} from "node:module";',
				`const addon=createRequire(import.meta.url)(${JSON.stringify(file)});`,
				'assert.equal(typeof addon.visibleWidth,"function");',
				'const widths=[addon.visibleWidth("plain",4),addon.visibleWidth("A\\x1b[31mB\\x1b[0m\\t界",4)];',
				"assert.deepEqual(widths,[5,8]);",
				"process.stdout.write(JSON.stringify({names:Object.keys(addon).sort(),widths,bun:Bun.version}));",
			].join("\n"),
			"NP2/napi-valid native require control",
		);
		expect(control.bun).toBe(Bun.version);
		console.info(JSON.stringify({ case: "NP2/napi-valid/control", file, sha256, ...control }));
		return { file, sha256, control };
	})();
	return addonPayloadPromise;
}

// The payload is immutable. Reloads edit the importer, while a fresh native
// query controls the addon's record identity without rebuilding or rewriting it.
const NAPI_SCENARIO = String.raw`
const root=path.join(import.meta.dir,"fixture");
const dir=row.importer==="own"?root:path.join(root,"node_modules/holder");
await fs.promises.mkdir(dir,{recursive:true});
await Bun.write(path.join(root,"package.json"),JSON.stringify({name:"addon-fixture",type:"module"}));
const asset=path.join(dir,"asset.js");
await fs.promises.copyFile(payload.file,asset);
assert.equal(new Bun.CryptoHasher("sha256").update(await Bun.file(asset).arrayBuffer()).digest("hex"),payload.sha256);
const importer=(version,nativeReload=false)=>{
	const name=JSON.stringify("./asset.js"+(nativeReload?"?native-reload=2":""));
	const body=row.form==="static"
		?"import * as addon from "+name+' with {type:"napi"};export const read=()=>addon;'
		:row.form==="dynamic"
			?'export const read=()=>import('+name+',{with:{type:"napi"}});'
			:'export const read=options=>import('+name+',options);';
	return body+"export const version="+version+";";
};
await Bun.write(path.join(dir,"importer.ts"),importer(1));
if(row.importer==="dependency"){
	await Bun.write(path.join(dir,"package.json"),JSON.stringify({name:"holder",type:"module",exports:"./importer.ts"}));
	await Bun.write(path.join(root,"node_modules/outer/package.json"),JSON.stringify({name:"outer",type:"module",exports:"./index.ts"}));
	await Bun.write(path.join(root,"node_modules/outer/index.ts"),'export * from "holder";');
}
const entry=path.join(root,"e.ts");
await Bun.write(entry,row.importer==="own"?'export * from "./importer.ts";':'export * from "outer";');
const diagnostics=[];
const observe=async(run)=>{
	const reads=[];
	const logged=(name,value)=>new Proxy(value,{
		get(target,key,receiver){reads.push(name+".get:"+String(key));return Reflect.get(target,key,receiver)},
		ownKeys(target){reads.push(name+".keys");return Reflect.ownKeys(target)},
		getOwnPropertyDescriptor(target,key){reads.push(name+".descriptor:"+String(key));return Reflect.getOwnPropertyDescriptor(target,key)}
	});
	const options=logged("options",{with:logged("attributes",{type:"napi"})});
	let mod,namespace;
	try{
		mod=await run();
		namespace=await mod.read(...(row.form==="runtime"?[options]:[]));
	}catch(error){
		const message=error instanceof Error?error.message:String(error);
		diagnostics.push({error:error?.constructor?.name??typeof error,message});
		const messageClass=message.replaceAll(root,"<root>").replaceAll("importer-reload.ts","importer.ts").replaceAll("e-reload.ts","e.ts").replace(/\?(?:omp-native-import=napi(?:&mtime=\d+)?|native-reload=2|mtime=\d+|omp-context=\d+)/g,"");
		return {mod,summary:{ok:false,version:mod?.version,error:error?.constructor?.name??typeof error,messageClass,reads}};
	}
	const addon=namespace.default??namespace;
	assert.deepEqual(Object.keys(addon).sort(),payload.control.names);
	assert.equal(typeof addon.visibleWidth,"function");
	const widths=[addon.visibleWidth("plain",4),addon.visibleWidth("A\x1b[31mB\x1b[0m\t界",4)];
	assert.deepEqual(widths,payload.control.widths);
	return {mod,namespace,addon,summary:{ok:true,version:mod.version,names:Object.keys(namespace).sort(),addonNames:Object.keys(addon).sort(),widths,reads}};
};
const run=()=>row.native?import(entry):loadLegacyPiModule(entry,row.mode==="memo"?{reload:false}:{});
const first=await observe(run);
const repeated=await observe(()=>first.mod??run());
assert.deepEqual(repeated.summary,first.summary);
if(first.summary.ok){
	assert.equal(repeated.namespace,first.namespace);
	assert.equal(repeated.addon,first.addon);
	assert.equal(repeated.addon.visibleWidth,first.addon.visibleWidth);
}
await Bun.write(path.join(dir,"importer.ts"),importer(2));
let reload=run;
if(row.native&&row.mode==="default"){
	await Bun.write(path.join(dir,"importer-reload.ts"),importer(2,true));
	const nextEntry=path.join(root,"e-reload.ts");
	await Bun.write(nextEntry,"export * from "+JSON.stringify("./"+path.relative(root,path.join(dir,"importer-reload.ts")).split(path.sep).join("/"))+";");
	reload=()=>import(nextEntry);
}
const changed=await observe(reload);
let identity;
if(first.summary.ok&&changed.summary.ok){
	assert.equal(changed.mod===first.mod,row.mode==="memo");
	assert.equal(changed.mod.version,row.mode==="memo"?1:2);
	identity={namespace:changed.namespace===first.namespace,addon:changed.addon===first.addon,export:changed.addon.visibleWidth===first.addon.visibleWidth};
	if(row.mode==="memo")assert.deepEqual(identity,{namespace:true,addon:true,export:true});
}
process.stdout.write(JSON.stringify({result:{first:first.summary,repeated:repeated.summary,changed:changed.summary,identity},diagnostics}));
`;

interface HostRow {
	id: string;
	root: "real" | "symlink";
	mode: Mode;
	importer?: "own" | "dependency";
	reach?: "absolute" | "file" | "require" | "borrowed" | "relative" | "imports";
	qualifier?: "relative" | "imports";
	order?: "qualifying-first" | "qualifying-last" | "AX" | "XA";
	nativeFirst?: boolean;
	population?: "package" | "relative" | "imports" | "example" | "nested" | "unrelated";
}

// A staged real host is necessary for #imports: the actual loader runs from
// this matching source tree in the child. Installed manifests are never edited.
let stagedHostPromise: Promise<string> | undefined;
async function stagedHost(): Promise<string> {
	if (stagedHostPromise) return stagedHostPromise;
	stagedHostPromise = (async () => {
		const root = await writePackage({ "package.json": pkg("private-running-host") });
		const findRoot = async (resolved: string) => {
			let dir = path.dirname(await fs.promises.realpath(resolved));
			for (;;) {
				try {
					await fs.promises.access(path.join(dir, "package.json"));
					return dir;
				} catch {
					const parent = path.dirname(dir);
					assert.notEqual(parent, dir);
					dir = parent;
				}
			}
		};
		const coding = await findRoot(
			url.fileURLToPath(import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat")),
		);
		const utils = await findRoot(url.fileURLToPath(import.meta.resolve("@oh-my-pi/pi-utils")));
		const repository = path.dirname(path.dirname(coding));
		for (const [from, name] of [
			[coding, "coding-agent"],
			[utils, "utils"],
		]) {
			const to = path.join(root, "packages", name);
			await fs.promises.cp(path.join(from, "src"), path.join(to, "src"), { recursive: true });
			const manifest = record(await Bun.file(path.join(from, "package.json")).json());
			if (name === "coding-agent") {
				manifest.imports = {
					...(isRecord(manifest.imports) ? manifest.imports : {}),
					"#fixture": "./src/context-fixture.ts",
				};
				manifest.exports = { ...record(manifest.exports), "./context-fixture": "./src/context-fixture.ts" };
			}
			await Bun.write(path.join(to, "package.json"), JSON.stringify(manifest));
		}
		const originalModules = path.join(repository, "node_modules");
		await fs.promises.mkdir(path.join(root, "node_modules/@oh-my-pi"), { recursive: true });
		for (const entry of await fs.promises.readdir(originalModules, { withFileTypes: true })) {
			if (entry.name === "@oh-my-pi") continue;
			await fs.promises.symlink(
				path.join(originalModules, entry.name),
				path.join(root, "node_modules", entry.name),
				entry.isDirectory() ? "dir" : "file",
			);
		}
		for (const entry of await fs.promises.readdir(path.join(originalModules, "@oh-my-pi"), { withFileTypes: true })) {
			const target =
				entry.name === "pi-coding-agent"
					? path.join(root, "packages/coding-agent")
					: entry.name === "pi-utils"
						? path.join(root, "packages/utils")
						: path.join(originalModules, "@oh-my-pi", entry.name);
			await fs.promises.symlink(target, path.join(root, "node_modules/@oh-my-pi", entry.name), "dir");
		}
		const host = path.join(root, "packages/coding-agent");
		await Bun.write(
			path.join(host, "src/context-fixture.ts"),
			[
				'((globalThis[Symbol.for("HB.events")]??=[])).push({key:import.meta.url,version:1});',
				"export const obj={};export const version=1;export const key=import.meta.url;",
			].join("\n"),
		);
		await fs.promises.symlink(host, path.join(root, "linked-host"), "dir");
		return root;
	})();
	return stagedHostPromise;
}

describe("v18 native parity", () => {
	const rows: HostRow[] = [];
	for (const root of ["real", "symlink"] as const)
		for (const mode of ["default", "memo"] as const) {
			for (const importer of ["own", "dependency"] as const)
				for (const reach of ["absolute", "file", "require", "borrowed"] as const)
					rows.push({ id: "HB-a", root, mode, importer, reach });
			for (const reach of ["relative", "imports"] as const)
				rows.push({ id: "HB-a", root, mode, importer: "dependency", reach });
			for (const qualifier of ["relative", "imports"] as const)
				for (const order of ["qualifying-first", "qualifying-last"] as const)
					rows.push({ id: "HB-b", root, mode, qualifier, order });
			for (const order of ["AX", "XA"] as const)
				for (const nativeFirst of [false, true]) rows.push({ id: "HB-c", root, mode, order, nativeFirst });
			for (const population of ["package", "relative", "imports"] as const)
				rows.push({ id: "HB-d", root, mode, population });
			for (const population of ["example", "nested"] as const) rows.push({ id: "HB-e", root, mode, population });
			for (const reach of ["absolute", "file"] as const)
				rows.push({ id: "HB-e", root, mode, population: "unrelated", reach });
		}
	for (const row of rows) {
		const title = `${row.id}/${row.root}/${row.mode}/${row.importer ?? row.population ?? row.qualifier ?? "overlap"}/${row.reach ?? row.order ?? "ordinary"}/${row.nativeFirst ?? ""}`;
		it(`inventories canonical host reach classes ${title}`, async () => {
			const stage = await stagedHost();
			const work = await fs.promises.mkdtemp(path.join(stage, "case-"));
			const runner = path.join(work, "runner.ts");
			const host = path.join(stage, row.root === "real" ? "packages/coding-agent" : "linked-host");
			await Bun.write(
				runner,
				[
					'import assert from "node:assert/strict";import * as fs from "node:fs";import * as path from "node:path";import * as url from "node:url";import {createRequire} from "node:module";import {removeWithRetries} from "@oh-my-pi/pi-utils";',
					`import {loadLegacyPiModule} from ${JSON.stringify(path.join(host, "src/extensibility/plugins/legacy-pi-compat.ts"))};`,
					`const row=${JSON.stringify(row)};const work=${JSON.stringify(work)};const host=${JSON.stringify(host)};`,
					HOST_SCENARIO,
				].join("\n"),
			);
			const child = Bun.spawn([process.execPath, runner], {
				cwd: stage,
				env: {
					...process.env,
					HOME: path.join(work, "home"),
					TMPDIR: work,
					PI_CODING_AGENT_DIR: path.join(work, "agent"),
					BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(work, "cache"),
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exit] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(exit, `${title}: child runtime assertions\n${stderr}`).toBe(0);
			const result = record(JSON.parse(stdout));
			expect(result.id).toBe(row.id);
			expect(result.asserted).toBe(
				row.id === "HB-c"
					? "native/own overlap counts and identities"
					: row.id === "HB-a"
						? "native identity at every non-own reach"
						: row.id === "HB-b"
							? "one contextual record at every own reach"
							: "ordinary classification and edited reload",
			);
		}, 120_000);
	}
});

const HOST_SCENARIO = String.raw`
const native=createRequire(import.meta.url);
const P=fs.realpathSync(native.resolve("@oh-my-pi/pi-coding-agent/context-fixture"));
const actualRoot=fs.realpathSync(path.dirname(path.dirname(P)));
assert.equal(actualRoot,fs.realpathSync(host));
const log=()=>globalThis[Symbol.for("HB.events")]??[];
const write=async(name,body)=>{const target=path.join(work,name);await Bun.write(target,body);return target};
const packageJson=(name,extra={})=>JSON.stringify({name,type:"module",version:"1.0.0",...extra});
await write("package.json",packageJson("host-boundary-extension"));
const load=p=>loadLegacyPiModule(p,row.mode==="memo"?{reload:false}:{});
const importer=(name,from)=>"import * as "+name+" from "+JSON.stringify(from)+";";
const fileURL=url.pathToFileURL(P).href;
const relative=from=>{const p=path.relative(path.dirname(from),P);return p.startsWith(".")?p:"./"+p};
let asserted;
if(row.id==="HB-a"){
  const entry=path.join(work,"e.ts");
  const importerPath=row.importer==="dependency"?path.join(work,"node_modules/dep/index.ts"):entry;
  await write("helper.ts",'import {createRequire} from "node:module";export const r=createRequire(import.meta.url);');
  let code;
  if(row.reach==="borrowed")code='import {r} from '+JSON.stringify(row.importer==="dependency"?"../../helper.ts":"./helper.ts")+';export const p=r('+JSON.stringify(P)+');';
  else if(row.reach==="require")code='export const p=require('+JSON.stringify(P)+');';
  else code=importer("p",row.reach==="file"?fileURL:row.reach==="relative"?relative(importerPath):row.reach==="imports"?"#fixture":P)+"export {p};";
  if(row.importer==="dependency"){
    await write("node_modules/dep/package.json",packageJson("dep",{exports:"./index.ts",imports:{"#fixture":row.reach==="imports"?"@oh-my-pi/pi-coding-agent/context-fixture":"./via.ts"}}));
    if(row.reach!=="imports")await write("node_modules/dep/via.ts","export * from "+JSON.stringify(P)+";");
    await write("node_modules/dep/index.ts",code);code='export {p} from "dep";';
  }
  const before=log().length;
  const mod=await load(await write("e.ts",code));
  const hostRecord=native(P);
  assert.equal(mod.p.obj,hostRecord.obj);
  assert.equal((await import(P)).obj,hostRecord.obj);
  assert.equal(log().filter(e=>/[?&](mtime|omp-context)=/.test(e.key)).length,0);
  assert.deepEqual(log().slice(before).map(e=>e.key),[fileURL]);
  assert.equal(native.cache[P].exports.obj,hostRecord.obj);
  asserted="native identity at every non-own reach";
}else if(row.id==="HB-b"){
  const ownDir=await fs.promises.mkdtemp(path.join(actualRoot,"context-own-"));
  try{
    const entry=path.join(ownDir,"e.ts");
    await Bun.write(path.join(ownDir,"helper.ts"),'import {createRequire} from "module";export const r=createRequire(import.meta.url);');
    const qualifying=importer("p",row.qualifier==="imports"?"#fixture":relative(entry));
    const other=importer("absolute",P)+importer("file",fileURL)+importer("bare","@oh-my-pi/pi-coding-agent/context-fixture")+'import {r} from "./helper.ts";const borrowed=r('+JSON.stringify(P)+');';
    await Bun.write(entry,(row.order==="qualifying-first"?qualifying+other:other+qualifying)+"export {p};export const reaches={absolute,file,bare,borrowed};");
    const mod=await load(entry);
    for(const value of Object.values(mod.reaches))assert.equal(value.obj,mod.p.obj);
    const nativeP=native(P);assert.notEqual(nativeP.obj,mod.p.obj);
    assert.equal(native.cache[P].exports.obj,nativeP.obj);
    assert.equal(log().filter(e=>/[?&](mtime|omp-context)=/.test(e.key)).length,1);
    assert.deepEqual(log().filter(e=>!/[?&](mtime|omp-context)=/.test(e.key)).map(e=>e.key),[fileURL]);
    asserted="one contextual record at every own reach";
  }finally{await removeWithRetries(ownDir)}
}else if(row.id==="HB-c"){
  const ownDir=await fs.promises.mkdtemp(path.join(actualRoot,"context-overlap-"));
  const entered=Promise.withResolvers();const release=Promise.withResolvers();globalThis[Symbol.for("HB.gate")]={entered,release};
  let aPromise;
  try{
    const a=path.join(ownDir,"a.ts");
    await Bun.write(a,importer("p",relative(a))+'export {p};globalThis[Symbol.for("HB.gate")].p=p;globalThis[Symbol.for("HB.gate")].entered.resolve();await globalThis[Symbol.for("HB.gate")].release.promise;');
    const x=await write("x.ts",importer("p",P)+"export {p};");
    const beforeNative=row.nativeFirst?native(P):undefined;
    let xm;
    if(row.order==="XA")xm=await load(x);
    aPromise=load(a);await Promise.race([entered.promise,aPromise]);
    if(!xm)xm=await load(x);
    const ap=globalThis[Symbol.for("HB.gate")].p;
    const hp=native(P);
    assert.equal(xm.p.obj,hp.obj);assert.notEqual(ap.obj,hp.obj);
    if(beforeNative)assert.equal(hp,beforeNative);
    assert.equal((await import(P)).obj,hp.obj);assert.equal(native.cache[P].exports.obj,hp.obj);
    assert.equal(log().filter(e=>/[?&](mtime|omp-context)=/.test(e.key)).length,1);
    assert.deepEqual(log().filter(e=>!/[?&](mtime|omp-context)=/.test(e.key)).map(e=>e.key),[fileURL]);
    release.resolve();const am=await aPromise;assert.equal(am.p.obj,ap.obj);
    assert.equal(native(P),hp);assert.equal(xm.p.obj,hp.obj);
    assert.equal(log().length,2);
    asserted="native/own overlap counts and identities";
  }finally{release.resolve();if(aPromise)await aPromise;await removeWithRetries(ownDir)}
}else{
  const nested=row.population==="nested";
  const packageRoot=nested?await fs.promises.mkdtemp(path.join(actualRoot,"nested-context-")):path.join(work,"node_modules/vendored");
  const p=path.join(packageRoot,"p.ts");
  const child=path.join(packageRoot,"child.ts");
  await Bun.write(path.join(packageRoot,"package.json"),packageJson("@oh-my-pi/pi-coding-agent",{exports:"./p.ts"}));
  const body=v=>'((globalThis[Symbol.for("HB.ordinary")]??=[])).push({key:import.meta.url,version:'+v+'});import * as child from "./child.ts";export {child};export const obj={};export const version='+v+';';
  const childBody=v=>'((globalThis[Symbol.for("HB.child")]??=[])).push({key:import.meta.url,version:'+v+'});export const obj={};export const version='+v+';';
  await Bun.write(p,body(1));await Bun.write(child,childBody(1));
  const own=row.population==="relative"||row.population==="imports"||row.population==="example";
  const entry=row.population==="example"?path.join(actualRoot,"examples/context-"+path.basename(work)+".ts"):path.join(work,"ordinary.ts");
  try{
    if(row.population==="imports"){await fs.promises.symlink(packageRoot,path.join(work,"vendor"),"dir");await write("package.json",packageJson("extension",{imports:{"#ordinary":"./vendor/p.ts"}}))}
    const target=row.population==="package"?"vendored":row.population==="imports"?"#ordinary":own?(()=>{const r=path.relative(path.dirname(entry),p);return r.startsWith(".")?r:"./"+r})():row.population==="unrelated"&&row.reach==="file"?url.pathToFileURL(p).href:p;
    await Bun.write(entry,importer("p",target)+"export {p};");
    const one=await load(entry);assert.equal(one.p.version,1);assert.equal(one.p.child.version,1);
    const plain=native(p);if(own)assert.equal(plain.obj,one.p.obj);else assert.notEqual(plain.obj,one.p.obj);
    if(!own)assert.equal(native(p),plain);
    await Bun.write(p,body(2));await Bun.write(child,childBody(2));
    const two=await loadLegacyPiModule(entry);
    assert.equal(two.p.version,2);assert.equal(two.p.child.version,2);assert.notEqual(two.p.obj,one.p.obj);
    const evaluations=globalThis[Symbol.for("HB.ordinary")];
    assert.equal(evaluations.filter(e=>/[?&](mtime|omp-context)=/.test(e.key)).length,2);
    assert.equal(globalThis[Symbol.for("HB.child")].filter(e=>/[?&](mtime|omp-context)=/.test(e.key)).length,2);
    assert.deepEqual(globalThis[Symbol.for("HB.child")].filter(e=>!/[?&](mtime|omp-context)=/.test(e.key)).map(e=>e.key),own?[]:[url.pathToFileURL(fs.realpathSync(child)).href]);
    asserted="ordinary classification and edited reload";
  }finally{if(row.population==="example")await fs.promises.rm(entry,{force:true});if(nested)await removeWithRetries(packageRoot)}
}
process.stdout.write(JSON.stringify({id:row.id,asserted,events:log()}));
`;

async function crossKindPublication(id: string): Promise<void> {
	const root = await writePackage({
		"package.json": pkg(id),
		"b.ts": source(id, "B"),
		"a.ts": 'import * as b from "./b.ts";import helper from "./helper.cjs";export {b};export const lazy=helper.lazy;',
		"helper.cjs": 'module.exports={lazy:()=>require("dual/shared.js")};',
		"node_modules/dual/package.json": JSON.stringify({ name: "dual", version: "1.0.0", module: "./esm.js" }),
		"node_modules/dual/esm.js": 'import * as shared from "./shared.js";export {shared};',
		"node_modules/dual/shared.js": `${event(id, "shared", "cjs")}if(typeof arguments==="object"){const r=arguments[1],filename=arguments[3];const pending=import("node:module");Reflect.set(arguments[2],"exports",{read:()=>r(["../../b","ts"].join(".")),factory:async()=>(await pending).createRequire(filename)(["../../b","ts"].join("."))});}`,
		"x.ts": 'import {shared} from "dual";export {shared};',
		"t.ts": heldCode(id, "T", 'import * as b from "./b.ts";export {b};', "b"),
	});
	const a = await load(path.join(root, "a.ts"), "memo");
	const t = await held(id, "T", path.join(root, "t.ts"));
	try {
		const x = await load(path.join(root, "x.ts"), "memo");
		expect(Object.hasOwn(record(x.shared), "default")).toBe(false);
		const f = record(call(a, "lazy"));
		expect(record(call(f, "read")).obj).toBe(record(a.b).obj);
		expect(record(await call(f, "factory")).obj).toBe(record(a.b).obj);
		expect(record(call(f, "read")).obj).not.toBe(record(t.pending.b).obj);
		expect(events(id, "shared")).toHaveLength(2);
	} finally {
		t.release();
		await t.settled;
	}
}

describe("v18 native parity", () => {
	for (const form of ["static", "dynamic", "runtime"] as const) {
		it(`inventories native asset interpretations NP2.mixed/${form} one file has separate code and text records through edits`, async () => {
			const id = `NP2.mixed.${form}`;
			const run = async (native: boolean) => {
				const key = `${id}.${native}`;
				const original = `${source(key, "code")}export const marker="original";\n`;
				const root = await writePackage({
					"package.json": pkg(key),
					"asset.js": original,
					"e.ts": `import * as code from "./asset.js";${assetImporter("text", form, 1)}export {code};export const requireCode=()=>require("./asset.js");`,
				});
				const mod = record(await (native ? nativeImport(path.join(root, "e.ts")) : load(path.join(root, "e.ts"))));
				expect((await assetValue(mod, "text", form)).value).toBe(original);
				expect(record(call(mod, "requireCode")).obj).toBe(record(mod.code).obj);
				expect(events(key, "code")).toHaveLength(1);
				const edited = `${event(key, "code", "es", "v2")}export const obj={};export const version="v2";\n`;
				await editFile(path.join(root, "asset.js"), edited);
				const next = native
					? record(await nativeImport(`${path.join(root, "asset.js")}?native-mixed=v2`))
					: await load(path.join(root, "e.ts"));
				if (native) expect(next.version).toBe("v2");
				else {
					expect((await assetValue(next, "text", form)).value).toBe(edited);
					expect(record(next.code).version).toBe("v2");
					expect(Object.hasOwn(record(next.code), "default")).toBe(false);
				}
				expect(events(key, "code").map(e => e.version)).toEqual(["v1", "v2"]);
				return {
					oldShape: Object.keys(record(mod.code)).sort(),
					version: native ? next.version : record(next.code).version,
				};
			};
			expect(await run(false)).toEqual(await run(true));
		});
	}
	it("NP5.entry concurrent callers await one native-equivalent entry TLA evaluation", async () => {
		for (const native of [true, false]) {
			const id = `NP5.entry.${native}`;
			const root = await writePackage({
				"package.json": pkg(id),
				"e.ts":
					heldCode(id, "E", `${event(id, "entry", "es", "v1", "start")}export const obj={};`, "obj") +
					event(id, "entry", "es"),
			});
			const g = gate(id, "E");
			const run = () => (native ? nativeImport(path.join(root, "e.ts")) : load(path.join(root, "e.ts"), "memo"));
			const first = run();
			let second: Promise<unknown> | undefined;
			try {
				await Promise.race([g.entered.promise, first]);
				second = run();
				expect(events(id, "entry", "start")).toHaveLength(1);
				g.release.resolve();
				const [a, b] = await Promise.all([first, second]);
				expect(a).toBe(b);
				expect(events(id, "entry")).toHaveLength(1);
			} finally {
				g.release.resolve();
				await Promise.allSettled([first, ...(second ? [second] : [])]);
			}
		}
	});
});

async function unknownKindCache(): Promise<void> {
	const id = "H6.E5";
	const ownEntry =
		'import {shared as fromDual} from "dual";import * as p from "./node_modules/dual/shared.js";export {p,fromDual};';
	const root = await writePackage({
		"package.json": pkg(id, { type: undefined }),
		"node_modules/dual/package.json": JSON.stringify({ name: "dual", version: "1.0.0", module: "./esm.js" }),
		"node_modules/dual/esm.js": 'import * as shared from "./shared.js";export {shared};',
		"node_modules/dual/shared.js": `${event(id, "P", "cjs")}if(typeof arguments==="object")Reflect.set(arguments[2],"exports",{obj:{},version:"v1"});`,
		"helper.cjs": 'module.exports=require("dual/shared.js");',
		"c.ts": 'import p from "./helper.cjs";export {p};',
		"own.ts": ownEntry,
		"t.ts": heldCode(id, "T", ownEntry, "p,fromDual"),
	});
	const c = await load(path.join(root, "c.ts"), "memo");
	const target = path.join(root, "node_modules/dual/shared.js");
	const plain = hostRequire(target);
	const original = hostRequire.cache[target];
	const es = await load(path.join(root, "own.ts"), "memo");
	expect(es.p).toBe(es.fromDual);
	expect(es.p).not.toBe(c.p);
	expect(hostRequire(target)).toBe(plain);
	expect(hostRequire.cache[target]).toBe(original);
	const t = await held(id, "T", path.join(root, "t.ts"));
	try {
		expect(t.pending.p).toBe(t.pending.fromDual);
		expect(t.pending.p).not.toBe(es.p);
		expect(hostRequire(target)).toBe(t.pending.p);
		expect(record(plain).version).toBe("v1");
	} finally {
		t.release();
		await t.settled;
	}
	expect(hostRequire(target)).toBe(plain);
	expect(hostRequire.cache[target]).toBe(original);
	expect(events(id, "P")).toHaveLength(3);
}

// H2 resolver corrections and parser inputs. Each row runs beside a native twin: a separate
// fixture root of the same shape that native `import()` or a native child loads. A failure
// compares its category (a parse rejection, or the error's class and code) and whether its
// message names the row's specifier, never paths or whole messages.
const BOM_SHEBANG = "\ufeff#!/usr/bin/env bun\n";
/** A subject that throws on its first evaluation in a process, then evaluates its body. */
const PARSER_RETRY_GUARD = [
	'const ompAttempt = Symbol.for("omp.test.parser-input.attempt:" + __filename);',
	"if (globalThis[ompAttempt] !== true) {",
	"\tglobalThis[ompAttempt] = true;",
	'\tthrow new Error("omp first attempt");',
	"}",
	"",
].join("\n");

function failureCategory(result: { ok: boolean; error?: unknown }, token?: string): Mod {
	if (result.ok) return { ok: true };
	const read = (target: unknown, key: string): unknown =>
		typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined;
	const error = result.error;
	const name = String(read(error, "name") ?? typeof error);
	const causeName = String(read(read(error, "cause"), "name") ?? "");
	if ([name, causeName].some(value => value === "SyntaxError" || value === "BuildMessage")) {
		return { ok: false, syntax: true };
	}
	return {
		ok: false,
		name,
		code: read(error, "code") ?? null,
		...(token === undefined ? {} : { namesToken: String(read(error, "message")).includes(token) }),
	};
}

function primitiveExports(mod: Mod): Mod {
	return Object.fromEntries(
		Object.entries(mod).filter(([, value]) => typeof value !== "object" && typeof value !== "function"),
	);
}

/** The prefix of the receipt line that a native validity child prints. */
const NATIVE_RECEIPT = "NV_RECEIPT ";
const NATIVE_CHILD_TIMEOUT_MS = 60_000;

/** Whether a native receipt's outcome holds the error facts that {@link failureCategory} reads. */
function isOutcome(value: unknown): value is Outcome {
	if (!isRecord(value)) return false;
	if (value.ok === true) return true;
	const error = value.error;
	if (value.ok !== false || !isRecord(error) || !isRecord(error.cause)) return false;
	const code = error.code;
	return (
		typeof error.name === "string" &&
		typeof error.cause.name === "string" &&
		(code === null || typeof code === "string" || typeof code === "number")
	);
}

/**
 * Native validity reference: a fresh child of this test's Bun executable calls `import()` on
 * one fixture file and prints one receipt after {@link NATIVE_RECEIPT}. The child's runner
 * imports nothing, has no preload and registers no Bun plugin, and no loader runs in it, so
 * the import takes the unhooked native path; a wrapper keeps its own import or require of the
 * subject. The child gets a frozen environment dictionary, never this process's environment,
 * and checks the names it got before the import. A missing or malformed receipt, another Bun,
 * other environment names, a missing fixture log or an unexpected exit fails the row's setup.
 * A child that catches the import's error still exits zero, so only a valid receipt gives the
 * native outcome. The child's fixture log joins the state of `id`.
 */
async function nativeChildImport(root: string, file: string, id: string): Promise<Outcome> {
	const work = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-context-native-")));
	roots.push(work);
	const env = Object.freeze({
		HOME: path.join(work, "home"),
		TMPDIR: path.join(work, "tmp"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		NO_COLOR: "1",
		TZ: "UTC",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
	});
	for (const dir of [env.HOME, env.TMPDIR]) await fs.promises.mkdir(dir);
	const spec = {
		log: `${LOG}.${id}`,
		target: url.pathToFileURL(path.join(root, file)).href,
		environmentNames: Object.keys(env),
	};
	const runner = path.join(work, "runner.mjs");
	await Bun.write(
		runner,
		[
			`const spec = ${JSON.stringify(spec)};`,
			"const log = { events: [], gates: {}, observations: [] };",
			"globalThis[Symbol.for(spec.log)] = log;",
			'const field = (target, key) => (typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined);',
			"// Names only, before the import: an unexpected or missing name stops the child.",
			"const present = Object.keys(process.env);",
			"const unexpected = present.filter(name => !spec.environmentNames.includes(name)).sort();",
			"const missing = spec.environmentNames.filter(name => !present.includes(name)).sort();",
			"const setup = [];",
			"if (unexpected.length > 0 || missing.length > 0)",
			'\tsetup.push("environment names differ from the frozen set: unexpected " + (unexpected.join(", ") || "none") + "; missing " + (missing.join(", ") || "none"));',
			"let entry = null;",
			"if (setup.length === 0) {",
			"\t// The row's fixture file, chosen at run time: the native acquisition under test.",
			"\ttry {",
			"\t\tawait import(spec.target);",
			"\t\tentry = { ok: true };",
			"\t} catch (error) {",
			'\t\tconst code = field(error, "code") ?? null;',
			"\t\tentry = {",
			"\t\t\tok: false,",
			"\t\t\terror: {",
			'\t\t\t\tname: String(field(error, "name") ?? typeof error),',
			'\t\t\t\tcode: code === null || typeof code === "string" || typeof code === "number" ? code : String(code),',
			'\t\t\t\tcause: { name: String(field(field(error, "cause"), "name") ?? "") },',
			"\t\t\t},",
			"\t\t};",
			"\t}",
			"}",
			"const bun = { version: Bun.version, revision: Bun.revision, execPath: process.execPath };",
			`console.log(${JSON.stringify(NATIVE_RECEIPT)} + JSON.stringify({ setup, bun, entry, log: { events: log.events } }));`,
			"",
		].join("\n"),
	);
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runner], {
		cwd: root,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: NATIVE_CHILD_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const lines = stdout.split("\n").filter(text => text.startsWith(NATIVE_RECEIPT));
	const line = lines[0];
	assert(
		exitCode === 0 && lines.length === 1 && line !== undefined,
		`${id}: setup: expected one native receipt and exit 0 (receipts ${lines.length}, exit ${exitCode}, signal ${child.signalCode}): ${stderr.trim().slice(-1500)}`,
	);
	let receipt: unknown;
	try {
		receipt = JSON.parse(line.slice(NATIVE_RECEIPT.length));
	} catch (error) {
		throw new Error(`${id}: setup: the native child printed a malformed receipt`, { cause: error });
	}
	assert(isRecord(receipt), `${id}: setup: the native receipt is not a record`);
	expect(receipt.setup, `${id}: setup: the native child's environment names`).toEqual([]);
	expect(receipt.bun, `${id}: setup: the native child runs this test's Bun executable`).toEqual({
		version: Bun.version,
		revision: Bun.revision,
		execPath: process.execPath,
	});
	const { entry, log } = receipt;
	assert(isOutcome(entry), `${id}: setup: the native receipt holds no outcome`);
	const logged = isRecord(log) && Array.isArray(log.events) ? log.events : null;
	assert(
		logged !== null &&
			logged.every(item => isRecord(item) && typeof item.file === "string" && typeof item.phase === "string"),
		`${id}: setup: the native receipt holds no fixture log`,
	);
	state(id).events.push(...logged);
	console.info(JSON.stringify({ case: id, target: spec.target, ...receipt }));
	return entry;
}

function bodyPhases(id: string): string[] {
	return state(id)
		.events.filter(entry => entry.file === "body")
		.map(entry => entry.phase);
}

/** Each `facts` that a fixture logged under `file`, in log order; a native child's log joins its id's state. */
function loggedFacts(id: string, file: string): unknown[] {
	return state(id)
		.events.filter(entry => entry.file === file)
		.map(entry => Reflect.get(entry, "facts"));
}

const UNREADABLE_CHILD = path.join(import.meta.dir, "../fixtures/legacy-pi-load-context/unreadable-child.ts");
const UNREADABLE_LOADER = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);
/** The user and group an unreadable-input child runs as when this test runs as root. */
const UNPRIVILEGED_ID = 65534;
const UNREADABLE_CHILD_TIMEOUT_MS = 60_000;
/** What an unreadable-input row asks of its child; the child's spec adds the side, the root and the log. */
type UnreadablePlan = Pick<UnreadableSpec, "entry" | "unreadable" | "sibling" | "row">;
/** A child's record, its fixture log in the shape of this test's state. */
type UnreadableRun = Omit<UnreadableRecord, "log"> & { log: Pick<State, "events" | "observations"> };

/** Opens a tree to another user: every directory traversable (a `writable` one writable too), every file readable. */
async function openTree(dir: string, writable: ReadonlySet<string>): Promise<void> {
	await fs.promises.chmod(dir, writable.has(dir) ? 0o777 : 0o755);
	for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
		const target = path.join(dir, entry.name);
		if (entry.isDirectory()) await openTree(target, writable);
		else await fs.promises.chmod(target, 0o644);
	}
}

/**
 * One side of an unreadable-input row, in a child of its own. Root reads a file of any mode, so
 * a test that runs as root spawns the child as an unprivileged user. The child's tree is open to
 * that user; a manifest the row makes unreadable has mode 0 before the child starts, and a lazy
 * target the child makes unreadable itself is the child's own. The record must show that the
 * child did not run as root and that the file refused its read before the reach it guards; the
 * child's fixture log then joins the row's state.
 */
async function unreadableChild(
	side: Side,
	name: string,
	files: Record<string, string>,
	plan: UnreadablePlan,
): Promise<UnreadableRun & { entry: Outcome }> {
	const asRoot = process.getuid?.() === 0;
	const work = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-context-denied-")));
	roots.push(work);
	const root = path.join(work, "fixture");
	for (const [file, content] of Object.entries(files)) await Bun.write(path.join(root, file), content);
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: path.join(work, "home"),
		TMPDIR: path.join(work, "tmp"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		NO_COLOR: "1",
		TZ: "UTC",
		LC_ALL: "C.UTF-8",
	};
	for (const dir of [env.HOME, env.TMPDIR]) await fs.promises.mkdir(dir);
	const spec: UnreadableSpec = {
		side,
		loaderPath: side === "loader" ? UNREADABLE_LOADER : null,
		environmentNames: Object.keys(env),
		log: `${LOG}.${name}`,
		root,
		...plan,
	};
	const runner = path.join(work, "runner.mjs");
	await Bun.write(
		runner,
		[
			`import { runUnreadableChild } from ${JSON.stringify(UNREADABLE_CHILD)};`,
			`await runUnreadableChild(${JSON.stringify(spec)});`,
			"",
		].join("\n"),
	);
	await openTree(work, new Set([env.HOME, env.TMPDIR]));
	const target = path.join(root, plan.unreadable);
	if (plan.row.kind === "manifest") await fs.promises.chmod(target, 0o000);
	else if (asRoot) await fs.promises.chown(target, UNPRIVILEGED_ID, UNPRIVILEGED_ID);
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runner], {
		cwd: root,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: UNREADABLE_CHILD_TIMEOUT_MS,
		killSignal: "SIGKILL",
		...(asRoot ? { uid: UNPRIVILEGED_ID, gid: UNPRIVILEGED_ID } : {}),
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").find(text => text.startsWith(RECORD_MARKER));
	assert(
		exitCode === 0 && line !== undefined,
		`${name}: the ${side} child printed no record (exit ${exitCode}): ${stderr.trim().slice(-1500)}`,
	);
	const run: UnreadableRun = JSON.parse(line.slice(RECORD_MARKER.length));
	expect(run.setup, `${name}: the ${side} child's preconditions`).toEqual([]);
	expect(run.uid, `${name}: the ${side} child does not run as root`).not.toBe(0);
	const denied = String(run.denied);
	expect(DENIED_CODES, `${name}: the ${side} child's read of ${plan.unreadable} is refused`).toContain(denied);
	const { entry } = run;
	assert(entry, `${name}: the ${side} child reached its entry`);
	state(name).events.push(...run.log.events);
	state(name).observations.push(...run.log.observations);
	return { ...run, entry };
}

describe("H2 resolver corrections", () => {
	const excludedCases = [
		{
			name: "static-import",
			file: "subject.js",
			body: 'import "#blocked";\nexport { value as validValue } from "#valid";',
		},
		{
			name: "named-reexport",
			file: "subject.js",
			body: 'export { default as value } from "#blocked";\nexport { value as validValue } from "#valid";',
		},
		{
			name: "star-reexport",
			file: "subject.js",
			body: 'export * from "#blocked";\nexport { value as validValue } from "#valid";',
		},
		{
			name: "require-called",
			file: "subject.cjs",
			body: 'let blocked = null;\ntry {\n\trequire("#blocked");\n} catch (error) {\n\tblocked = error;\n}\nmodule.exports = { blocked, validValue: require("#valid").value };',
		},
		{
			name: "dynamic-uncalled-es",
			file: "subject.js",
			body: 'export const later = () => import("#blocked");\nexport { value as validValue } from "#valid";',
		},
		{
			name: "dynamic-uncalled-cjs",
			file: "subject.cjs",
			body: 'module.exports = { later: () => import("#blocked"), validValue: require("#valid").value };',
		},
		{
			name: "dynamic-called",
			file: "subject.js",
			body: 'export const blocked = await import("#blocked").then(() => null, error => error);\nexport { value as validValue } from "#valid";',
		},
		{ name: "broader-control", file: "subject.js", body: 'export { value } from "#other";' },
	] as const;
	const blockedCategory = (value: unknown): Mod | null =>
		value === null || value === undefined ? null : failureCategory({ ok: false, error: value }, "#blocked");
	for (const item of excludedCases)
		it(`RF-EXCLUDED.${item.name} leaves an excluded #imports edge to native loading without the broader pattern and pins the later valid edge`, async () => {
			const id = `RF-EXCLUDED.${item.name}`;
			const kind: Kind = item.file.endsWith(".cjs") ? "cjs" : "es";
			const fixture = (name: string) =>
				writePackage({
					"package.json": JSON.stringify({
						name: "rf-excluded",
						version: "1.0.0",
						imports: { "#*": "./fallback.js", "#blocked": null, "#valid": "./valid.js" },
					}),
					"fallback.js": `${event(name, "fallback", "es")}\nexport const value = "fallback";\nexport default "must not load";`,
					"valid.js": `${event(name, "valid", "es")}\nexport const value = "valid";`,
					[item.file]: `${event(name, "subject", kind)}\n${item.body}`,
				});
			const nativeRoot = await fixture(`${id}.native`);
			const root = await fixture(id);
			const native = await outcome(() => nativeImport(path.join(nativeRoot, item.file)));
			const owned = await outcome(() => load(path.join(root, item.file)));
			expect(failureCategory(owned, "#blocked"), `${id}: the load's outcome`).toEqual(
				failureCategory(native, "#blocked"),
			);
			if (native.ok && owned.ok) {
				const nativeValue = valueOf(native.value, kind);
				const ownedValue = valueOf(owned.value, kind);
				expect(Object.keys(ownedValue).sort(), `${id}: export names`).toEqual(Object.keys(nativeValue).sort());
				expect(primitiveExports(ownedValue), `${id}: exported values, the later valid pin included`).toEqual(
					primitiveExports(nativeValue),
				);
				expect(blockedCategory(ownedValue.blocked), `${id}: the caught excluded reach`).toEqual(
					blockedCategory(nativeValue.blocked),
				);
				if (typeof nativeValue.later === "function") {
					const nativeLater = await outcome(() => call(nativeValue, "later"));
					const ownedLater = await outcome(() => call(ownedValue, "later"));
					expect(failureCategory(ownedLater, "#blocked"), `${id}: the called dynamic reach`).toEqual(
						failureCategory(nativeLater, "#blocked"),
					);
				}
				expect(
					codeKeys(path.join(root, "valid.js")).filter(key => rank(key) === null),
					`${id}: the later valid pin never takes the plain key`,
				).toEqual([]);
			}
			for (const file of ["subject", "valid"])
				expect(events(id, file).length, `${id}: ${file} evaluations`).toBe(events(`${id}.native`, file).length);
			const fallback = { native: events(`${id}.native`, "fallback").length, loader: events(id, "fallback").length };
			expect(fallback.loader, `${id}: broader-pattern evaluations equal native`).toBe(fallback.native);
			if (item.name === "broader-control") {
				expect(fallback.native, `${id}: the sensor records a broader-pattern evaluation`).toBeGreaterThan(0);
			} else {
				expect(fallback.loader, `${id}: an excluded edge never evaluates the broader target`).toBe(0);
			}
		});

	it("RF-WORKSPACE a failed advisory workspace scan still reaches the installed ancestor dependency, once", async () => {
		const id = "RF-WORKSPACE";
		const fixture = (name: string) =>
			writePackage({
				"package.json": JSON.stringify({ name: "rf-workspace-root", version: "1.0.0" }),
				"pkgA/package.json": '{"name":"pkgA","workspaces":["a\\u0000b"]}\n',
				"pkgA/subject.mjs": `${event(name, "subject", "es")}\nimport value from "dep";\nexport { value };\nexport const resolved = import.meta.resolve("dep");`,
				"node_modules/dep/package.json": '{"name":"dep","main":"index.cjs"}\n',
				"node_modules/dep/index.cjs": `${event(name, "dep", "cjs")}\nmodule.exports = { value: 42 };`,
			});
		const nativeRoot = await fixture(`${id}.native`);
		const root = await fixture(id);
		const scan = await outcome(() => [
			...new Bun.Glob(path.join("a\u0000b", "package.json")).scanSync({
				cwd: path.join(root, "pkgA"),
				onlyFiles: true,
			}),
		]);
		expect(scan.ok, `${id}: the workspace pattern's scan actually fails`).toBe(false);
		const native = await outcome(() => nativeImport(path.join(nativeRoot, "pkgA/subject.mjs")));
		const owned = await outcome(() => load(path.join(root, "pkgA/subject.mjs")));
		expect(native.ok, `${id}: native resolves the ancestor dependency`).toBe(true);
		expect(failureCategory(owned), `${id}: the load's outcome`).toEqual(failureCategory(native));
		assert(native.ok && owned.ok);
		const nativeMod = record(native.value);
		const ownedMod = record(owned.value);
		expect(record(ownedMod.value).value, `${id}: the dependency's object`).toBe(record(nativeMod.value).value);
		expect(path.relative(root, url.fileURLToPath(String(ownedMod.resolved))), `${id}: the dependency's path`).toBe(
			path.relative(nativeRoot, url.fileURLToPath(String(nativeMod.resolved))),
		);
		expect(events(id, "dep"), `${id}: one evaluation of the dependency`).toHaveLength(
			events(`${id}.native`, "dep").length,
		);
		expect(events(id, "subject")).toHaveLength(1);
	});

	const manifestVariants = [
		"jsonc-comment",
		"jsonc-trailing",
		"bom",
		"array",
		"malformed",
		"unnamed",
		"unknown-type",
		"unreadable",
		"directory",
		"repaired",
	] as const;
	/** The nested manifest; a parsed one names the type opposite its parent's, so parsing shows in the kind. */
	const nestedManifest = (variant: (typeof manifestVariants)[number], parent: string): string | null => {
		const child = parent === "module" ? "commonjs" : "module";
		switch (variant) {
			case "jsonc-comment":
				return `{/* nested */"type":"${child}"}\n`;
			case "jsonc-trailing":
				return `{"type":"${child}",}\n`;
			case "bom":
				return `\ufeff{"type":"${child}"}\n`;
			case "array":
				return "[]\n";
			case "malformed":
			case "repaired":
				return "{\n";
			case "unnamed":
			case "unreadable":
				return `{"type":"${child}"}\n`;
			case "unknown-type":
				return '{"type":"unrecognized"}\n';
			case "directory":
				return null;
		}
	};
	const kindsOf = (id: string): unknown[] =>
		state(id)
			.observations.filter(entry => isRecord(entry) && entry.file === "subject")
			.map(entry => record(entry).argumentsType);
	// The unreadable variant waits for two children; every variant shares the row's ceiling.
	for (const parent of ["module", "commonjs"] as const)
		for (const variant of manifestVariants)
			it(`RF-MANIFEST.${parent}.${variant} gives a nested .js file the module kind of its native twin`, async () => {
				const id = `RF-MANIFEST.${parent}.${variant}`;
				const files = (name: string, manifest: string | null): Record<string, string> => ({
					"package.json": JSON.stringify({ name: "rf-manifest", version: "1.0.0", type: parent }),
					"entry.ts": 'import "./nested/subject.js";\nexport const key = import.meta.url;',
					"nested/subject.js": `${ref(name)}.observations.push({ file: "subject", argumentsType: typeof arguments });`,
					...(manifest === null ? {} : { "nested/package.json": manifest }),
				});
				const fixture = async (name: string, manifest: string | null) => {
					const root = await writePackage(files(name, manifest));
					if (manifest === null) await fs.promises.mkdir(path.join(root, "nested/package.json"));
					return root;
				};
				const manifest = nestedManifest(variant, parent);
				if (variant === "unreadable") {
					// Root reads a file of any mode: each side meets the unreadable manifest in an unprivileged child.
					const plan: UnreadablePlan = {
						entry: "entry.ts",
						unreadable: "nested/package.json",
						sibling: "nested/subject.js",
						row: { kind: "manifest" },
					};
					const nativeName = `${id}.native`;
					const { entry: native } = await unreadableChild("native", nativeName, files(nativeName, manifest), plan);
					const { entry: owned } = await unreadableChild("loader", id, files(id, manifest), plan);
					expect({ outcome: failureCategory(owned), kinds: kindsOf(id) }, `${id}: outcome and kind`).toEqual({
						outcome: failureCategory(native),
						kinds: kindsOf(nativeName),
					});
					return;
				}
				const nativeRoot = await fixture(`${id}.native`, manifest);
				const root = await fixture(id, manifest);
				const native = await outcome(() => nativeImport(path.join(nativeRoot, "entry.ts")));
				const owned = await outcome(() => load(path.join(root, "entry.ts")));
				if (variant === "unknown-type") {
					// An unrecognized type decides no kind: native takes the file's own syntax, ES, and the loader's walk
					// takes it as CommonJS. So the loader follows a twin whose nested manifest says commonjs. Under a
					// module root this guards the boundary: a loader that skipped the nested manifest and took the root's
					// module would give ES. Under a commonjs root the row cannot tell that boundary from inheritance.
					expect(kindsOf(`${id}.native`), `${id}: setup: native gives the ES kind`).toEqual(["undefined"]);
					const twinRoot = await fixture(`${id}.twin`, '{"type":"commonjs"}\n');
					const twin = await outcome(() => nativeImport(path.join(twinRoot, "entry.ts")));
					expect({ outcome: failureCategory(owned), kinds: kindsOf(id) }, `${id}: outcome and kind`).toEqual({
						outcome: failureCategory(twin),
						kinds: kindsOf(`${id}.twin`),
					});
					return;
				}
				expect({ outcome: failureCategory(owned), kinds: kindsOf(id) }, `${id}: outcome and kind`).toEqual({
					outcome: failureCategory(native),
					kinds: kindsOf(`${id}.native`),
				});
				if (variant !== "repaired") return;
				// The repaired manifest is visible to a later load in the same process. Native
				// keeps the manifest it read, so its twin is a new fixture with the repaired bytes.
				const repaired = `{"type":"${parent === "module" ? "commonjs" : "module"}"}\n`;
				await editFile(path.join(root, "nested/package.json"), repaired);
				const repairedNative = await fixture(`${id}.repaired-native`, repaired);
				const nativeAgain = await outcome(() => nativeImport(path.join(repairedNative, "entry.ts")));
				const before = kindsOf(id).length;
				const ownedAgain = await outcome(() => load(path.join(root, "entry.ts")));
				expect(
					{ outcome: failureCategory(ownedAgain), kinds: kindsOf(id).slice(before) },
					`${id}: the same-process load after the repair`,
				).toEqual({ outcome: failureCategory(nativeAgain), kinds: kindsOf(`${id}.repaired-native`) });
			}, 120_000);

	it("RF-REALPATH a missing alias is not remembered: the created symlink then shares the real record", async () => {
		const id = "RF-REALPATH";
		const fixture = (name: string) =>
			writePackage({
				"package.json": pkg(name),
				"real/value.ts": source(name, "value"),
				"real/e.ts":
					'import * as viaAlias from "../alias/value.ts";\nimport * as viaReal from "./value.ts";\nexport { viaAlias, viaReal };\nexport const physical = import.meta.path;\nexport const key = import.meta.url;',
			});
		const link = (root: string) => fs.promises.symlink(path.join(root, "real"), path.join(root, "alias"), "dir");
		const entries = ["real/e.ts", "alias/e.ts"] as const;
		const root = await fixture(id);
		const missingNative = await fixture(`${id}.missing`);
		// Both entries fail while the alias is missing; the load's answers about the alias must not outlive that.
		for (const entry of entries) {
			const owned = await outcome(() => load(path.join(root, entry)));
			const native = await outcome(() => nativeImport(path.join(missingNative, entry)));
			expect(owned.ok, `${id}: ${entry} while the alias is missing`).toBe(native.ok);
		}
		await link(root);
		const createdNative = await fixture(`${id}.created`);
		await link(createdNative);
		for (const entry of entries) {
			const native = await outcome(() => nativeImport(path.join(createdNative, entry)));
			const owned = await outcome(() => load(path.join(root, entry)));
			expect(failureCategory(owned), `${id}: ${entry} after the symlink is created`).toEqual(
				failureCategory(native),
			);
			assert(native.ok && owned.ok);
			const nativeMod = record(native.value);
			const mod = record(owned.value);
			expect(record(nativeMod.viaAlias).obj, `${id}: native gives the alias and the real path one record`).toBe(
				record(nativeMod.viaReal).obj,
			);
			expect(record(mod.viaAlias).obj, `${id}: ${entry} gives the alias and the real path one record`).toBe(
				record(mod.viaReal).obj,
			);
			expect(path.relative(root, String(mod.physical)), `${id}: ${entry} physical path`).toBe(
				path.relative(createdNative, String(nativeMod.physical)),
			);
			expect(
				events(id, "value").filter(e => rank(e.key) === rank(String(mod.key))),
				`${id}: ${entry} evaluates the value once in its load`,
			).toHaveLength(1);
		}
	});

	// The unreadable mutation waits for two children; every mutation shares the row's ceiling.
	for (const mutation of ["delete", "invalid", "unreadable", "add-default", "remove-default"] as const)
		for (const extension of ["mjs", "cjs"] as const)
			it(`RF-DEFAULT.${mutation}.${extension} a lazy import reads its target's current source and default shape as native does`, async () => {
				const id = `RF-DEFAULT.${mutation}.${extension}`;
				const kind: Kind = extension === "cjs" ? "cjs" : "es";
				const lazySource = (name: string, withDefault: boolean) =>
					`${event(name, "lazy", "es")}\nexport const named = 1;${withDefault ? "\nexport default 42;" : ""}\n`;
				const files = (name: string): Record<string, string> => ({
					"package.json": pkg(name, { type: undefined }),
					[`subject.${extension}`]:
						extension === "mjs"
							? 'export const later = () => import("./lazy.js");'
							: 'module.exports = { later: () => import("./lazy.js") };',
					"lazy.js": lazySource(name, mutation !== "add-default"),
				});
				if (mutation === "unreadable") {
					// Root reads a file of any mode: an unprivileged child per side makes the lazy target unreadable.
					const plan: UnreadablePlan = {
						entry: `subject.${extension}`,
						unreadable: "lazy.js",
						sibling: `subject.${extension}`,
						row: { kind: "lazy", take: kind },
					};
					// The comparison observe gives below, from the child's record.
					const reach = async (side: Side, name: string) => {
						const run = await unreadableChild(side, name, files(name), plan);
						if (!run.entry.ok) return { entry: failureCategory(run.entry) };
						assert(run.reached, `${name}: the child reached the lazy target`);
						if (!run.reached.ok) return { entry: { ok: true }, reached: failureCategory(run.reached) };
						return {
							entry: { ok: true },
							reached: { ok: true },
							...run.namespace,
							evaluations: events(name, "lazy").length,
						};
					};
					const native = await reach("native", `${id}.native`);
					const owned = await reach("loader", id);
					expect(owned, `${id}: the lazy reach after the edit`).toEqual(native);
					return;
				}
				const observe = async (name: string, loadEntry: (entry: string) => Promise<unknown>) => {
					const root = await writePackage(files(name));
					const entry = await outcome(() => loadEntry(path.join(root, `subject.${extension}`)));
					if (!entry.ok) return { entry: failureCategory(entry) };
					const lazy = path.join(root, "lazy.js");
					if (mutation === "delete") await fs.promises.rm(lazy);
					else if (mutation === "invalid") await editFile(lazy, "export const broken = ;\n");
					else await editFile(lazy, lazySource(name, mutation === "add-default"));
					const reached = await outcome(() => call(valueOf(entry.value, kind), "later"));
					if (!reached.ok) return { entry: { ok: true }, reached: failureCategory(reached) };
					const namespace = record(reached.value);
					return {
						entry: { ok: true },
						reached: { ok: true },
						names: Object.keys(namespace).sort(),
						hasDefault: "default" in namespace,
						defaultValue: namespace.default ?? null,
						named: namespace.named ?? null,
						evaluations: events(name, "lazy").length,
					};
				};
				const native = await observe(`${id}.native`, entry => nativeImport(entry));
				const owned = await observe(id, entry => load(entry));
				expect(owned, `${id}: the lazy reach after the edit`).toEqual(native);
			}, 120_000);
});

describe("H2 parser inputs", () => {
	it("PI-BOM.member a BOM-plus-shebang member keeps its served placement, physical path and context key, eagerly and as a settled lazy record", async () => {
		const id = "PI-BOM.member";
		const fixture = (name: string) =>
			writePackage({
				"package.json": pkg(name),
				"member.cjs": `${BOM_SHEBANG}${event(name, "member", "cjs")}\nmodule.exports = { sibling: require("./sibling.cjs"), filename: __filename };\n`,
				"sibling.cjs": `${event(name, "sibling", "cjs")}\nmodule.exports = { obj: {} };\n`,
				"member-es.ts": `${BOM_SHEBANG}${event(name, "member-es", "es")}\nimport { value } from "./sibling-es.ts";\nexport const sibling = value;\nexport const physical = import.meta.path;\nexport const key = import.meta.url;\n`,
				"sibling-es.ts": `${event(name, "sibling-es", "es")}\nexport const value = "sibling";\n`,
				"lazy-es.ts": `${BOM_SHEBANG}${event(name, "lazy-es", "es")}\nexport const physical = import.meta.path;\nexport const key = import.meta.url;\n`,
				"e.ts":
					'import member from "./member.cjs";\nimport * as memberEs from "./member-es.ts";\nexport { member, memberEs };\nexport const lazyEs = () => import("./lazy-es.ts");\nexport const key = import.meta.url;\n',
			});
		const nativeRoot = await fixture(`${id}.native`);
		const root = await fixture(id);
		const native = await outcome(() => nativeImport(path.join(nativeRoot, "e.ts")));
		const owned = await outcome(() => load(path.join(root, "e.ts")));
		expect(native.ok, `${id}: native loads the member graph`).toBe(true);
		expect(failureCategory(owned), `${id}: the load's outcome`).toEqual(failureCategory(native));
		assert(native.ok && owned.ok);
		const observe = async (mod: Mod, base: string) => {
			const member = record(mod.member);
			const memberEs = record(mod.memberEs);
			const lazy = await outcome(() => call(mod, "lazyEs"));
			return {
				member: {
					filename: path.relative(base, String(member.filename)),
					sibling: Object.keys(record(member.sibling)),
				},
				memberEs: { sibling: memberEs.sibling, physical: path.relative(base, String(memberEs.physical)) },
				lazy: lazy.ok
					? { physical: path.relative(base, String(record(lazy.value).physical)) }
					: failureCategory(lazy),
			};
		};
		const mod = record(owned.value);
		expect(await observe(mod, root), `${id}: served members and the settled lazy record`).toEqual(
			await observe(record(native.value), nativeRoot),
		);
		for (const file of ["member", "sibling", "member-es", "sibling-es", "lazy-es"])
			expect(events(id, file), `${id}: ${file} evaluations`).toHaveLength(events(`${id}.native`, file).length);
		const loadRank = rank(String(mod.key));
		expect(rank(String(record(mod.memberEs).key)), `${id}: the ES member's context key`).toBe(loadRank);
		expect(rank(String(record(await call(mod, "lazyEs")).key)), `${id}: the lazy member's context key`).toBe(
			loadRank,
		);
		const memberKeys = codeKeys(path.join(root, "member.cjs"));
		expect(
			memberKeys.filter(key => rank(key) === null),
			`${id}: the CommonJS member takes no plain key`,
		).toEqual([]);
		expect(
			memberKeys.filter(key => rank(key) === loadRank),
			`${id}: the CommonJS member's record key`,
		).toHaveLength(1);
	});

	it("PI-BOM.rebuild a BOM-plus-shebang CommonJS body rebuilt after a failed first evaluation runs as its native twin", async () => {
		const id = "PI-BOM.rebuild";
		const fixture = (name: string) =>
			writePackage({
				"package.json": pkg(name),
				"rebuild.cjs": `${BOM_SHEBANG}${PARSER_RETRY_GUARD}${event(name, "rebuild", "cjs")}\nmodule.exports = { sibling: require("./sibling.cjs"), filename: __filename };\n`,
				"sibling.cjs": `${event(name, "sibling", "cjs")}\nmodule.exports = { obj: {} };\n`,
				"e.ts": 'export const reach = () => require("./rebuild.cjs");\nexport const key = import.meta.url;\n',
			});
		const attempts = async (mod: Mod, base: string) => {
			const results: Mod[] = [];
			for (let attempt = 0; attempt < 2; attempt++) {
				const result = await outcome(() => call(mod, "reach"));
				results.push(
					result.ok
						? {
								ok: true,
								filename: path.relative(base, String(record(result.value).filename)),
								sibling: Object.keys(record(record(result.value).sibling)),
							}
						: failureCategory(result, "omp first attempt"),
				);
			}
			return results;
		};
		const nativeRoot = await fixture(`${id}.native`);
		const root = await fixture(id);
		try {
			const native = record(await nativeImport(path.join(nativeRoot, "e.ts")));
			const mod = await load(path.join(root, "e.ts"));
			expect(await attempts(mod, root), `${id}: the failed and the rebuilt evaluation`).toEqual(
				await attempts(native, nativeRoot),
			);
			for (const file of ["rebuild", "sibling"])
				expect(events(id, file), `${id}: ${file} evaluations`).toHaveLength(events(`${id}.native`, file).length);
			const keys = codeKeys(path.join(root, "rebuild.cjs"));
			expect(
				keys.filter(key => rank(key) === null),
				`${id}: the rebuilt body takes no plain key`,
			).toEqual([]);
			expect(
				keys.filter(key => rank(key) === rank(String(mod.key))),
				`${id}: the rebuilt body's record key`,
			).toHaveLength(1);
		} finally {
			// The retry guard's first-attempt flags are process globals keyed by each physical subject.
			for (const base of [root, nativeRoot]) {
				Reflect.deleteProperty(
					globalThis,
					Symbol.for(`omp.test.parser-input.attempt:${path.join(base, "rebuild.cjs")}`),
				);
			}
		}
	});

	it("PI-BOM.rewrite a source-only rewrite of retained BOM-plus-shebang text edits original offsets and keeps the prefix in place", async () => {
		// Bun runs the importer's own text, so no edit moves an offset after its BOM and interpreter line. A load of
		// the driver beside its native twin compares `read()`, `read`'s text, and the positions that a throw after the
		// import on the import's own line and a throw on the next line report; the import gets the load's record.
		const id = "PI-BOM.rewrite";
		const nativeId = `${id}.native`;
		const importerBody = [
			'import { value, key as siblingKey } from "./sibling.ts"; export const sameLine = () => { throw new Error("same line"); };',
			'export const nextLine = () => { throw new Error("next line"); };',
			"export const read = () => value;",
			"export { siblingKey };",
			"",
		].join("\n");
		const driver = (name: string) =>
			[
				'import * as importer from "./importer.ts";',
				"const frameOf = error => {",
				'\tconst line = String(error.stack).split("\\n").find(text => text.includes("importer.ts"));',
				"\tif (line === undefined) return null;",
				'\tconst [frameLine, frameColumn] = line.replace(/\\)$/, "").split(":").slice(-2).map(Number);',
				'\treturn { name: line.includes("(") ? line.trim().split(" ")[1] : null, line: frameLine, column: frameColumn };',
				"};",
				"const thrown = name => {",
				"\ttry {",
				"\t\timporter[name]();",
				"\t\treturn null;",
				"\t} catch (error) {",
				"\t\treturn { line: error.line, column: error.column, originalLine: error.originalLine, originalColumn: error.originalColumn, frame: frameOf(error) };",
				"\t}",
				"};",
				`${logOf(`${LOG}.${name}`)}.events.push({ file: "facts", phase: "complete", facts: { read: importer.read(), text: String(importer.read), sameLine: thrown("sameLine"), nextLine: thrown("nextLine") } });`,
				"export const siblingKey = importer.siblingKey;",
				"export const key = import.meta.url;",
				"",
			].join("\n");
		const fixture = (name: string) =>
			writePackage({
				"package.json": pkg(name),
				"importer.ts": `${BOM_SHEBANG}${importerBody}`,
				"sibling.ts": "export const value = 1;\nexport const key = import.meta.url;\n",
				"drive.mjs": driver(name),
			});
		state(id);
		const nativeRoot = await fixture(nativeId);
		const importer = path.join(nativeRoot, "importer.ts");
		expect(
			[fs.readFileSync(importer, "utf8").charCodeAt(0), (await Bun.file(importer).text()).charCodeAt(0)],
			`${id}: setup: the synchronous read keeps the BOM and the Bun.file read drops it`,
		).toEqual([0xfeff, "#".charCodeAt(0)]);
		const native = await nativeChildImport(nativeRoot, "drive.mjs", nativeId);
		expect(native.ok, `${id}: setup: native runs the driver`).toBe(true);
		const root = await fixture(id);
		const loaded = await outcome(() => load(path.join(root, "drive.mjs")));
		const nativeSide = { outcome: failureCategory(native), facts: loggedFacts(nativeId, "facts") };
		const loaderSide = { outcome: failureCategory(loaded), facts: loggedFacts(id, "facts") };
		console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeSide, loader: loaderSide }));
		expect(loaderSide, `${id}: read(), read's text and each throw's positions are native's`).toEqual(nativeSide);
		assert(loaded.ok);
		const mod = record(loaded.value);
		const loadRank = rank(String(mod.key));
		expect(
			{ keyed: loadRank !== null, sibling: rank(String(mod.siblingKey)) === loadRank },
			`${id}: sibling.ts is the load's record`,
		).toEqual({ keyed: true, sibling: true });
	});

	for (const shape of ["addon-probe", "ownership-closure"] as const)
		for (const invoke of [false, true])
			it(`RF-NONMEMBER.${shape}.${invoke ? "invoked" : "uninvoked"} a BOM-plus-shebang package file outside the graph stays native, with no graph back-edge`, async () => {
				const id = `RF-NONMEMBER.${shape}.${invoke}`;
				const leaf = (name: string, file: string) =>
					`${BOM_SHEBANG}${event(name, file, "cjs")}\nmodule.exports = { argumentsType: typeof arguments };\n`;
				const fixture = (name: string) =>
					writePackage({
						"package.json": pkg(name),
						"entry.mjs":
							'export const read = () => require("probe-only");\nexport const key = import.meta.url;\n',
						"node_modules/probe-only/package.json": '{"name":"probe-only","main":"target.cjs"}\n',
						"node_modules/probe-only/target.cjs":
							shape === "addon-probe"
								? leaf(name, "target")
								: `${event(name, "target", "cjs")}\nmodule.exports = { inner: require("./inner.cjs") };\n`,
						...(shape === "ownership-closure"
							? { "node_modules/probe-only/inner.cjs": leaf(name, "inner") }
							: {}),
					});
				const observe = async (name: string, loadEntry: (entry: string) => Promise<unknown>) => {
					const root = await fixture(name);
					const entry = await outcome(() => loadEntry(path.join(root, "entry.mjs")));
					const reached = invoke && entry.ok ? await outcome(() => call(record(entry.value), "read")) : null;
					return {
						entry: failureCategory(entry),
						reached: reached === null ? null : reached.ok ? reached.value : failureCategory(reached),
						evaluations: ["target", "inner"].map(file => events(name, file).length),
						keys: ["target.cjs", "inner.cjs"].map(file =>
							codeKeys(path.join(root, "node_modules/probe-only", file)).map(key => key.slice(root.length)),
						),
					};
				};
				const native = await observe(`${id}.native`, entry => nativeImport(entry));
				const owned = await observe(id, entry => load(entry));
				expect(owned, `${id}: the non-member's outcome, evaluations and record keys`).toEqual(native);
			});

	const validityForms = [
		{ name: "cjs-top-return", file: "subject.cjs", body: "return;" },
		{ name: "cjs-new-target", file: "subject.cjs", body: "void new.target;" },
		{ name: "ts-undeclared-export", file: "subject.ts", body: "export { ompMissing };" },
	] as const;
	for (const form of validityForms)
		for (const mode of ["E", "R", "entry"] as const)
			it(`RF-PARSER.${form.name}.${mode} keeps the native outcome of contextually valid source`, async () => {
				const id = `RF-PARSER.${form.name}.${mode}`;
				const kind: Kind = form.file.endsWith(".cjs") ? "cjs" : "es";
				const fixture = (name: string) =>
					writePackage({
						"package.json": pkg(name),
						[form.file]: `${event(name, "body", kind, "v1", "start")}\n${form.body}\n${event(name, "body", kind)}\n`,
						"wrap-e.ts": `import * as subject from "./${form.file}";\nexport { subject };\n`,
						"wrap-r.ts": `export const subject = require("./${form.file}");\n`,
					});
				const nativeRoot = await fixture(`${id}.native`);
				const root = await fixture(id);
				// Native: an isolated child imports the file the loader acquires. E imports wrap-e.ts,
				// R imports wrap-r.ts, whose own require reaches the subject, and entry imports the subject.
				const entry = mode === "E" ? "wrap-e.ts" : mode === "R" ? "wrap-r.ts" : form.file;
				const owned = await outcome(() => load(path.join(root, entry)));
				const native = await nativeChildImport(nativeRoot, entry, `${id}.native`);
				expect(
					{ outcome: failureCategory(owned), phases: bodyPhases(id) },
					`${id}: the outcome and completed phases`,
				).toEqual({ outcome: failureCategory(native), phases: bodyPhases(`${id}.native`) });
			});

	const admittedForms = [
		{ name: "ts-undeclared-export", file: "admitted.ts", body: "export { ompMissing };", reach: "import" },
		{
			name: "cjs-top-return",
			file: "admitted.cjs",
			body: 'module.exports = { version: "admitted" };\nreturn;',
			reach: "require",
		},
		{
			name: "cjs-new-target",
			file: "admitted.cjs",
			body: 'void new.target;\nmodule.exports = { version: "admitted" };',
			reach: "require",
		},
	] as const;
	for (const form of admittedForms)
		it(`RF-PARSER.admitted.${form.name} prepares a natively admitted lazy target and runs it as native does`, async () => {
			const id = `RF-PARSER.admitted.${form.name}`;
			const kind: Kind = form.file.endsWith(".cjs") ? "cjs" : "es";
			const reach = form.reach === "import" ? `import("./${form.file}")` : `require("./${form.file}")`;
			const fixture = (name: string) =>
				writePackage({
					"package.json": pkg(name),
					[form.file]: `${event(name, "ADMITTED", kind)}\n${form.body}${kind === "es" ? '\nexport const version = "admitted";' : ""}\n`,
					"e.ts": `export const lazy = () => ${reach};\nexport const key = import.meta.url;\n`,
				});
			const nativeRoot = await fixture(`${id}.native`);
			const root = await fixture(id);
			const native = await outcome(async () =>
				call(record(await nativeImport(path.join(nativeRoot, "e.ts"))), "lazy"),
			);
			const owned = await outcome(async () => call(await load(path.join(root, "e.ts")), "lazy"));
			expect(native.ok, `${id}: native admits the source`).toBe(true);
			expect(failureCategory(owned), `${id}: preparation admits it too`).toEqual(failureCategory(native));
			assert(native.ok && owned.ok);
			expect(record(owned.value).version).toBe(record(native.value).version);
			expect(events(id, "ADMITTED")).toHaveLength(events(`${id}.native`, "ADMITTED").length);
		});

	const invalidForms = [
		{ name: "duplicate-lexical", file: "bad.ts", body: "let ompDuplicate;\nlet ompDuplicate;" },
		{ name: "const-no-initializer", file: "bad.ts", body: "const ompMissing;" },
		{
			name: "duplicate-constructor",
			file: "bad.ts",
			body: "class OmpClass {\n\tconstructor() {}\n\tconstructor() {}\n}",
		},
		{ name: "new-target", file: "bad.ts", body: "void new.target;" },
		{ name: "super-outside", file: "bad.ts", body: "super.ompValue;" },
		{ name: "nested-import", file: "bad.ts", body: 'if (true) {\n\timport "node:fs";\n}' },
		{ name: "duplicate-default", file: "bad.ts", body: "export default 1;\nexport default 2;" },
		{ name: "top-return", file: "bad.ts", body: "return;" },
		{ name: "js-undeclared-export", file: "bad.js", body: "export { ompMissing };" },
	] as const;
	// A source that native also rejects: a mandatory preparation failure under R1's loader
	// policy. Both sides reject; the loader's error class is not compared with native's.
	for (const form of invalidForms)
		it(`RF-PARSER.${form.name} rejects invalid graph source during preparation with one joined error naming the file and its cause, a private graph, eviction and a new-rank retry`, async () => {
			const id = `RF-PARSER.${form.name}`;
			const invalid = (name: string) =>
				`${event(name, "BAD", "es", "invalid")}\n${form.body}\nexport const version = "invalid";\n`;
			const nativeRoot = await writePackage({
				"package.json": pkg(`${id}.native`),
				[form.file]: invalid(`${id}.native`),
			});
			expect(
				(await outcome(() => nativeImport(path.join(nativeRoot, form.file)))).ok,
				`${id}: native loading rejects this source`,
			).toBe(false);
			const root = await writePackage({
				"package.json": pkg(id),
				"c.ts": source(id, "C"),
				"e.ts": `${event(id, "E", "es")}export const lazy=()=>import("./${form.file}");export const c=()=>import("./c.ts");export const key=import.meta.url;`,
				[form.file]: invalid(id),
				"x.ts": "export const key=import.meta.url;",
			});
			const bad = path.join(root, form.file);
			const cPath = path.join(root, "c.ts");
			const reads = readCounter(root);
			const clock = spyOn(Date, "now").mockReturnValue(Date.now());
			const joined: Promise<{ ok: boolean; value?: unknown; error?: unknown }>[] = [];
			const g = preparationGate(bad);
			try {
				joined.push(outcome(() => load(path.join(root, "e.ts"), "memo")));
				await Promise.race([g.entered, joined[0]]);
				joined.push(outcome(() => load(path.join(root, "e.ts"), "memo")));
				// While the preparation is pending: a load that does not discover C, host code's
				// native reach of C, and one more call that joins the pending load.
				const x = await load(path.join(root, "x.ts"), "memo");
				const native = record(hostRequire(cPath));
				joined.push(outcome(() => load(path.join(root, "e.ts"), "memo")));
				g.release();
				const results = await Promise.all(joined);
				const error = results[0]?.error;
				expect(
					{
						rejected: results.map(result => result.ok),
						sameError: results.map(result => result.error === error),
						reads: g.reads(),
					},
					`${id}: every joined call gets the one preparation failure`,
				).toEqual({
					rejected: results.map(() => false),
					sameError: results.map(() => true),
					reads: 1,
				});
				// The error names the file and carries its parse cause, whose text it repeats.
				const failure = record(error);
				const message = String(failure.message);
				const cause = failure.cause;
				expect(
					{
						namesFile: message.includes(bad),
						namesCause: isRecord(cause) && message.includes(String(cause.message)),
					},
					`${id}: the error names the invalid file and its parse cause`,
				).toEqual({ namesFile: true, namesCause: true });
				expect(events(id, "E"), `${id}: the entry never evaluates`).toEqual([]);
				expect(
					events(id, "BAD").filter(e => e.version === "invalid"),
					`${id}: the invalid source never runs`,
				).toEqual([]);
				expect(codeKeys(path.join(root, "e.ts")), `${id}: the failed graph publishes no record`).toEqual([]);
				expect(
					events(id, "C").filter(e => rank(e.key) !== null),
					`${id}: the private failed graph never evaluates C`,
				).toEqual([]);
				const failedRank = Number(rank(String(x.key))) - 1;
				expect(
					Object.keys(hostRequire.cache).filter(key => key.startsWith(root) && rank(key) === failedRank),
					`${id}: no record keeps the failed rank`,
				).toEqual([]);
				g.restore();
				await editFile(bad, `${event(id, "BAD", "es", "fixed")}\nexport const version = "fixed";\n`);
				const fixed = await load(path.join(root, "e.ts"), "memo");
				expect(rank(String(fixed.key)), `${id}: the retry takes a new rank`).toBe(Number(rank(String(x.key))) + 1);
				expect(record(await call(fixed, "lazy")).version).toBe("fixed");
				const c = record(await call(fixed, "c"));
				expect(c.obj, `${id}: the retry owns its own C, not the host record`).not.toBe(native.obj);
				expect(events(id, "C").filter(e => rank(e.key) === rank(String(fixed.key)))).toHaveLength(1);
				const snapshot = reads.snapshot();
				expect(await load(path.join(root, "e.ts"), "memo")).toBe(fixed);
				expect(reads.snapshot()).toBe(snapshot);
				const after = record(hostRequire(cPath));
				expect(after.obj).not.toBeUndefined();
				expect(
					events(id, "C").filter(e => rank(e.key) === failedRank),
					`${id}: the failed rank never evaluates C`,
				).toEqual([]);
			} finally {
				g.release();
				await Promise.allSettled(joined);
				g.restore();
				reads.restore();
				clock.mockRestore();
			}
		});
});

// H2 CommonJS host failures. A retained load owns c.cjs, which only an uncalled lazy import of its
// entry reaches, so the load has not evaluated it. Host code then imports c.cjs by its plain path,
// which the load's record answers, and the body throws on its first evaluation only. Natively the
// failed import is kept: a second import and a require throw the same value, the body does not run
// again, and the file has no require-cache key. The native twin runs the same host reaches in an
// isolated child with no Bun plugin.
describe("H2 CommonJS host failures", () => {
	/** What the body throws on its first evaluation: the guard's own error, or another value. */
	const thrownValues = {
		error: "ompFirst",
		undefined: "undefined",
		null: "null",
		"frozen-object": "Object.freeze({ bad: 17 })",
		symbol: 'Symbol("bad")',
	};
	function hostFailureFiles(name: string, thrown: string): Record<string, string> {
		return {
			"package.json": pkg(name),
			"c.cjs": [
				event(name, "C", "cjs", "v1", "start"),
				"try {",
				PARSER_RETRY_GUARD,
				"} catch (ompFirst) {",
				`\tconst ompThrown = ${thrown};`,
				`\t${ref(name)}.observations.push(ompThrown);`,
				"\tthrow ompThrown;",
				"}",
				"module.exports = { obj: {} };",
				event(name, "C", "cjs"),
				"",
			].join("\n"),
			"e.ts": 'export const lazy = () => import("./c.cjs");\nexport const key = import.meta.url;\n',
			// Host code: no load holds it, so its import and its require of c.cjs are host reaches.
			"drive.mjs": [
				'import { createRequire } from "node:module";',
				`const log = ${ref(name)};`,
				'const subject = import.meta.dir + "/c.cjs";',
				"const hostRequire = createRequire(import.meta.url);",
				"let first = null;",
				'for (const [n, reach] of ["import", "import", "require"].entries()) {',
				"\tlet failure = null;",
				"\ttry {",
				'\t\tif (reach === "import") await import(subject);',
				"\t\telse hostRequire(subject);",
				"\t} catch (error) {",
				"\t\tfailure = { error };",
				"\t}",
				"\tif (n === 0) first = failure;",
				"\tlog.events.push({",
				'\t\tfile: "reach",',
				'\t\tphase: failure === null ? "complete" : "failed",',
				"\t\tfacts: {",
				"\t\t\treach,",
				"\t\t\tok: failure === null,",
				"\t\t\ttag: failure === null ? null : Object.prototype.toString.call(failure.error),",
				"\t\t\tthrown: failure !== null && Object.is(failure.error, log.observations[0]),",
				"\t\t\tfirst: failure !== null && first !== null && Object.is(failure.error, first.error),",
				'\t\t\tevaluations: log.events.filter(item => item.file === "C" && item.phase === "start").length,',
				"\t\t\tkeys: Object.keys(hostRequire.cache)",
				'\t\t\t\t.filter(key => key === subject || key.startsWith(subject + "?"))',
				'\t\t\t\t.map(key => key.slice(import.meta.dir.length + 1).split("?")[0]),',
				"\t\t},",
				"\t});",
				"}",
				"",
			].join("\n"),
		};
	}
	for (const [thrown, expression] of Object.entries(thrownValues))
		for (const family of ["mtime", "omp-context"] as const)
			it(`CJS-HOST-FAIL.${thrown}/${family} a host import of an owned CommonJS file's plain path whose body throws keeps that failure for a second import and a require, as native`, async () => {
				const id = `CJS-HOST-FAIL.${thrown}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(hostFailureFiles(nativeId, expression));
				const native = await nativeChildImport(nativeRoot, "drive.mjs", nativeId);
				expect(native.ok, `${id}: setup: the native child's host reaches complete`).toBe(true);
				const root = await writePackage(hostFailureFiles(id, expression));
				try {
					const mod = await load(path.join(root, "e.ts"), family === "mtime" ? "default" : "memo");
					const loadRank = rank(String(mod.key));
					expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
					expect(events(id, "C", "start"), `${id}: setup: the load has not evaluated c.cjs`).toEqual([]);
					await nativeImport(path.join(root, "drive.mjs"));
					expect(
						events(id, "C", "start").filter(entry => rank(entry.key) !== loadRank),
						`${id}: setup: every evaluation of c.cjs is the load's record`,
					).toEqual([]);
					expect(
						loggedFacts(id, "reach"),
						`${id}: each reach's outcome, thrown value, evaluations and keys, as native`,
					).toEqual(loggedFacts(nativeId, "reach"));
				} finally {
					// The guard's first-attempt flag is a process global keyed by the physical subject.
					Reflect.deleteProperty(
						globalThis,
						Symbol.for(`omp.test.parser-input.attempt:${path.join(root, "c.cjs")}`),
					);
				}
			});
});

// H2 CommonJS interop. An ES importer imports CommonJS files statically and by a dynamic import(),
// then requires them. Natively a truthy `__esModule` data property gives an ES module's namespace, whose
// names leave out the marker and whose default is an own `default`, unless the package.json nearest the
// CommonJS file has `"type": "module"`: Bun then ignores the marker. A false marker, or one that an
// accessor defines, gives the plain CommonJS namespace: every own name, with `module.exports` as the
// default. The shape-named cells keep the importer and its files in one `"type": "module"` package. The
// crossed cells put a .mjs, a .js and a .ts importer in one package and their files in a nested package,
// each package with `"type": "module"`, `"type": "commonjs"` or no type. Every expected value is the
// native twin's: the same files imported in an isolated child with no Bun plugin. Each value is read
// through its property descriptor: a direct read of a namespace's `__esModule` gave `undefined` in one
// of two identical native runs on this Bun.
describe("H2 CommonJS interop", () => {
	/** The `module.exports` of both files, by marker shape. */
	const markerShapes = {
		"true-default": '{ __esModule: true, v: 17, default: "chosen" }',
		"true-no-default": "{ __esModule: true, v: 17 }",
		"false-default": '{ __esModule: false, v: 17, default: "chosen" }',
		accessor: '{ v: 17, default: "chosen", get __esModule() { return true; } }',
	};
	function interopSubject(name: string, file: string, exportsExpression: string): string {
		return [
			event(name, file, "cjs"),
			`module.exports = ${exportsExpression};`,
			`${ref(name)}.observations.push({ file: ${JSON.stringify(file)}, exports: module.exports });`,
			"",
		].join("\n");
	}
	/** The importer's observation of one subject: its namespace's names and values, and its require value. */
	const observeSource = [
		"const observe = (reach, ns, required) => {",
		"\tconst exported = log.observations.find(item => item.file === reach).exports;",
		"\tconst value = key => Object.getOwnPropertyDescriptor(ns, key)?.value;",
		"\tconst names = Object.keys(ns);",
		'\tconst fallback = value("default");',
		"\treturn {",
		"\t\treach,",
		"\t\tnames,",
		'\t\tdefault: fallback === exported ? "module.exports" : String(fallback),',
		'\t\tnamed: Object.fromEntries(names.filter(key => key !== "default").map(key => [key, value(key)])),',
		"\t\trequired: required === exported,",
		"\t};",
		"};",
	];
	function interopFiles(name: string, exportsExpression: string): Record<string, string> {
		return {
			"package.json": pkg(name),
			"static.cjs": interopSubject(name, "static", exportsExpression),
			"dynamic.cjs": interopSubject(name, "dynamic", exportsExpression),
			"e.ts": [
				'import * as staticNs from "./static.cjs";',
				`const log = ${ref(name)};`,
				...observeSource,
				'const dynamicNs = await import("./dynamic.cjs");',
				'const staticFacts = observe("static", staticNs, require("./static.cjs"));',
				'const dynamicFacts = observe("dynamic", dynamicNs, require("./dynamic.cjs"));',
				"for (const facts of [staticFacts, dynamicFacts])",
				'\tlog.events.push({ file: "namespace", phase: "complete", facts });',
				"export const key = import.meta.url;",
				"",
			].join("\n"),
		};
	}
	function observed(id: string, subjects: readonly string[]) {
		return {
			namespaces: loggedFacts(id, "namespace"),
			evaluations: subjects.map(file => events(id, file).length),
		};
	}
	for (const [shape, expression] of Object.entries(markerShapes))
		for (const family of ["mtime", "omp-context"] as const)
			it(`CJS-ESMODULE.${shape}/${family} a CommonJS file's __esModule marker gives a static and a dynamic import native's namespace, and require native's exports`, async () => {
				const id = `CJS-ESMODULE.${shape}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(interopFiles(nativeId, expression));
				const native = await nativeChildImport(nativeRoot, "e.ts", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const root = await writePackage(interopFiles(id, expression));
				const mod = await load(path.join(root, "e.ts"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				expect(
					observed(id, ["static", "dynamic"]),
					`${id}: each namespace's names and values, what require returns and the evaluations, as native`,
				).toEqual(observed(nativeId, ["static", "dynamic"]));
			});

	// The crossed cells. One cell for each importer package type, file package type and key family holds
	// the three importer extensions, the four shapes and both reaches, so that each cell needs one native
	// child: 18 children rather than 54.
	const packageTypes = ["module", "commonjs", "none"] as const;
	type PackageType = (typeof packageTypes)[number];
	const importerExtensions = ["mjs", "js", "ts"] as const;
	/** Each subject of the crossed cells, `lib/<extension>-<shape>-<reach>.cjs`, in log order. */
	const crossedSubjects = importerExtensions.flatMap(extension =>
		Object.keys(markerShapes).flatMap(shape => [`${extension}-${shape}-static`, `${extension}-${shape}-dynamic`]),
	);
	function crossedFiles(name: string, importerType: PackageType, fileType: PackageType): Record<string, string> {
		const files: Record<string, string> = {
			"package.json": pkg(name, { type: importerType === "none" ? undefined : importerType }),
			"lib/package.json": pkg(`${name}.lib`, { type: fileType === "none" ? undefined : fileType }),
			"entry.mjs": [
				...importerExtensions.map(extension => `await import("./e.${extension}");`),
				"export const key = import.meta.url;",
				"",
			].join("\n"),
		};
		for (const extension of importerExtensions) {
			const imports: string[] = [];
			const dynamicImports: string[] = [];
			const reports: string[] = [];
			for (const [n, [shape, expression]] of Object.entries(markerShapes).entries()) {
				const subject = (reach: string) => `${extension}-${shape}-${reach}`;
				imports.push(`import * as static${n} from "./lib/${subject("static")}.cjs";`);
				dynamicImports.push(`const dynamic${n} = await import("./lib/${subject("dynamic")}.cjs");`);
				for (const reach of ["static", "dynamic"]) {
					files[`lib/${subject(reach)}.cjs`] = interopSubject(name, subject(reach), expression);
					reports.push(`report("${subject(reach)}", ${reach}${n}, require("./lib/${subject(reach)}.cjs"));`);
				}
			}
			files[`e.${extension}`] = [
				...imports,
				`const log = ${ref(name)};`,
				...observeSource,
				"const report = (subject, ns, required) =>",
				'\tlog.events.push({ file: "namespace", phase: "complete", facts: observe(subject, ns, required) });',
				...dynamicImports,
				...reports,
				"",
			].join("\n");
		}
		return files;
	}
	for (const importerType of packageTypes)
		for (const fileType of packageTypes)
			for (const family of ["mtime", "omp-context"] as const)
				it(`CJS-ESMODULE.${importerType}-importer.${fileType}-file/${family} a CommonJS file's __esModule marker gives a .mjs, a .js and a .ts importer's static and dynamic imports native's namespace across two packages, and require native's exports`, async () => {
					const id = `CJS-ESMODULE.${importerType}-importer.${fileType}-file.${family}`;
					const nativeId = `${id}.native`;
					const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
					const nativeRoot = await writePackage(crossedFiles(nativeId, importerType, fileType));
					const native = await nativeChildImport(nativeRoot, "entry.mjs", nativeId);
					expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
					const root = await writePackage(crossedFiles(id, importerType, fileType));
					const mod = await load(path.join(root, "entry.mjs"), family === "mtime" ? "default" : "memo");
					expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
					expect(
						observed(id, crossedSubjects),
						`${id}: each namespace's names and values, what require returns and the evaluations, as native`,
					).toEqual(observed(nativeId, crossedSubjects));
				});
});

// H2 CommonJS namespaces. An ES entry imports CommonJS files that have no `__esModule` marker by a dynamic
// import(), and statically through a module that it imports, so that it sees whether each import throws; then
// it requires them. Natively Bun lists the exports of a walkable object, one with data properties only, from
// its structure: each own name, `constructor` and a non-enumerable one included. It lists any other exports,
// an object with an accessor or a function, by their own names: it leaves out `constructor` and each
// non-enumerable accessor, keeps each non-enumerable data property, reads each enumerable getter and gives
// `undefined` for a getter that throws, so that the import does not throw. A require gives `module.exports`
// itself. Every expected value is the native twin's: the same files, in a package with no type, imported in
// an isolated child with no Bun plugin.
describe("H2 CommonJS namespaces", () => {
	/** The properties that the object and the function shapes get once `module.exports` is set. */
	const accessorProperties = [
		"module.exports.a = 1;",
		'Object.defineProperty(module.exports, "shown", { enumerable: true, get: () => 2 });',
		'Object.defineProperty(module.exports, "boom", { enumerable: true, get: () => { throw new Error("boom"); } });',
		'Object.defineProperty(module.exports, "hidden", { get: () => 4 });',
		'Object.defineProperty(module.exports, "plainHidden", { value: 3 });',
		'module.exports.constructor = "c";',
	];
	/** The body of both subjects, by the shape of `module.exports`: only `walkable` has no accessor. */
	const unmarkedShapes = {
		object: ["module.exports = {};", ...accessorProperties],
		function: ["module.exports = function exported() {};", ...accessorProperties],
		walkable: [
			'module.exports = { a: 1, constructor: "c" };',
			'Object.defineProperty(module.exports, "plainHidden", { value: 3 });',
		],
	};
	/** The names that the entry reads from what require returns, for every shape. */
	const readNames = ["a", "shown", "boom", "hidden", "plainHidden", "constructor"];
	function unmarkedSubject(name: string, file: string, body: readonly string[]): string {
		return [
			...body,
			`${ref(name)}.observations.push({ file: ${JSON.stringify(file)}, exports: module.exports });`,
			"",
		].join("\n");
	}
	/**
	 * The subjects, the static importer and the entry. The entry labels each value: `module.exports` by
	 * identity, any other object by its type, a primitive by its type and text. An import that throws
	 * leaves the namespace `null`; a read that throws gives its message.
	 */
	function unmarkedFiles(name: string, body: readonly string[]): Record<string, string> {
		return {
			"package.json": pkg(name, { type: undefined }),
			"static.cjs": unmarkedSubject(name, "static", body),
			"dynamic.cjs": unmarkedSubject(name, "dynamic", body),
			"importer.mjs": 'import * as namespace from "./static.cjs";\nexport { namespace };\n',
			"e.mjs": [
				`const log = ${ref(name)};`,
				`const readNames = ${JSON.stringify(readNames)};`,
				"const label = (value, exported) =>",
				'\tvalue === exported ? "module.exports" : Object(value) === value ? typeof value : typeof value + ":" + String(value);',
				"const observe = async (reach, importNamespace, requireExports) => {",
				"\tlet namespace = null;",
				"\ttry {",
				"\t\tnamespace = await importNamespace();",
				"\t} catch {}",
				"\tconst required = requireExports();",
				"\tconst exported = log.observations.find(item => item.file === reach).exports;",
				"\tconst value = key => label(Object.getOwnPropertyDescriptor(namespace, key)?.value, exported);",
				"\tconst read = key => {",
				"\t\ttry {",
				"\t\t\treturn label(required[key], exported);",
				"\t\t} catch (error) {",
				'\t\t\treturn "throws " + error.message;',
				"\t\t}",
				"\t};",
				"\tconst names = namespace === null ? null : Object.keys(namespace).sort();",
				'\tlog.events.push({ file: "namespace", phase: "complete", facts: {',
				"\t\treach,",
				"\t\tthrew: namespace === null,",
				"\t\tnames,",
				'\t\tnamed: names && Object.fromEntries(names.filter(key => key !== "default").map(key => [key, value(key)])),',
				'\t\tdefault: names && value("default"),',
				"\t\trequired: required === exported,",
				"\t\treads: Object.fromEntries(readNames.map(key => [key, read(key)])),",
				"\t} });",
				"};",
				'await observe("static", async () => (await import("./importer.mjs")).namespace, () => require("./static.cjs"));',
				'await observe("dynamic", () => import("./dynamic.cjs"), () => require("./dynamic.cjs"));',
				"export const key = import.meta.url;",
				"",
			].join("\n"),
		};
	}
	/** The values that the loader's namespace lists for retained non-enumerable getters. */
	const keptGetterValues = { hidden: "number:4", hiddenBoom: "undefined:undefined" };
	/**
	 * One namespace fact with the loader's retained non-enumerable getter names, which native leaves out,
	 * set aside from its `names` and `named`. Every other fact stays as logged.
	 */
	function setAside(facts: unknown, kept: readonly string[]): unknown {
		assert(isRecord(facts), "setup: a namespace fact is a record");
		const { names, named } = facts;
		return {
			...facts,
			names: Array.isArray(names) ? names.filter(name => !kept.includes(name)) : names,
			named: isRecord(named)
				? Object.fromEntries(Object.entries(named).filter(([key]) => !kept.includes(key)))
				: named,
		};
	}
	/** The value that one namespace fact lists for each kept name, or `null` where the import threw. */
	function keptValues(facts: unknown, kept: readonly string[]): unknown {
		assert(isRecord(facts), "setup: a namespace fact is a record");
		const { named } = facts;
		return isRecord(named) ? Object.fromEntries(kept.map(key => [key, named[key]])) : null;
	}
	for (const [shape, body] of Object.entries(unmarkedShapes))
		for (const family of ["mtime", "omp-context"] as const)
			it(`CJS-NOMARKER.${shape}/${family} a CommonJS file with no __esModule marker gives a static and a dynamic import native's outcome, names and values, and require native's exports`, async () => {
				const id = `CJS-NOMARKER.${shape}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(unmarkedFiles(nativeId, body));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const root = await writePackage(unmarkedFiles(id, body));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				// The loader keeps `hidden`, a non-enumerable getter that native leaves out: the comparison sets
				// it aside, and the loader lists it in each namespace with its getter's value.
				const keepsHidden = shape !== "walkable";
				const loaderFacts = loggedFacts(id, "namespace");
				expect(
					keepsHidden ? loaderFacts.map(facts => setAside(facts, ["hidden"])) : loaderFacts,
					`${id}: each import's outcome, names and values, and what require returns, as native`,
				).toEqual(loggedFacts(nativeId, "namespace"));
				if (keepsHidden)
					expect(
						loaderFacts.map(facts => keptValues(facts, ["hidden"])),
						`${id}: each namespace lists hidden with its getter's value`,
					).toEqual([{ hidden: keptGetterValues.hidden }, { hidden: keptGetterValues.hidden }]);
			});

	// CJS-PROXY. The same files with a Proxy as `module.exports`, over a plain object with no marker. Natively
	// Bun never walks a Proxy from its structure. It takes the target's own names, non-enumerable ones
	// included, leaves out `constructor` and reads each value through the `get` trap: a non-enumerable
	// accessor of the target stays, and each value is the trap's, not the target's data value. A `get` trap
	// that throws fails the import, static and dynamic, where a getter that throws gives `undefined`; so one
	// cell shows where each value comes from and the other adds an own key whose trap throws.
	/** For each own key the trap gives a value other than the target's; for `boom` it throws. */
	const proxyHandler = [
		"module.exports = new Proxy(target, {",
		"\tget(object, key, receiver) {",
		'\t\tif (key === "boom") throw new Error("boom");',
		"\t\tconst value = Reflect.get(object, key, receiver);",
		'\t\treturn Object.hasOwn(object, key) ? "get " + String(value) : value;',
		"\t},",
		"});",
	];
	/** The target. `plainHidden` is writable and configurable, so that the trap may give another value. */
	const proxyTarget = [
		'const target = { a: 1, constructor: "c" };',
		'Object.defineProperty(target, "plainHidden", { value: 3, writable: true, configurable: true });',
		'Object.defineProperty(target, "hidden", { get: () => 4, configurable: true });',
	];
	/** The body of both subjects, by cell: `throwing` adds an own `boom`. */
	const proxyShapes = {
		values: [...proxyTarget, ...proxyHandler],
		throwing: [...proxyTarget, "target.boom = 0;", ...proxyHandler],
	};
	for (const [shape, body] of Object.entries(proxyShapes))
		for (const family of ["mtime", "omp-context"] as const)
			it(`CJS-PROXY.${shape}/${family} a CommonJS file whose module.exports is a Proxy with no __esModule marker gives a static and a dynamic import native's outcome, names and values, and require native's exports`, async () => {
				const id = `CJS-PROXY.${shape}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(unmarkedFiles(nativeId, body));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const root = await writePackage(unmarkedFiles(id, body));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				expect(
					loggedFacts(id, "namespace"),
					`${id}: each import's outcome, names and values, and what require returns, as native`,
				).toEqual(loggedFacts(nativeId, "namespace"));
			});

	// CJS-GETTER. A CommonJS file whose `module.exports` has an own getter that is not enumerable, `hidden`,
	// beside the CJS-NOMARKER neighbours and `hiddenBoom`, a getter that is not enumerable and throws. Natively,
	// with no marker, a static named import of `hidden` fails with a SyntaxError that names it, and each
	// namespace leaves out both getters. The loader keeps both as named exports: `hidden` with the
	// value it returns and `hiddenBoom` with `undefined`, with no import throwing; every other name and value
	// follows native. With an `__esModule` marker added, both getters follow native in both copies. Three files
	// with one body, one for each way in: a static named import, a static namespace import and a dynamic import().
	const hiddenBoom =
		'Object.defineProperty(module.exports, "hiddenBoom", { get: () => { throw new Error("hiddenBoom"); } });';
	/** The body of all three subjects, by the shape of `module.exports`. */
	const getterShapes = {
		object: [...unmarkedShapes.object, hiddenBoom],
		function: [...unmarkedShapes.function, hiddenBoom],
	};
	/**
	 * The three subjects, their two static importers and the entry. The entry labels each value as the
	 * CJS-NOMARKER entry does, and records an import's error by its class and message, with each quoted
	 * module specifier reduced to its file name: each copy has its own directory and key.
	 */
	function getterFiles(name: string, body: readonly string[]): Record<string, string> {
		return {
			"package.json": pkg(name, { type: undefined }),
			"named.cjs": unmarkedSubject(name, "named", body),
			"static.cjs": unmarkedSubject(name, "static", body),
			"dynamic.cjs": unmarkedSubject(name, "dynamic", body),
			"named.mjs": 'import { hidden } from "./named.cjs";\nexport { hidden };\n',
			"importer.mjs": 'import * as namespace from "./static.cjs";\nexport { namespace };\n',
			"e.mjs": [
				`const log = ${ref(name)};`,
				"const label = (value, exported) =>",
				'\tvalue === exported ? "module.exports" : Object(value) === value ? typeof value : typeof value + ":" + String(value);',
				"const failure = error => ({",
				"\tclass: error?.constructor?.name ?? typeof error,",
				"\tmessage: String(error?.message).replace(/'(?:[^']*\\/)?([^'/?]+)(?:\\?[^']*)?'/g, \"'$1'\"),",
				"});",
				"const ways = [",
				'\t["named", "named", async () => (await import("./named.mjs")).hidden],',
				'\t["namespace", "static", async () => (await import("./importer.mjs")).namespace],',
				'\t["dynamic", "dynamic", () => import("./dynamic.cjs")],',
				"];",
				"for (const [way, file, reach] of ways) {",
				"\tlet result = null;",
				"\tlet error = null;",
				"\ttry {",
				"\t\tresult = await reach();",
				"\t} catch (caught) {",
				"\t\terror = failure(caught);",
				"\t}",
				"\tconst exported = error === null ? log.observations.find(item => item.file === file).exports : null;",
				"\tconst value = key => label(Object.getOwnPropertyDescriptor(result, key)?.value, exported);",
				'\tconst names = error === null && way !== "named" ? Object.keys(result).sort() : null;',
				'\tconst named = names && Object.fromEntries(names.filter(key => key !== "default").map(key => [key, value(key)]));',
				"\tconst outcome = { way, threw: error !== null, error };",
				"\tconst facts =",
				'\t\tway === "named"',
				"\t\t\t? { ...outcome, value: error === null ? label(result, exported) : null }",
				'\t\t\t: { ...outcome, names, named, default: names && value("default") };',
				'\tlog.events.push({ file: "way", phase: "complete", facts });',
				"}",
				"export const key = import.meta.url;",
				"",
			].join("\n"),
		};
	}
	for (const [shape, body] of Object.entries(getterShapes))
		for (const marked of [false, true])
			for (const family of ["mtime", "omp-context"] as const) {
				const variant = marked ? "marked" : "unmarked";
				const title = marked
					? "with an __esModule marker, an own getter that is not enumerable follows native for a static named import, a namespace import and a dynamic import"
					: "a CommonJS file with no __esModule marker keeps an own getter that is not enumerable as a named export for a static named import, a namespace import and a dynamic import, where native refuses it, and every other name and value as native";
				it(`CJS-GETTER.${shape}.${variant}/${family} ${title}`, async () => {
					const id = `CJS-GETTER.${shape}.${variant}.${family}`;
					const nativeId = `${id}.native`;
					const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
					const subjectBody = marked ? [...body, "module.exports.__esModule = true;"] : body;
					const nativeRoot = await writePackage(getterFiles(nativeId, subjectBody));
					const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
					expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
					const nativeFacts = loggedFacts(nativeId, "way");
					const [nativeNamed, ...nativeNamespaces] = nativeFacts;
					const nativeError = isRecord(nativeNamed) && isRecord(nativeNamed.error) ? nativeNamed.error : null;
					expect(
						nativeError?.class === "SyntaxError" && String(nativeError.message).includes("'hidden'"),
						`${id}: setup: native's static named import fails with a SyntaxError that names hidden`,
					).toBe(true);
					const root = await writePackage(getterFiles(id, subjectBody));
					const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
					expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
					const loaderFacts = loggedFacts(id, "way");
					console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
					if (marked) {
						expect(
							loaderFacts,
							`${id}: with the marker, each way in follows native, the named import's SyntaxError included`,
						).toEqual(nativeFacts);
					} else {
						const kept = Object.keys(keptGetterValues);
						const [loaderNamed, ...loaderNamespaces] = loaderFacts;
						expect(loaderNamed, `${id}: the static named import loads and gives the getter's value`).toEqual({
							way: "named",
							threw: false,
							error: null,
							value: keptGetterValues.hidden,
						});
						expect(
							loaderNamespaces.map(facts => setAside(facts, kept)),
							`${id}: no import throws, and every other name and value of each namespace, default included, is native's`,
						).toEqual(nativeNamespaces);
						expect(
							loaderNamespaces.map(facts => keptValues(facts, kept)),
							`${id}: each namespace lists hidden with its getter's value and hiddenBoom with undefined`,
						).toEqual([keptGetterValues, keptGetterValues]);
					}
				});
			}
});

// C-MODULE-FIELD. An extension package with `"type": "module"` reaches a dependency under node_modules from
// an ES file and from a CommonJS file. At run time Bun 1.4.5 does not prefer the `module` field of a package
// root with no exports map: where `module` resolves, it takes `main` if that resolves, else `index` when the
// manifest names no `main`, else `module`; where `module` does not resolve, it takes `main`, then `index`.
// In the loader, where such a package has both `module` and `main`, a static import or a literal
// import() of its root in a graph file loads `module`, or `main` where the
// `module` file does not exist. Every other reach follows native: a computed import(), require,
// require.resolve, createRequire and import.meta.resolve, a subpath import, and a package with an exports map.
// Each file of a package exports a marker that names it; a reach records the marker it loads, or the path it
// resolves relative to the fixture root. Every expected value is the native twin's: the same files imported
// in an isolated child with no Bun plugin.
describe("H2 package module field", () => {
	interface ModuleFieldCell {
		readonly title: string;
		/** What every reach names: a package root, or a file below it. */
		readonly specifier: string;
		/** The package's manifest beside its name and version. */
		readonly manifest: Readonly<Record<string, unknown>>;
		/** The package's files; each exports a marker that names it. */
		readonly files: readonly string[];
	}
	const moduleFieldCells: Readonly<Record<string, ModuleFieldCell>> = {
		base: {
			title: "a static import and each literal import() of a package root with no exports map, a module and a main field load module, where native loads main, and every other reach is native's",
			specifier: "base",
			manifest: { main: "main.cjs", module: "module.mjs" },
			files: ["main.cjs", "module.mjs"],
		},
		"exports-map": {
			title: "a package with module, main and an exports map resolves every reach as native, by its import and require conditions",
			specifier: "mapped",
			manifest: {
				main: "main.cjs",
				module: "module.mjs",
				exports: { ".": { import: "./import.mjs", require: "./require.cjs" } },
			},
			files: ["main.cjs", "module.mjs", "import.mjs", "require.cjs"],
		},
		"main-only": {
			title: "a package with main and no module resolves every reach as native",
			specifier: "mainonly",
			manifest: { main: "main.cjs" },
			files: ["main.cjs"],
		},
		"missing-module": {
			title: "a package whose module file does not exist resolves every reach to main, as native",
			specifier: "missing",
			manifest: { main: "main.cjs", module: "absent.mjs" },
			files: ["main.cjs"],
		},
		subpath: {
			title: "a subpath import below a package with module and main resolves every reach as native",
			specifier: "base/sub.cjs",
			manifest: { main: "main.cjs", module: "module.mjs" },
			files: ["main.cjs", "module.mjs", "sub.cjs"],
		},
	};
	/** The base package's static and literal import reaches that load its `module` target. */
	const moduleReaches: readonly string[] = ["static", "esLiteral", "cjsLiteral"];
	/** One copy's reaches with the static and literal imports of the `module` target set aside. */
	function withoutModuleReaches(facts: Mod): Mod {
		return Object.fromEntries(Object.entries(facts).filter(([reach]) => !moduleReaches.includes(reach)));
	}
	/**
	 * The extension, its CommonJS file and the dependency. The ES entry's reaches and the CommonJS file's
	 * reaches each give a marker or a resolved path; a reach that throws gives its error's class.
	 */
	function moduleFieldFiles(name: string, cell: ModuleFieldCell): Record<string, string> {
		const packageName = cell.specifier.split("/")[0];
		const specifier = JSON.stringify(cell.specifier);
		// The same specifier, built when the import runs.
		const computed = `${JSON.stringify(cell.specifier.split("/"))}.join("/")`;
		const files: Record<string, string> = {
			"package.json": pkg(name),
			[`node_modules/${packageName}/package.json`]: JSON.stringify({
				name: packageName,
				version: "1.0.0",
				...cell.manifest,
			}),
			"e.mjs": [
				`import { marker } from ${specifier};`,
				'import cjsReaches from "./c.cjs";',
				"const root = import.meta.dir;",
				"const relative = value => {",
				'\tconst file = String(value).startsWith("file:") ? decodeURIComponent(new URL(value).pathname) : String(value).split("?")[0];',
				'\treturn file.startsWith(root + "/") ? file.slice(root.length + 1) : file;',
				"};",
				"const settle = async reach => {",
				"\ttry {",
				"\t\treturn await reach();",
				"\t} catch (error) {",
				'\t\treturn "throws " + (error?.constructor?.name ?? typeof error);',
				"\t}",
				"};",
				"const facts = {",
				"\tstatic: marker,",
				`\tesLiteral: await settle(async () => (await import(${specifier})).marker),`,
				`\tesComputed: await settle(async () => (await import(${computed})).marker),`,
				`\tmetaResolve: await settle(() => relative(import.meta.resolve(${specifier}))),`,
				"\t...(await cjsReaches(relative, settle)),",
				"};",
				`${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			"c.cjs": [
				'const { createRequire } = require("node:module");',
				"module.exports = async (relative, settle) => ({",
				`\tcjsLiteral: await settle(async () => (await import(${specifier})).marker),`,
				`\trequire: await settle(() => require(${specifier}).marker),`,
				`\trequireResolve: await settle(() => relative(require.resolve(${specifier}))),`,
				`\tcreateRequire: await settle(() => createRequire(__filename)(${specifier}).marker),`,
				"});",
				"",
			].join("\n"),
		};
		for (const file of cell.files) {
			files[`node_modules/${packageName}/${file}`] = file.endsWith(".cjs")
				? `module.exports = { marker: ${JSON.stringify(file)} };\n`
				: `export const marker = ${JSON.stringify(file)};\n`;
		}
		return files;
	}
	for (const [cellName, cell] of Object.entries(moduleFieldCells))
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-MODULE-FIELD.${cellName}/${family} ${cell.title}`, async () => {
				const id = `C-MODULE-FIELD.${cellName}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(moduleFieldFiles(nativeId, cell));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const [nativeFacts] = loggedFacts(nativeId, "reaches");
				assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
				if (cellName === "base") {
					const imports = ["static", "esLiteral", "esComputed", "cjsLiteral"];
					expect(
						Object.fromEntries(imports.map(reach => [reach, nativeFacts[reach]])),
						`${id}: setup: each native import of the base package loads its main target`,
					).toEqual(Object.fromEntries(imports.map(reach => [reach, "main.cjs"])));
				}
				const root = await writePackage(moduleFieldFiles(id, cell));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				const [loaderFacts] = loggedFacts(id, "reaches");
				assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
				console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
				if (cellName !== "base") {
					expect(loaderFacts, `${id}: each reach gives native's marker or path`).toEqual(nativeFacts);
					return;
				}
				expect(
					withoutModuleReaches(loaderFacts),
					`${id}: the computed import(), require, require.resolve, createRequire and import.meta.resolve give native's marker or path`,
				).toEqual(withoutModuleReaches(nativeFacts));
				expect(
					Object.fromEntries(moduleReaches.map(reach => [reach, loaderFacts[reach]])),
					`${id}: the static import and each literal import() load the module target`,
				).toEqual(Object.fromEntries(moduleReaches.map(reach => [reach, "module.mjs"])));
			});

	// The computed import() alone. These packages have no static or literal reach, and none has both a `module`
	// and a `main` that resolve: each computed import loads the target Bun gives at run time. Where `module`
	// resolves, Bun takes `main` if it resolves, else `index` when the manifest names no `main`, else `module`.
	// The CommonJS file sits in `sub/` beside its own copy of the package, whose markers name that copy,
	// so its computed import() shows which directory it resolves from.
	interface ComputedFieldCell extends ModuleFieldCell {
		/** The file that native's computed import() loads, which the setup guard requires. */
		readonly target: string;
	}
	const computedFieldCells: Readonly<Record<string, ComputedFieldCell>> = {
		"module-only": {
			title: "a computed import() from an ES and a CommonJS file of a package root with module and no main or index loads module, as native",
			specifier: "onlymod",
			manifest: { module: "module.mjs" },
			files: ["module.mjs"],
			target: "module.mjs",
		},
		"module-index": {
			title: "a computed import() from an ES and a CommonJS file of a package root with module, an index file and no main loads index, as native",
			specifier: "modindex",
			manifest: { module: "module.mjs" },
			files: ["module.mjs", "index.js"],
			target: "index.js",
		},
		"missing-main": {
			title: "a computed import() from an ES and a CommonJS file of a package root with module, an index file and a main that does not exist loads module, as native",
			specifier: "badmain",
			manifest: { main: "absent.cjs", module: "module.mjs" },
			files: ["module.mjs", "index.js"],
			target: "module.mjs",
		},
	};
	/**
	 * The extension, its CommonJS file and the dependency, which each file reaches by a computed import(). With
	 * `staticReach`, the ES file also imports the package statically, and each computed import() records whether
	 * it gives that import's namespace; the CommonJS file sits beside the ES file. Without it, the CommonJS file
	 * is `sub/c.cjs`, with its own copy of the package in `sub/node_modules`, whose markers start with `sub/`.
	 */
	function computedFieldFiles(name: string, cell: ComputedFieldCell, staticReach = false): Record<string, string> {
		const packageName = cell.specifier.split("/")[0];
		const specifier = JSON.stringify(cell.specifier);
		// The specifier, built when the import runs.
		const computed = `${JSON.stringify(cell.specifier.split("/"))}.join("/")`;
		const cjsFile = staticReach ? "c.cjs" : "sub/c.cjs";
		const files: Record<string, string> = {
			"package.json": pkg(name),
			"e.mjs": [
				...(staticReach ? [`import { marker } from ${specifier};`, `import * as staticNs from ${specifier};`] : []),
				`import cjsReaches from "./${cjsFile}";`,
				"const settle = async reach => {",
				"\ttry {",
				"\t\treturn await reach();",
				"\t} catch (error) {",
				'\t\treturn "throws " + (error?.constructor?.name ?? typeof error);',
				"\t}",
				"};",
				"const facts = {",
				...(staticReach ? ["\tstatic: marker,"] : []),
				`\tesComputed: await settle(async () => (await import(${computed})).marker),`,
				...(staticReach ? [`\tesSame: await settle(async () => (await import(${computed})) === staticNs),`] : []),
				`\t...(await cjsReaches(${staticReach ? "settle, staticNs" : "settle"})),`,
				"};",
				`${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			[cjsFile]: [
				`module.exports = async ${staticReach ? "(settle, staticNs)" : "settle"} => ({`,
				`\tcjsComputed: await settle(async () => (await import(${computed})).marker),`,
				...(staticReach ? [`\tcjsSame: await settle(async () => (await import(${computed})) === staticNs),`] : []),
				"});",
				"",
			].join("\n"),
		};
		for (const copy of staticReach ? [""] : ["", "sub/"]) {
			files[`${copy}node_modules/${packageName}/package.json`] = JSON.stringify({
				name: packageName,
				version: "1.0.0",
				...cell.manifest,
			});
			for (const file of cell.files) {
				const marker = JSON.stringify(`${copy}${file}`);
				files[`${copy}node_modules/${packageName}/${file}`] = file.endsWith(".cjs")
					? `module.exports = { marker: ${marker} };\n`
					: `export const marker = ${marker};\n`;
			}
		}
		return files;
	}
	for (const [cellName, cell] of Object.entries(computedFieldCells))
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-MODULE-FIELD.${cellName}/${family} ${cell.title}`, async () => {
				const id = `C-MODULE-FIELD.${cellName}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(computedFieldFiles(nativeId, cell));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const [nativeFacts] = loggedFacts(nativeId, "reaches");
				assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
				expect(
					nativeFacts,
					`${id}: setup: native's computed import loads ${cell.target} from e.mjs and sub/${cell.target} from sub/c.cjs`,
				).toEqual({ esComputed: cell.target, cjsComputed: `sub/${cell.target}` });
				const root = await writePackage(computedFieldFiles(id, cell));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				const [loaderFacts] = loggedFacts(id, "reaches");
				assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
				console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
				expect(loaderFacts, `${id}: each computed import loads native's target`).toEqual(nativeFacts);
			});

	// The same shapes with a static import of the package beside the computed ones. A target of the package is
	// then in the graph, and each computed import() must still take native's order, `index.js` for `modindex`,
	// and give the static import's own namespace, so a resolver that names a file beside the graph's record fails.
	for (const [cellName, cell] of Object.entries(computedFieldCells))
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-MODULE-FIELD.${cellName}.static/${family} with a static import of the package beside it, ${cell.title}`, async () => {
				const id = `C-MODULE-FIELD.${cellName}.static.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(computedFieldFiles(nativeId, cell, true));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const [nativeFacts] = loggedFacts(nativeId, "reaches");
				assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
				expect(
					nativeFacts,
					`${id}: setup: native's static import and each computed import load ${cell.target}, one namespace`,
				).toEqual({
					static: cell.target,
					esComputed: cell.target,
					esSame: true,
					cjsComputed: cell.target,
					cjsSame: true,
				});
				const root = await writePackage(computedFieldFiles(id, cell, true));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				const [loaderFacts] = loggedFacts(id, "reaches");
				assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
				console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
				expect(loaderFacts, `${id}: the static import and each computed import load native's target`).toEqual(
					nativeFacts,
				);
			});

	// A nested CommonJS file's computed import() of targets that are not package roots: a relative file and a
	// `#imports` name of its own package, neither in the graph, and a bare package that the fixture lacks but
	// that the loader's own module could find. Bun resolves each from `sub/c.cjs`'s own location, so it loads
	// `sub/rel.mjs` and `sub/dep.mjs` and refuses the package; a resolution from any other place differs.
	interface CjsComputedCell {
		readonly title: string;
		/** What `sub/c.cjs` imports, built when the import runs. */
		readonly specifier: string;
		/** The fixture's files beside `sub/c.cjs`; each loadable file exports a marker naming its path. */
		readonly files: Readonly<Record<string, string>>;
		/** What native's computed import() gives, which the setup guard requires. */
		readonly target: string;
		/** Whether the specifier must resolve from the loader module's own directory, which the setup guard checks. */
		readonly fromLoader?: boolean;
	}
	const cjsComputedCells: Readonly<Record<string, CjsComputedCell>> = {
		"cjs-relative": {
			title: "a computed import() of a relative file outside the graph from a nested CommonJS file loads the file beside it, as native",
			specifier: "./rel.mjs",
			files: { "sub/rel.mjs": 'export const marker = "sub/rel.mjs";\n' },
			target: "sub/rel.mjs",
		},
		"cjs-imports": {
			title: "a computed import() of a #imports name from a nested CommonJS file loads the target of its own package's imports map, as native",
			specifier: "#dep",
			files: {
				"sub/package.json": JSON.stringify({ imports: { "#dep": "./dep.mjs" } }),
				"sub/dep.mjs": 'export const marker = "sub/dep.mjs";\n',
			},
			target: "sub/dep.mjs",
		},
		"cjs-loader-only": {
			title: "a computed import() from a nested CommonJS file of a package that only the loader's own directory holds fails, as native",
			// The loader requires this dependency itself, so it resolves from the loader module's directory.
			specifier: "@babel/parser",
			files: {},
			target: "throws ResolveMessage",
			fromLoader: true,
		},
	};
	/** The extension, its nested CommonJS file and the cell's files; the ES entry only imports `sub/c.cjs`. */
	function cjsComputedFiles(name: string, cell: CjsComputedCell): Record<string, string> {
		// The specifier, built when the import runs.
		const computed = `${JSON.stringify(cell.specifier.split("/"))}.join("/")`;
		return {
			"package.json": pkg(name),
			"e.mjs": [
				'import cjsReach from "./sub/c.cjs";',
				"const settle = async reach => {",
				"\ttry {",
				"\t\treturn await reach();",
				"\t} catch (error) {",
				'\t\treturn "throws " + (error?.constructor?.name ?? typeof error);',
				"\t}",
				"};",
				"const facts = { cjsComputed: await cjsReach(settle) };",
				`${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			"sub/c.cjs": [
				"module.exports = settle =>",
				"\tsettle(async () => {",
				`\t\tconst loaded = await import(${computed});`,
				'\t\treturn typeof loaded.marker === "string" ? loaded.marker : "loaded without a marker";',
				"\t});",
				"",
			].join("\n"),
			...cell.files,
		};
	}
	for (const [cellName, cell] of Object.entries(cjsComputedCells))
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-MODULE-FIELD.${cellName}/${family} ${cell.title}`, async () => {
				const id = `C-MODULE-FIELD.${cellName}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				if (cell.fromLoader) {
					let fromLoader: string | null = null;
					try {
						fromLoader = Bun.resolveSync(cell.specifier, path.dirname(UNREADABLE_LOADER));
					} catch {
						// The guard below names the failure.
					}
					expect(
						typeof fromLoader,
						`${id}: setup: ${cell.specifier} resolves from the loader module's directory`,
					).toBe("string");
				}
				const nativeRoot = await writePackage(cjsComputedFiles(nativeId, cell));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const [nativeFacts] = loggedFacts(nativeId, "reaches");
				assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
				expect(nativeFacts, `${id}: setup: native's computed import from sub/c.cjs gives ${cell.target}`).toEqual({
					cjsComputed: cell.target,
				});
				const root = await writePackage(cjsComputedFiles(id, cell));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				const [loaderFacts] = loggedFacts(id, "reaches");
				assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
				console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
				expect(loaderFacts, `${id}: the computed import from sub/c.cjs gives native's outcome`).toEqual(
					nativeFacts,
				);
			});

	// Computed imports from the nested CommonJS file that Bun refuses. Bun checks an import()'s options before
	// it resolves the specifier, so invalid options give its TypeError whether or not the specifier resolves,
	// and valid options leave the resolution error. A resolution error names the importing file: the native copy
	// names `sub/c.cjs` by its plain path, and a load names it with its key's query.
	interface CjsErrorCell {
		readonly title: string;
		/** What `sub/c.cjs` imports, built when the import runs. */
		readonly specifier: string;
		/** The options that `sub/c.cjs` builds when the import runs and passes to it, if any. */
		readonly options?: unknown;
		/** The fixture's files beside `sub/c.cjs`; the setup guard requires each to exist. */
		readonly files: Readonly<Record<string, string>>;
		/** Fixture paths that the setup guard requires to be absent. */
		readonly absent?: readonly string[];
		/** Native's outcome and error code, which the setup guard requires. */
		readonly expected: { readonly outcome: string; readonly code: string | null };
		/** Whether the error's message and stack name `sub/c.cjs`, plain in native's copy and keyed in a load. */
		readonly namesImporter?: boolean;
		/** Native's default export type and value, which the setup guard requires; a load must give both. */
		readonly loadedDefault?: { readonly type: string; readonly value: unknown };
		/**
		 * Native's reads of the options, which the setup guard requires. With it, `sub/c.cjs` builds its options
		 * behind logging Proxies, as `assetValue` does, and a load must read them as native does.
		 */
		readonly reads?: readonly string[];
	}
	const typeError = { outcome: "throws TypeError", code: null };
	const notFound = { outcome: "throws ResolveMessage", code: "ERR_MODULE_NOT_FOUND" };
	/** A module file whose text differs from what an import of it as a module gives. */
	const optSource = 'export const marker = "sub/opt.mjs";\n';
	/** Native's reads of `{ with: { type } }`: `with` once, then its keys, and the descriptor and value of `type`. */
	const attributeReads = ["options.get:with", "attributes.keys", "attributes.descriptor:type", "attributes.get:type"];
	const cjsErrorCells: Readonly<Record<string, CjsErrorCell>> = {
		"cjs-options-invalid-missing": {
			title: "a computed import() with invalid options of a package that does not resolve from a nested CommonJS file gives native's TypeError",
			specifier: "nopkg",
			options: { with: 5 },
			files: {},
			expected: typeError,
		},
		"cjs-options-invalid-existing": {
			title: "a computed import() with invalid options of an existing file outside the graph from a nested CommonJS file gives native's TypeError",
			specifier: "./opt.mjs",
			options: { with: 5 },
			files: { "sub/opt.mjs": 'export const marker = "sub/opt.mjs";\n' },
			expected: typeError,
		},
		"cjs-options-valid-missing": {
			title: "a computed import() with valid options of a package that does not resolve from a nested CommonJS file gives native's resolution error",
			specifier: "nopkg",
			options: { with: { type: "json" } },
			files: {},
			expected: notFound,
		},
		"cjs-message-missing": {
			title: "a computed import() of a missing relative file from a nested CommonJS file gives native's error, whose message and stack name the file with its key",
			specifier: "./missing.mjs",
			files: {},
			expected: notFound,
			namesImporter: true,
		},
		"cjs-message-up": {
			title: "a computed import() of a parent-relative file that exists only beside a nested CommonJS file gives native's error, whose message and stack name the file with its key",
			specifier: "../up.mjs",
			files: { "sub/up.mjs": 'export const marker = "sub/up.mjs";\n' },
			absent: ["up.mjs"],
			expected: notFound,
			namesImporter: true,
		},
		// Valid options must reach the import of an existing file outside the graph: a text import of a module file
		// gives its source, not its exports, and a json import of it gives Bun's SyntaxError. These two cells and one
		// with invalid options build their options behind logging Proxies inside sub/c.cjs, as `assetValue` does, so
		// the reads are those of the CommonJS file's computed import(), which reads each option once.
		"cjs-options-text-existing": {
			title: "a computed import() with text options of an existing module file outside the graph from a nested CommonJS file gives the file's text and reads each option once, as native",
			specifier: "./opt.mjs",
			options: { with: { type: "text" } },
			files: { "sub/opt.mjs": optSource },
			expected: { outcome: "loaded without a marker", code: null },
			loadedDefault: { type: "string", value: optSource },
			reads: attributeReads,
		},
		"cjs-options-json-existing": {
			title: "a computed import() with json options of an existing module file outside the graph from a nested CommonJS file gives native's SyntaxError and reads each option once, as native",
			specifier: "./opt.mjs",
			options: { with: { type: "json" } },
			files: { "sub/opt.mjs": optSource },
			expected: { outcome: "throws SyntaxError", code: null },
			reads: attributeReads,
		},
		"cjs-options-reads-invalid-missing": {
			title: "a computed import() with invalid options of a package that does not resolve from a nested CommonJS file reads its options as native and gives native's TypeError",
			specifier: "nopkg",
			options: { with: 5 },
			files: {},
			expected: typeError,
			reads: ["options.get:with"],
		},
	};
	/** The logging Proxies of `assetValue`, in `sub/c.cjs`: each read of the options or their `with` joins `reads`. */
	const loggedOptionsLines = [
		"\tconst reads = [];",
		"\tconst logged = (name, value) =>",
		"\t\tnew Proxy(value, {",
		"\t\t\tget(target, key, receiver) {",
		'\t\t\t\treads.push(name + ".get:" + String(key));',
		"\t\t\t\treturn Reflect.get(target, key, receiver);",
		"\t\t\t},",
		"\t\t\townKeys(target) {",
		'\t\t\t\treads.push(name + ".keys");',
		"\t\t\t\treturn Reflect.ownKeys(target);",
		"\t\t\t},",
		"\t\t\tgetOwnPropertyDescriptor(target, key) {",
		'\t\t\t\treads.push(name + ".descriptor:" + String(key));',
		"\t\t\t\treturn Reflect.getOwnPropertyDescriptor(target, key);",
		"\t\t\t},",
		"\t\t});",
	];
	/**
	 * The options argument that `sub/c.cjs` builds when the import runs: parsed data, or, for a cell that records
	 * reads, the same data behind a logging Proxy over the options and one over their `with` object.
	 */
	function cjsErrorOptions(cell: CjsErrorCell): string {
		const parsed = (value: unknown) => `JSON.parse(${JSON.stringify(JSON.stringify(value))})`;
		if (!cell.reads) return parsed(cell.options);
		const attributes = isRecord(cell.options) ? cell.options.with : undefined;
		return isRecord(attributes)
			? `logged("options", { with: logged("attributes", ${parsed(attributes)}) })`
			: `logged("options", ${parsed(cell.options)})`;
	}
	/**
	 * The extension and its nested CommonJS file, which records its computed import()'s outcome and error, and the
	 * facts its cell asks for.
	 */
	function cjsErrorFiles(name: string, cell: CjsErrorCell): Record<string, string> {
		// The specifier and the options, built when the import runs.
		const computed = `${JSON.stringify(cell.specifier.split("/"))}.join("/")`;
		const options = cell.options === undefined ? "" : `, ${cjsErrorOptions(cell)}`;
		// A load's facts beside its outcome: the default's type and value, and the reads of the options.
		const loadedFacts = [
			...(cell.loadedDefault ? ["defaultType: typeof loaded.default", "defaultValue: loaded.default"] : []),
			...(cell.reads ? ["reads"] : []),
		].map(fact => `, ${fact}`);
		return {
			"package.json": pkg(name),
			"e.mjs": [
				'import cjsReach from "./sub/c.cjs";',
				"const facts = await cjsReach();",
				`${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			"sub/c.cjs": [
				"module.exports = async () => {",
				...(cell.reads ? loggedOptionsLines : []),
				"\ttry {",
				`\t\tconst loaded = await import(${computed}${options});`,
				`\t\treturn { outcome: typeof loaded.marker === "string" ? loaded.marker : "loaded without a marker", code: null${loadedFacts.join("")} };`,
				"\t} catch (error) {",
				"\t\treturn {",
				'\t\t\toutcome: "throws " + (error?.constructor?.name ?? typeof error),',
				"\t\t\tcode: error?.code ?? null,",
				"\t\t\tmessage: String(error?.message),",
				"\t\t\tstack: String(error?.stack),",
				...(cell.reads ? ["\t\t\treads,"] : []),
				"\t\t};",
				"\t}",
				"};",
				"",
			].join("\n"),
			...cell.files,
		};
	}
	for (const [cellName, cell] of Object.entries(cjsErrorCells))
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-MODULE-FIELD.${cellName}/${family} ${cell.title}`, async () => {
				const id = `C-MODULE-FIELD.${cellName}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const outcomeOf = (facts: Mod) => ({ outcome: facts.outcome, code: facts.code });
				const defaultOf = (facts: Mod) => ({ type: facts.defaultType, value: facts.defaultValue });
				// The path of `sub/c.cjs` alone in native's copy, and followed by the load's key in the loader's.
				const plainImporter = (base: string) => new RegExp(`${RegExp.escape(path.join(base, "sub/c.cjs"))}(?!\\?)`);
				const keyedImporter = (base: string) =>
					new RegExp(`${RegExp.escape(path.join(base, "sub/c.cjs"))}\\?${family}=\\d+`);
				const nativeRoot = await writePackage(cjsErrorFiles(nativeId, cell));
				const root = await writePackage(cjsErrorFiles(id, cell));
				for (const base of [nativeRoot, root]) {
					for (const file of Object.keys(cell.files))
						expect(fs.existsSync(path.join(base, file)), `${id}: setup: ${file} exists`).toBe(true);
					for (const file of cell.absent ?? [])
						expect(fs.existsSync(path.join(base, file)), `${id}: setup: ${file} does not exist`).toBe(false);
				}
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
				const [nativeFacts] = loggedFacts(nativeId, "reaches");
				assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
				expect(outcomeOf(nativeFacts), `${id}: setup: native's outcome and error code`).toEqual(cell.expected);
				if (cell.loadedDefault)
					expect(defaultOf(nativeFacts), `${id}: setup: native's default type and value`).toEqual(
						cell.loadedDefault,
					);
				if (cell.reads)
					expect(nativeFacts.reads, `${id}: setup: native's reads of the options`).toEqual(cell.reads);
				if (cell.namesImporter) {
					expect(String(nativeFacts.message), `${id}: setup: native's message names sub/c.cjs`).toMatch(
						plainImporter(nativeRoot),
					);
					expect(String(nativeFacts.stack), `${id}: setup: native's stack names sub/c.cjs`).toMatch(
						plainImporter(nativeRoot),
					);
				}
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				const [loaderFacts] = loggedFacts(id, "reaches");
				assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
				console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
				expect(outcomeOf(loaderFacts), `${id}: the outcome and error code are native's`).toEqual(
					outcomeOf(nativeFacts),
				);
				if (cell.loadedDefault)
					expect(defaultOf(loaderFacts), `${id}: the default's type and value are native's`).toEqual(
						defaultOf(nativeFacts),
					);
				if (cell.reads)
					expect(loaderFacts.reads, `${id}: the import reads each option as native does`).toEqual(
						nativeFacts.reads,
					);
				if (cell.namesImporter) {
					expect(String(loaderFacts.message), `${id}: the message names sub/c.cjs with the load's key`).toMatch(
						keyedImporter(root),
					);
					expect(String(loaderFacts.stack), `${id}: the stack names sub/c.cjs with the load's key`).toMatch(
						keyedImporter(root),
					);
				}
			});

	// TypeBox is host-served: an ES file's import of it gets the host's module. A computed import() of it from
	// the nested CommonJS file must give that same module. The fixture holds a small package of that name, so
	// that the native copy, which has no host, loads one module for both reaches.
	function typeBoxFiles(name: string): Record<string, string> {
		return {
			"package.json": pkg(name),
			"node_modules/@sinclair/typebox/package.json": JSON.stringify({
				name: "@sinclair/typebox",
				version: "1.0.0",
				main: "index.mjs",
			}),
			"node_modules/@sinclair/typebox/index.mjs": 'export const marker = "fixture typebox";\n',
			"e.mjs": [
				'import * as staticNs from "@sinclair/typebox";',
				'import cjsReach from "./sub/c.cjs";',
				"const facts = { cjsSame: await cjsReach(staticNs) };",
				`${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			"sub/c.cjs": [
				"module.exports = async staticNs => {",
				"\ttry {",
				`\t\treturn (await import(${JSON.stringify(["@sinclair", "typebox"])}.join("/"))) === staticNs;`,
				"\t} catch (error) {",
				'\t\treturn "throws " + (error?.constructor?.name ?? typeof error);',
				"\t}",
				"};",
				"",
			].join("\n"),
		};
	}
	for (const family of ["mtime", "omp-context"] as const)
		it(`C-MODULE-FIELD.cjs-typebox/${family} a computed import() of TypeBox from a nested CommonJS file gives the module of the ES entry's static import`, async () => {
			const id = `C-MODULE-FIELD.cjs-typebox.${family}`;
			const nativeId = `${id}.native`;
			const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
			const nativeRoot = await writePackage(typeBoxFiles(nativeId));
			const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
			expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
			const [nativeFacts] = loggedFacts(nativeId, "reaches");
			assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
			expect(nativeFacts, `${id}: setup: native's two reaches give one module`).toEqual({ cjsSame: true });
			const root = await writePackage(typeBoxFiles(id));
			const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
			expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
			const [loaderFacts] = loggedFacts(id, "reaches");
			assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
			console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
			expect(loaderFacts, `${id}: the computed import gives the static import's module`).toEqual(nativeFacts);
		});

	// Anchor the static namespace to the real host before asking either importer for its computed namespace.
	// A fixture-local package cannot stand in for this control, and an unhooked child has no legacy host remap.
	// Static imports cannot exercise the computed-expression import route these fixtures must retain.
	function canonicalHostFiles(name: string, importer: "cjs" | "es"): Record<string, string> {
		const computed = '["@earendil-works", "pi-ai"].join("/")';
		return {
			"package.json": pkg(name),
			"e.mjs": [
				'import * as staticNs from "@earendil-works/pi-ai";',
				...(importer === "cjs" ? ['import cjsReach from "./sub/c.cjs";'] : []),
				"export { staticNs };",
				"export const probe = staticNs.Type;",
				"export const key = import.meta.url;",
				"export async function computedReach() {",
				"\ttry {",
				`\t\tconst computed = await ${importer === "cjs" ? "cjsReach()" : `import(${computed})`};`,
				"\t\tconst facts = { sameNamespace: computed === staticNs, error: null };",
				`\t\t${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"\t\treturn computed;",
				"\t} catch (error) {",
				'\t\tconst facts = { sameNamespace: false, error: "throws " + (error?.constructor?.name ?? typeof error) };',
				`\t\t${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"\t\treturn null;",
				"\t}",
				"}",
				"",
			].join("\n"),
			...(importer === "cjs" ? { "sub/c.cjs": `module.exports = () => import(${computed});\n` } : {}),
		};
	}
	for (const importer of ["cjs", "es"] as const)
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-MODULE-FIELD.${importer}-pi-ai-host/${family} a computed import() of legacy pi-ai from ${importer === "cjs" ? "a nested CommonJS file" : "the ES entry"} gives the canonical host namespace of the ES entry's static import`, async () => {
				const id = `C-MODULE-FIELD.${importer}-pi-ai-host.${family}`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const root = await writePackage(canonicalHostFiles(id, importer));
				const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
				expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
				expect(mod.probe, `${id}: setup: the static namespace exports the direct host's Type`).toBe(
					TypeBoxShimType,
				);
				const computed = await call(mod, "computedReach");
				const [loaderFacts] = loggedFacts(id, "reaches");
				assert(isRecord(loaderFacts), `${id}: setup: the computed reach logs its outcome`);
				console.info(
					JSON.stringify({
						case: id,
						bun: Bun.version,
						host: { staticTypeIsHost: mod.probe === TypeBoxShimType },
						loader: loaderFacts,
					}),
				);
				expect(computed, `${id}: the computed import gives the static import's canonical host namespace`).toBe(
					mod.staticNs,
				);
			});

	// Each call creates its own thrown value. Compare only its local identity receipt with the native child's
	// receipt, never sentinels across processes, and keep every Proxy read even when resolution replaces the error.
	// Static imports cannot exercise runtime option getters or preserve the values they throw.
	function cjsGetterErrorFiles(name: string, getter: "with" | "type", sentinel: string): Record<string, string> {
		const options =
			getter === "with"
				? 'logged("options", { get with() { throw sentinel; } })'
				: 'logged("options", { with: logged("attributes", { get type() { throw sentinel; } }) })';
		return {
			"package.json": pkg(name),
			"e.mjs": [
				'import cjsReach from "./sub/c.cjs";',
				"const facts = await cjsReach();",
				`${ref(name)}.events.push({ file: "reaches", phase: "complete", facts });`,
				"export const key = import.meta.url;",
				"",
			].join("\n"),
			"sub/c.cjs": [
				"module.exports = async () => {",
				...loggedOptionsLines,
				`\tconst sentinel = ${sentinel};`,
				`\tconst options = ${options};`,
				"\ttry {",
				'\t\tawait import([".", "getter-missing.mjs"].join("/"), options);',
				"\t\treturn { sameThrown: false, reads };",
				"\t} catch (rejection) {",
				"\t\treturn { sameThrown: rejection === sentinel, reads };",
				"\t}",
				"};",
				"",
			].join("\n"),
		};
	}
	const getterSentinels = {
		Error: 'new Error("getter sentinel")',
		TypeError: 'new TypeError("getter sentinel")',
		object: '{ token: "getter sentinel" }',
	};
	for (const getter of ["with", "type"] as const)
		for (const [thrown, sentinel] of Object.entries(getterSentinels))
			for (const family of ["mtime", "omp-context"] as const)
				it(`C-MODULE-FIELD.cjs-getter-${getter}-${thrown}/${family} a computed import() of a missing relative file preserves the ${thrown} sentinel thrown by ${getter === "with" ? "options.with" : "attributes.type"} and reads options as native`, async () => {
					const id = `C-MODULE-FIELD.cjs-getter-${getter}-${thrown}.${family}`;
					const nativeId = `${id}.native`;
					const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
					const nativeRoot = await writePackage(cjsGetterErrorFiles(nativeId, getter, sentinel));
					const root = await writePackage(cjsGetterErrorFiles(id, getter, sentinel));
					for (const base of [nativeRoot, root]) {
						expect(
							fs.existsSync(path.join(base, "sub/getter-missing.mjs")),
							`${id}: setup: the relative target does not exist`,
						).toBe(false);
						expect(
							() => Bun.resolveSync("./getter-missing.mjs", path.join(base, "sub")),
							`${id}: setup: the relative specifier does not resolve from sub/c.cjs`,
						).toThrow();
					}
					const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
					expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
					const [nativeFacts] = loggedFacts(nativeId, "reaches");
					assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
					expect(nativeFacts.sameThrown, `${id}: setup: native preserves its own getter's sentinel`).toBe(true);
					expect(
						nativeFacts.reads,
						`${id}: setup: native's complete options and attributes read sequence`,
					).toEqual(getter === "with" ? ["options.get:with"] : attributeReads);
					const mod = await load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo");
					expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
					const [loaderFacts] = loggedFacts(id, "reaches");
					assert(isRecord(loaderFacts), `${id}: setup: the load logs its reaches`);
					console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader: loaderFacts }));
					expect(
						loaderFacts,
						`${id}: preservation of the getter's own sentinel and every options and attributes read are native's`,
					).toEqual(nativeFacts);
				});
});

// C-STAR-EXPORT. Only the entry's imported require names the subject. Each shape has a native
// twin in a fresh no-hook child; the loader must keep the payload, evaluation count and entry key.
describe("string-named require exports", () => {
	interface StarExportCell {
		readonly exportName: string;
		readonly imports: string;
		readonly setup?: string;
		readonly call: string;
	}
	const cells: Readonly<Record<string, StarExportCell>> = {
		"named-namespace-as-control": {
			exportName: "named",
			imports: 'import * as ns from "./provider.ts";',
			call: '(ns.named as Fn)("./subject.cjs")',
		},
		"star-namespace-direct-control": {
			exportName: '"*"',
			imports: 'import * as ns from "./provider.ts";',
			call: 'ns["*"]("./subject.cjs")',
		},
		"star-namespace-as": {
			exportName: '"*"',
			imports: 'import * as ns from "./provider.ts";',
			call: '(ns["*"] as Fn)("./subject.cjs")',
		},
		"star-namespace-satisfies": {
			exportName: '"*"',
			imports: 'import * as ns from "./provider.ts";',
			call: '(ns["*"] satisfies Fn)("./subject.cjs")',
		},
		"star-const-alias": {
			exportName: '"*"',
			imports: 'import * as ns from "./provider.ts";',
			setup: 'const fromStar = ns["*"];',
			call: 'fromStar("./subject.cjs")',
		},
		"star-string-name-import": {
			exportName: '"*"',
			imports: 'import { "*" as fromStar } from "./provider.ts";',
			call: 'fromStar("./subject.cjs")',
		},
	};
	const payload = { marker: "star-export-subject", answer: 42, nested: { values: [2, 3, 5] } };
	function starExportFiles(name: string, cell: StarExportCell): Record<string, string> {
		return {
			"package.json": pkg(name),
			"provider.ts": [
				'import { createRequire } from "node:module";',
				"const r = createRequire(import.meta.url);",
				`export { r as ${cell.exportName} };`,
				"",
			].join("\n"),
			"subject.cjs": [
				"const evaluatedAs = import.meta.url;",
				`${ref(name)}.events.push({ file: "subject", phase: "complete", key: evaluatedAs });`,
				`module.exports = { payload: ${JSON.stringify(payload)}, evaluatedAs };`,
				"",
			].join("\n"),
			"entry.ts": [
				cell.imports,
				"type Fn = (specifier: string) => unknown;",
				cell.setup ?? "",
				"export const key = import.meta.url;",
				`export const result = ${cell.call};`,
				`${ref(name)}.events.push({ file: "entry", phase: "complete", facts: { key, result } });`,
				"",
			].join("\n"),
		};
	}
	for (const [shape, cell] of Object.entries(cells))
		for (const family of ["mtime", "omp-context"] as const)
			it(`C-STAR-EXPORT.${shape}/${family} an imported require returns native's payload once under the entry's key`, async () => {
				const id = `C-STAR-EXPORT.${shape}.${family}`;
				const nativeId = `${id}.native`;
				const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
				const nativeRoot = await writePackage(starExportFiles(nativeId, cell));
				const native = await nativeChildImport(nativeRoot, "entry.ts", nativeId);
				const root = await writePackage(starExportFiles(id, cell));
				const loader = await outcome(() =>
					load(path.join(root, "entry.ts"), family === "mtime" ? "default" : "memo"),
				);
				const nativeFacts = loggedFacts(nativeId, "entry");
				const nativeEvaluations = events(nativeId, "subject").map(entry => entry.key);
				const loaderEvaluations = events(id, "subject").map(entry => entry.key);
				const loaderEntry = isRecord(loader.value) ? loader.value : undefined;
				console.info(
					JSON.stringify({
						case: id,
						bun: Bun.version,
						native: { ...native, entries: nativeFacts, evaluations: nativeEvaluations },
						loader: {
							...failureCategory(loader),
							key: loaderEntry?.key,
							result: loaderEntry?.result,
							evaluations: loaderEvaluations,
						},
					}),
				);
				expect(native.ok, `${id}: failed setup: native must import the entry`).toBe(true);
				expect(nativeFacts, `${id}: failed setup: native must log one entry result`).toHaveLength(1);
				const nativeEntry = record(nativeFacts[0]);
				const nativeResult = record(nativeEntry.result);
				const nativeEvaluatedAs = nativeResult.evaluatedAs;
				assert(typeof nativeEvaluatedAs === "string", `${id}: failed setup: native returns a string subject URL`);
				expect(nativeEntry.key, `${id}: failed setup: native uses the entry's plain URL`).toBe(
					url.pathToFileURL(path.join(nativeRoot, "entry.ts")).href,
				);
				expect(nativeResult.payload, `${id}: failed setup: native must return the subject's payload`).toEqual(
					payload,
				);
				expect(nativeEvaluatedAs, `${id}: failed setup: native uses the subject's plain URL`).toBe(
					url.pathToFileURL(path.join(nativeRoot, "subject.cjs")).href,
				);
				expect(nativeEvaluations, `${id}: failed setup: native must evaluate the subject exactly once`).toEqual([
					nativeEvaluatedAs,
				]);
				expect(loader.ok, `${id}: the loader imports the entry`).toBe(true);
				const mod = record(loader.value);
				const result = record(mod.result);
				const loaderEvaluatedAs = result.evaluatedAs;
				assert(typeof loaderEvaluatedAs === "string", `${id}: the loader returns a string subject key`);
				expect(result.payload, `${id}: the imported require returns native's payload`).toEqual(
					nativeResult.payload,
				);
				expect(loaderEvaluations, `${id}: the subject evaluates exactly once at its returned URL`).toEqual([
					loaderEvaluatedAs,
				]);
				expect(String(mod.key), `${id}: the entry has the load's numeric key family`).toMatch(familyKey);
				expect(String(result.evaluatedAs), `${id}: the subject has the entry's key family`).toMatch(familyKey);
				expect(rank(String(result.evaluatedAs)), `${id}: the subject has the entry's numeric rank`).toBe(
					rank(String(mod.key)),
				);
			});
});

// Families with a frozen member table. Every row of such a family registers under its member while this file is
// collected, before any test runs, so that the family's inventory test sees each row the file defines and fails
// for a member, control or row that its table lacks.
const familyRows = new Map<string, Map<string, string[]>>();

function familyRow(family: string, member: string, title: string, run: () => Promise<void>, timeout?: number): void {
	let members = familyRows.get(family);
	if (!members) {
		members = new Map();
		familyRows.set(family, members);
	}
	members.set(member, [...(members.get(member) ?? []), title]);
	it(title, run, timeout);
}

/** Each member whose count of registered rows is not the one `expected` gives it, and each row of an unlisted member. */
function rowGaps(family: string, expected: Readonly<Record<string, number>>): string[] {
	const registered = familyRows.get(family) ?? new Map<string, string[]>();
	const gaps: string[] = [];
	for (const [member, count] of Object.entries(expected)) {
		const rows = registered.get(member)?.length ?? 0;
		if (rows !== count) gaps.push(`${member}: ${rows} rows, expected ${count}`);
	}
	for (const member of registered.keys())
		if (!Object.hasOwn(expected, member)) gaps.push(`${member}: rows of a member that no table lists`);
	return gaps;
}

/** Each case of `plan` that no member covers, and each case that a member names but `plan` does not list. */
function coverageGaps(
	plan: readonly string[],
	members: Readonly<Record<string, { readonly covers: readonly string[] }>>,
): string[] {
	const gaps: string[] = [];
	for (const item of plan)
		if (!Object.values(members).some(member => member.covers.includes(item))) gaps.push(`no member covers ${item}`);
	for (const [name, member] of Object.entries(members))
		for (const item of member.covers)
			if (!plan.includes(item)) gaps.push(`${name} covers ${item}, which no case lists`);
	return gaps;
}

const LOAD_FAMILIES = ["mtime", "omp-context"] as const;
type LoadFamily = (typeof LOAD_FAMILIES)[number];

/** A fixture whose text names its own root: the root is made first, then each file that `build` gives for it. */
async function writeRooted(build: (root: string) => Record<string, string>): Promise<string> {
	const root = await writePackage({});
	for (const [name, content] of Object.entries(build(root))) await Bun.write(path.join(root, name), content);
	return root;
}

/** Runs `body`, then puts back the global `name`, which a fixture's sloppy assignment may have replaced. */
async function restoringGlobal<T>(name: string | undefined, body: () => Promise<T>): Promise<T> {
	if (name === undefined) return body();
	const saved = Reflect.getOwnPropertyDescriptor(globalThis, name);
	try {
		return await body();
	} finally {
		if (saved) Reflect.defineProperty(globalThis, name, saved);
		else Reflect.deleteProperty(globalThis, name);
	}
}

/** The prefix of the record line that a staged-loader child prints. */
const STAGED_RECORD = "SL_RECORD ";
const STAGED_CHILD_TIMEOUT_MS = 120_000;

/** The loader module of the staged host copy ({@link stagedHost}). */
async function stagedLoaderPath(): Promise<string> {
	return path.join(await stagedHost(), "packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts");
}

/**
 * The loader side of a decoy row: a child that imports the loader from the staged host copy, beside which the
 * row writes a decoy without touching this tree's sources, and loads `entry` through the public loader. The
 * child's fixture log joins the state of `id`. A missing or malformed record, or an unexpected exit, fails the
 * row's setup.
 */
async function stagedLoaderImport(entry: string, id: string, mode: Mode): Promise<Outcome> {
	const stage = await stagedHost();
	const work = await fs.promises.mkdtemp(path.join(stage, "case-"));
	const runner = path.join(work, "runner.mjs");
	await Bun.write(
		runner,
		[
			`import { loadLegacyPiModule } from ${JSON.stringify(await stagedLoaderPath())};`,
			"const log = { events: [], gates: {}, observations: [] };",
			`globalThis[Symbol.for(${JSON.stringify(`${LOG}.${id}`)})] = log;`,
			'const field = (target, key) => (typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined);',
			"let entry;",
			"try {",
			`\tawait loadLegacyPiModule(${JSON.stringify(entry)}, ${mode === "memo" ? "{ reload: false }" : "{}"});`,
			"\tentry = { ok: true };",
			"} catch (error) {",
			'\tconst code = field(error, "code") ?? null;',
			"\tentry = {",
			"\t\tok: false,",
			"\t\terror: {",
			'\t\t\tname: String(field(error, "name") ?? typeof error),',
			'\t\t\tcode: code === null || typeof code === "string" || typeof code === "number" ? code : String(code),',
			'\t\t\tcause: { name: String(field(field(error, "cause"), "name") ?? "") },',
			"\t\t},",
			"\t};",
			"}",
			`console.log(${JSON.stringify(STAGED_RECORD)} + JSON.stringify({ entry, events: log.events }));`,
			"",
		].join("\n"),
	);
	const child = Bun.spawn([process.execPath, runner], {
		cwd: stage,
		env: {
			...process.env,
			HOME: path.join(work, "home"),
			TMPDIR: work,
			PI_CODING_AGENT_DIR: path.join(work, "agent"),
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(work, "cache"),
		},
		stdout: "pipe",
		stderr: "pipe",
		timeout: STAGED_CHILD_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").find(text => text.startsWith(STAGED_RECORD));
	assert(
		exitCode === 0 && line !== undefined,
		`${id}: setup: the staged loader child printed no record (exit ${exitCode}, signal ${child.signalCode}): ${stderr.trim().slice(-1500)}`,
	);
	let received: unknown;
	try {
		received = JSON.parse(line.slice(STAGED_RECORD.length));
	} catch (error) {
		throw new Error(`${id}: setup: the staged loader child printed a malformed record`, { cause: error });
	}
	assert(isRecord(received), `${id}: setup: the staged loader record is not a record`);
	const { entry: loaded, events: logged } = received;
	assert(isOutcome(loaded), `${id}: setup: the staged loader record holds no outcome`);
	assert(
		Array.isArray(logged) && logged.every(item => isRecord(item) && typeof item.file === "string"),
		`${id}: setup: the staged loader record holds no fixture log`,
	);
	state(id).events.push(...logged);
	return loaded;
}

/** Whether a producer wrote generated text into a membership fixture's probe ({@link MembershipSignal}). */
function producesGenerated(mod: Mod, signal: MembershipSignal): boolean {
	const printed = (name: string): string => {
		const value = mod[name];
		assert(typeof value === "function", `setup: the membership fixture exports the function ${name}`);
		return Function.prototype.toString.call(value);
	};
	if (signal.kind === "generated") return !printed(signal.probe).includes("[native code]");
	return printed(signal.probe) !== printed(signal.control).replaceAll(signal.swap, signal.trigger);
}

// GEN-HYGIENE. A load writes generated bindings and intrinsic reads into each source it serves. A user binding
// of the same name, spelled with escapes, nested, imported or bound as a parameter, must not capture them, and
// native wrapper behaviour must stay. Each row loads one fixture through the public loader and compares its
// outcome and logged facts with those of its native twin: the same files imported in an isolated child with no
// Bun plugin. The inventory checks membership only: that each class's producer writes generated text into its
// own probe function and not into a control one spelling apart.
describe("generated loader bindings", () => {
	it("inventories every generated binding and intrinsic-read family", async () => {
		expect(Object.keys(HYGIENE_PLAN), "the cases of every generated binding class").toEqual([...HYGIENE_CLASSES]);
		expect(Object.keys(HYGIENE_CASES), "the rows of every generated binding class").toEqual([...HYGIENE_CLASSES]);
		expect(Object.keys(HYGIENE_MEMBERSHIP), "the probe of every generated binding class").toEqual([
			...HYGIENE_CLASSES,
		]);
		const gaps: string[] = [];
		const expected: Record<string, number> = {};
		for (const className of HYGIENE_CLASSES) {
			const cases = HYGIENE_CASES[className];
			gaps.push(...coverageGaps(HYGIENE_PLAN[className], cases).map(gap => `${className}: ${gap}`));
			const kinds = Object.values(cases);
			if (!kinds.some(item => item.kind === "collision" && item.covers.includes(COLLIDING_DECLARATION)))
				gaps.push(`${className}: no colliding declaration`);
			if (!kinds.some(item => item.kind === "guard")) gaps.push(`${className}: no native guard`);
			for (const name of Object.keys(cases)) expected[`${HYGIENE_CLASS_KEYS[className]}.${name}`] = 1;
		}
		gaps.push(...rowGaps("GEN-HYGIENE", expected));
		expect(gaps, "every class's cases, colliding declaration, native guard and row").toEqual([]);
		const produced: Record<string, boolean[]> = {};
		for (const className of HYGIENE_CLASSES) {
			const membership = HYGIENE_MEMBERSHIP[className];
			const root = await writePackage({
				"package.json": pkg(`GEN-HYGIENE.inventory.${HYGIENE_CLASS_KEYS[className]}`),
				...membership.files,
			});
			const mod = await load(path.join(root, "e.mjs"));
			produced[className] = membership.signals.map(signal => producesGenerated(mod, signal));
		}
		console.info(JSON.stringify({ case: "GEN-HYGIENE inventory", bun: Bun.version, produced }));
		expect(produced, "each class's producer writes generated text into its own probe").toEqual(
			Object.fromEntries(
				HYGIENE_CLASSES.map(className => [className, HYGIENE_MEMBERSHIP[className].signals.map(() => true)]),
			),
		);
	});

	for (const className of HYGIENE_CLASSES)
		for (const [caseName, hygieneCase] of Object.entries(HYGIENE_CASES[className])) {
			const member = `${HYGIENE_CLASS_KEYS[className]}.${caseName}`;
			familyRow("GEN-HYGIENE", member, `GEN-HYGIENE.${member} ${hygieneCase.title}`, async () => {
				const id = `GEN-HYGIENE.${member}`;
				const nativeId = `${id}.native`;
				const files = (name: string) => ({ "package.json": pkg(name), ...hygieneCase.files(`${LOG}.${name}`) });
				state(id);
				const nativeRoot = await writePackage(files(nativeId));
				const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
				if (hygieneCase.kind === "collision")
					expect(native.ok, `${id}: setup: native loads the colliding declaration`).toBe(true);
				if (hygieneCase.ownsB)
					expect(events(nativeId, "B"), `${id}: setup: native evaluates b.cjs once`).toHaveLength(1);
				const root = await writePackage(files(id));
				const loaded = await restoringGlobal(hygieneCase.overwrites, () =>
					outcome(() => load(path.join(root, "e.mjs"))),
				);
				const nativeSide = { outcome: failureCategory(native), facts: loggedFacts(nativeId, "facts") };
				const loaderSide = { outcome: failureCategory(loaded), facts: loggedFacts(id, "facts") };
				console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeSide, loader: loaderSide }));
				expect(loaderSide, `${id}: the load's outcome and facts are native's`).toEqual(nativeSide);
				if (hygieneCase.ownsB) {
					const mod = record(loaded.value);
					expect(
						events(id, "B").map(entry => rank(entry.key)),
						`${id}: the module's own reach evaluates b.cjs once, as the load's record`,
					).toEqual([rank(String(mod.key))]);
				}
			});
		}
});

/** The facts of a literal asset reach that a row compares with native's; a path enters only as `namesImporter`. */
function literalFacts(facts: Mod): Mod {
	return {
		outcome: facts.outcome,
		code: facts.code,
		value: facts.value,
		namesImporter: facts.namesImporter,
		steps: facts.steps,
		sameThrown: facts.sameThrown,
	};
}

/** The native facts that make a literal asset row meaningful, by kind; a miss is a failed setup. */
function literalNativeSetup(id: string, member: AssetMember, facts: Mod): void {
	switch (member.kind) {
		case "reach":
		case "lazy":
		case "decoy":
			expect(facts.outcome, `${id}: setup: native loads the asset`).toBe("loaded");
			break;
		case "identity":
			expect(facts, `${id}: setup: native's reaches share one module`).toMatchObject({
				sameCjs: true,
				sameEs: true,
			});
			break;
		case "edit":
			expect(record(facts.cjs).outcome, `${id}: setup: native's CommonJS reach loads the asset`).toBe("loaded");
			expect(facts.es, `${id}: setup: native's entry reach reads what its CommonJS reach reads`).toEqual(facts.cjs);
			break;
		case "missing":
			expect(String(facts.outcome), `${id}: setup: native refuses the import`).toMatch(/^throws /);
			break;
		case "order":
			if (member.order === "sentinel")
				expect(facts.sameThrown, `${id}: setup: native rejects with its getter's own value`).toBe(true);
			else expect(facts.outcome, `${id}: setup: native loads the asset`).toBe("loaded");
			break;
		case "root":
			expect(facts.value, `${id}: setup: native loads the package's main target`).toEqual(member.nativeValue);
			break;
		case "exclusion":
			if (member.exclusion === "control")
				expect(facts.value, `${id}: setup: native loads the wildcard target`).toEqual(member.nativeValue);
			else expect(String(facts.outcome), `${id}: setup: native refuses the excluded subpath`).toMatch(/^throws /);
			break;
	}
}

async function literalAssetCase(memberName: string, member: AssetMember, family: LoadFamily): Promise<void> {
	const id = `CJS-LITERAL-ASSET.${memberName}.${family}`;
	const nativeId = `${id}.native`;
	const mode: Mode = family === "mtime" ? "default" : "memo";
	const familyKey = family === "mtime" ? /\?mtime=\d+$/ : /\?omp-context=\d+$/;
	const decoy = `cjs-literal-decoy-${memberName.replaceAll(".", "-")}-${family}`;
	const decoyFile = path.basename(member.specifier("", decoy));
	const decoyValues = decoyFile.endsWith(".json") ? DECOY_VALUES.json : DECOY_VALUES.text;
	const asText = (value: unknown) => (typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
	const driven = member.kind === "edit" || member.kind === "lazy";
	const files =
		(name: string) =>
		(root: string): Record<string, string> => ({
			"package.json": pkg(name, { imports: ASSET_IMPORTS }),
			...ASSET_LAYOUT,
			...(member.kind === "decoy" ? { [`sub/${decoyFile}`]: asText(decoyValues.beside) } : {}),
			"sub/c.cjs": literalAssetModule(member, root, decoy),
			"e.mjs": literalAssetEntry(member, root, `${LOG}.${name}`),
			...(driven ? { "drive.mjs": literalAssetDriver(member) } : {}),
		});
	state(id);
	const nativeRoot = await writeRooted(files(nativeId));
	const native = await nativeChildImport(nativeRoot, driven ? "drive.mjs" : "e.mjs", nativeId);
	expect(native.ok, `${id}: setup: native imports the entry`).toBe(true);
	const [nativeFacts] = loggedFacts(nativeId, "reaches");
	assert(isRecord(nativeFacts), `${id}: setup: the native child logs its reaches`);
	literalNativeSetup(id, member, nativeFacts);
	if (member.kind === "decoy")
		expect(nativeFacts.value, `${id}: setup: native loads the file beside sub/c.cjs`).toEqual(decoyValues.beside);
	const root = await writeRooted(files(id));
	const entry = path.join(root, "e.mjs");
	const report = (loader: unknown) =>
		console.info(JSON.stringify({ case: id, bun: Bun.version, native: nativeFacts, loader }));

	if (member.kind === "edit") {
		const edit = member.edit;
		assert(edit, `${id}: setup: an edit member names its edit`);
		const first = await load(entry, mode);
		expect(String(first.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
		const one = record(await call(first, "reach"));
		await editFile(path.join(root, edit.file), edit.text);
		const two = record(await call(await load(entry, mode), "reach"));
		report({ first: one, second: two });
		expect(
			record(two.es).value,
			`${id}: setup: the entry's own reach in the second load reads ${mode === "default" ? "the edit" : "the memo's first read"}`,
		).toEqual(mode === "default" ? edit.value : record(nativeFacts.cjs).value);
		expect(one.cjs, `${id}: the first load's CommonJS reach is native's`).toEqual(nativeFacts.cjs);
		expect(two.cjs, `${id}: the second load's CommonJS reach reads what its entry's own reach reads`).toEqual(two.es);
		return;
	}

	if (member.kind === "decoy") {
		const loaderDirectory = path.dirname(await stagedLoaderPath());
		const decoyPath = path.join(loaderDirectory, decoyFile);
		await Bun.write(decoyPath, asText(decoyValues.loader));
		const staged = await (async () => {
			try {
				expect(
					Bun.resolveSync(`./${decoyFile}`, loaderDirectory),
					`${id}: setup: the decoy resolves from the staged loader's directory`,
				).toBe(decoyPath);
				return await stagedLoaderImport(entry, id, mode);
			} finally {
				await fs.promises.rm(decoyPath, { force: true });
			}
		})();
		const [loaderFacts] = loggedFacts(id, "reaches");
		report(loaderFacts ?? staged);
		expect(staged.ok, `${id}: the staged load imports the entry`).toBe(true);
		assert(isRecord(loaderFacts), `${id}: the staged load logs its reaches`);
		expect(literalFacts(loaderFacts), `${id}: the load reads the file beside sub/c.cjs, as native`).toEqual(
			literalFacts(nativeFacts),
		);
		return;
	}

	if (member.kind === "lazy") {
		const mod = await load(entry, mode);
		expect(String(mod.key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
		expect(loggedFacts(id, "reaches"), `${id}: setup: the load has not reached sub/c.cjs`).toEqual([]);
		await call(mod, "later");
		const [loaderFacts] = loggedFacts(id, "reaches");
		report(loaderFacts);
		assert(isRecord(loaderFacts), `${id}: the later reach logs its facts`);
		expect(literalFacts(loaderFacts), `${id}: the rebuilt CommonJS file's reach gives native's outcome`).toEqual(
			literalFacts(nativeFacts),
		);
		return;
	}

	const loaded = await outcome(() => load(entry, mode));
	const [loaderFacts] = loggedFacts(id, "reaches");
	report(loaded.ok ? loaderFacts : failureCategory(loaded));
	expect(loaded.ok, `${id}: the load imports the entry`).toBe(true);
	expect(String(record(loaded.value).key), `${id}: setup: the entry's key has the load's family`).toMatch(familyKey);
	assert(isRecord(loaderFacts), `${id}: the load logs its reaches`);
	if (member.kind === "identity") {
		expect(loaderFacts, `${id}: the reaches share native's one module and value`).toEqual(nativeFacts);
		return;
	}
	expect(
		literalFacts(loaderFacts),
		`${id}: ${member.retainedValue === undefined ? "the reach gives native's outcome" : "the reach keeps the loader's module selection"}`,
	).toEqual(
		member.retainedValue === undefined
			? literalFacts(nativeFacts)
			: { ...literalFacts(nativeFacts), value: member.retainedValue },
	);
	if (member.kind === "missing" && nativeFacts.namesImporter === true)
		expect(String(loaderFacts.message), `${id}: the message names sub/c.cjs with the load's key`).toMatch(
			new RegExp(`${RegExp.escape(path.join(root, "sub/c.cjs"))}\\?${family}=\\d+`),
		);
}

// CJS-LITERAL-ASSET. A nested CommonJS file `sub/c.cjs` imports a non-source file by a literal specifier, which
// Bun resolves from that file. The loader runs the body in a function that it compiles itself, whose own
// `import()` must not resolve from the loader's module. Every fixture has one physical layout and differs from
// its native twin, imported in an isolated child with no Bun plugin, only in its root. A decoy row loads in a
// child of the staged host copy, beside whose loader module it writes a file of the target's name.
describe("CommonJS literal assets", () => {
	it("CJS-LITERAL-ASSET inventories every literal target, interpretation and control", () => {
		const gaps = coverageGaps(ASSET_PLAN, ASSET_MEMBERS);
		for (const target of ASSET_TARGET_NAMES)
			for (const reading of ASSET_READING_NAMES)
				if (ASSET_MEMBERS[`${target}.${reading}`]?.kind !== "reach")
					gaps.push(`no reach of ${target} as ${reading}`);
		const exclusions = Object.values(ASSET_MEMBERS).flatMap(member => (member.exclusion ? [member.exclusion] : []));
		for (const kind of EXCLUSION_KINDS) if (!exclusions.includes(kind)) gaps.push(`no ${kind} exclusion`);
		if (!exclusions.includes("control")) gaps.push("no exported wildcard control beside the exclusions");
		if (!Object.values(ASSET_MEMBERS).some(member => member.kind === "order" && member.order === "sentinel"))
			gaps.push("no getter control whose thrown value the import keeps");
		const expected = Object.fromEntries(Object.keys(ASSET_MEMBERS).map(member => [member, LOAD_FAMILIES.length]));
		gaps.push(...rowGaps("CJS-LITERAL-ASSET", expected));
		expect(gaps, "every target, interpretation, control and row, under default reload and reload: false").toEqual([]);
	});

	for (const [memberName, member] of Object.entries(ASSET_MEMBERS))
		for (const family of LOAD_FAMILIES)
			familyRow(
				"CJS-LITERAL-ASSET",
				memberName,
				`CJS-LITERAL-ASSET.${memberName}/${family} ${member.title}`,
				() => literalAssetCase(memberName, member, family),
				member.kind === "decoy" ? 2 * STAGED_CHILD_TIMEOUT_MS : undefined,
			);
});

const ERASED_BASES = ["own", "foreign"] as const;
const ERASED_MODES = ["default", "memo"] as const;
const ERASED_ORDERS = ["T-first", "entry-first"] as const;

/** A control whose acquisition must stay native beside a second load that holds another record of b.ts. */
async function erasedControlCase(
	member: string,
	form: ErasedForm,
	acquisition: (form: ErasedForm, opaque: string) => string,
): Promise<void> {
	const id = `TS-ERASED-PROVENANCE.${member}`;
	const root = await writePackage({
		"package.json": pkg(id),
		"b.ts": source(id, "B"),
		"t.ts": heldCode(id, "T", 'import * as b from "./b.ts";export {b};', "b"),
	});
	// The host's own require, which no graph rewrite binds, gives a replacement value an opaque node:module.
	state(id).observations.push(hostRequire);
	await Bun.write(
		path.join(root, "e.ts"),
		`import * as b from "./b.ts";export {b};${acquisition(form, `${ref(id)}.observations[0]`)}export function read(){return r(["./b","ts"].join("."));}`,
	);
	const e = await load(path.join(root, "e.ts"));
	const t = await held(id, "T", path.join(root, "t.ts"));
	try {
		const before = events(id, "B").length;
		const native = record(hostRequire(path.join(root, "b.ts")));
		const read = record(call(e, "read"));
		expect(read.obj, `${id}: the acquisition stays native, as the host's own reach of b.ts`).toBe(native.obj);
		expect(read.obj, `${id}: the acquisition does not take the load's record`).not.toBe(record(e.b).obj);
		expect(events(id, "B"), `${id}: no reach evaluates b.ts again`).toHaveLength(before);
	} finally {
		t.release();
		await t.settled;
	}
}

// TS-ERASED-PROVENANCE. Each erased TypeScript form wraps process, globalThis, the getBuiltinModule getter or
// the require that acquires node:module, directly, twice or in a once-assigned alias. Each row is an
// owned-acquisition case: a second load holds another record of b.ts, so that a createRequire that loses its
// load's provenance reaches that record, not this load's; an outside file stays native from an own and a
// foreign base; and `unrelated`, node:path through the same wrapped source, stays the host's builtin.
describe("erased TypeScript provenance", () => {
	it("TS-ERASED-PROVENANCE inventories every erased form, position and control", () => {
		const covered = new Set<string>(ERASED_FORMS);
		for (const position of Object.values(ERASED_POSITIONS)) for (const item of position.covers) covered.add(item);
		for (const control of Object.values(ERASED_CONTROLS)) for (const item of control.covers) covered.add(item);
		const structural: Record<string, boolean> = {
			"two load contexts with different known targets":
				ERASED_ORDERS.includes("T-first") && ERASED_ORDERS.includes("entry-first"),
			"foreign native target control": ERASED_BASES.includes("own") && ERASED_BASES.includes("foreign"),
			"unrelated builtin control": Object.values(ERASED_POSITIONS).every(position =>
				ERASED_FORMS.every(form => position.acquisition(form).includes("export const unrelated=")),
			),
		};
		for (const [item, holds] of Object.entries(structural)) if (holds) covered.add(item);
		const gaps = ERASED_PLAN.filter(item => !covered.has(item)).map(item => `no row covers ${item}`);
		const expected: Record<string, number> = {};
		for (const form of ERASED_FORMS) {
			for (const position of Object.keys(ERASED_POSITIONS))
				expected[`${form}.${position}`] = ERASED_BASES.length * ERASED_MODES.length * ERASED_ORDERS.length;
			for (const control of Object.keys(ERASED_CONTROLS)) expected[`${control}.${form}`] = 1;
		}
		gaps.push(...rowGaps("TS-ERASED-PROVENANCE", expected));
		expect(gaps, "every form, position, control and row").toEqual([]);
	});

	for (const form of ERASED_FORMS)
		for (const [positionName, position] of Object.entries(ERASED_POSITIONS))
			for (const base of ERASED_BASES)
				for (const mode of ERASED_MODES)
					for (const order of ERASED_ORDERS) {
						const member = `${form}.${positionName}`;
						familyRow(
							"TS-ERASED-PROVENANCE",
							member,
							`TS-ERASED-PROVENANCE.${member}/${base}/${mode}/${order} an erased ${form} wrapper ${position.title} keeps the load's provenance beside a second load that knows another target`,
							async () => {
								// The AC14 acquisition shape: the acquisition exports `unrelated`, which the case
								// requires to be the host's node:path.
								await acquisitionCase(
									`TS-ERASED-PROVENANCE.${member}.${base}.${mode}.${order}`,
									position.acquisition(form),
									{ id: "AC14", moduleName: "node:module", base, mode, order, resultForm: "stored" },
								);
							},
						);
					}
	for (const form of ERASED_FORMS)
		for (const [controlName, control] of Object.entries(ERASED_CONTROLS)) {
			const member = `${controlName}.${form}`;
			familyRow(
				"TS-ERASED-PROVENANCE",
				member,
				`TS-ERASED-PROVENANCE.${member} ${control.title} with an erased ${form} wrapper`,
				() => erasedControlCase(member, form, control.acquisition),
			);
		}
});

// MANIFEST-DUPKEY. A manifest that spells one key twice in an object, read by the loader for its own resolution
// and kind decisions, and by Bun when it loads the same files. Each row is a witness: the load's outcome and
// facts against the native twin's, the same files imported in an isolated child with no Bun plugin.
describe("repeated manifest keys", () => {
	it("MANIFEST-DUPKEY inventories every repeated manifest key", () => {
		const gaps: string[] = [];
		for (const key of MANIFEST_KEYS)
			if (!Object.values(MANIFEST_MEMBERS).some(member => member.key === key)) gaps.push(`no member repeats ${key}`);
		for (const [name, member] of Object.entries(MANIFEST_MEMBERS)) {
			const text = member.files(name, `${LOG}.MANIFEST-DUPKEY.inventory`)[member.manifestPath];
			const spelled = text.split(`${JSON.stringify(member.repeated)}:`).length - 1;
			if (spelled !== 2) gaps.push(`${name}: ${member.manifestPath} spells ${member.repeated} ${spelled} times`);
			const parsed = record(JSON.parse(text));
			const holder = member.key === "imports" ? record(parsed.imports) : parsed;
			if (!Bun.deepEquals(holder[member.repeated], member.lastValue))
				gaps.push(`${name}: the last spelling of ${member.repeated} is not the member's last value`);
		}
		gaps.push(
			...rowGaps(
				"MANIFEST-DUPKEY",
				Object.fromEntries(Object.keys(MANIFEST_MEMBERS).map(member => [member, LOAD_FAMILIES.length])),
			),
		);
		expect(gaps, "every repeated key, its raw manifest and its rows").toEqual([]);
	});

	for (const [memberName, member] of Object.entries(MANIFEST_MEMBERS))
		for (const family of LOAD_FAMILIES)
			familyRow(
				"MANIFEST-DUPKEY",
				memberName,
				`MANIFEST-DUPKEY.${memberName}/${family} ${member.title}`,
				async () => {
					const id = `MANIFEST-DUPKEY.${memberName}.${family}`;
					const nativeId = `${id}.native`;
					state(id);
					const nativeRoot = await writePackage(member.files(nativeId, `${LOG}.${nativeId}`));
					const native = await nativeChildImport(nativeRoot, "e.mjs", nativeId);
					const root = await writePackage(member.files(id, `${LOG}.${id}`));
					const loaded = await outcome(() =>
						load(path.join(root, "e.mjs"), family === "mtime" ? "default" : "memo"),
					);
					const nativeSide = { outcome: failureCategory(native), facts: loggedFacts(nativeId, "facts") };
					const loaderSide = { outcome: failureCategory(loaded), facts: loggedFacts(id, "facts") };
					console.info(
						JSON.stringify({
							case: id,
							bun: Bun.version,
							witness: member.key,
							native: nativeSide,
							loader: loaderSide,
						}),
					);
					expect(nativeSide.facts, `${id}: setup: the native fixture logs its facts once`).toHaveLength(1);
					expect(loaderSide, `${id}: the load reads the repeated key as native does`).toEqual(nativeSide);
				},
			);
});

/** One call's outcome in the shape both sides of a retry row record it. */
interface RetryAttempt {
	readonly ok: boolean;
	readonly name?: string;
	readonly code?: unknown;
	readonly causeName?: string;
}

function retryAttempt(result: { ok: boolean; error?: unknown }): RetryAttempt {
	if (result.ok) return { ok: true };
	const read = (target: unknown, key: string): unknown =>
		typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined;
	return {
		ok: false,
		name: String(read(result.error, "name") ?? typeof result.error),
		code: read(result.error, "code") ?? null,
		causeName: String(read(read(result.error, "cause"), "name") ?? ""),
	};
}

/**
 * What a retry row compares: each call's outcome, the first call's category where Bun fails it (else the repeat meets
 * the loader's refusal again, which `loader` gives as its reference), the repeat's error identity and the evaluations.
 */
function retryComparable(facts: Mod, firstCategory: boolean, loader?: Mod): Mod {
	const category = (attempt: unknown): Mod => {
		const value = record(attempt);
		return value.ok === true
			? { ok: true }
			: failureCategory({
					ok: false,
					error: { name: value.name, code: value.code, cause: { name: value.causeName } },
				});
	};
	return {
		first: firstCategory ? category(facts.first) : { ok: record(facts.first).ok },
		second: category(loader && !firstCategory ? loader.first : facts.second),
		sameError: facts.sameError,
		evaluations: facts.evaluations,
	};
}

async function applyRepair(root: string, step: RepairStep): Promise<void> {
	if (step.op === "write") {
		await Bun.write(path.join(root, step.file), step.text);
		return;
	}
	await fs.promises.unlink(path.join(root, step.link));
	await fs.promises.symlink(path.join(root, step.target), path.join(root, step.link), "dir");
}

/** The native driver of a retry member: the first call, the repair, the repeat, and their facts under `retry`. */
function retryDriver(member: RetryMember, logKey: string): string {
	const repairs = member
		.repair(logKey)
		.map(step =>
			step.op === "write"
				? `fs.writeFileSync(path.join(root, ${JSON.stringify(step.file)}), ${JSON.stringify(step.text)});`
				: `fs.unlinkSync(path.join(root, ${JSON.stringify(step.link)}));\nfs.symlinkSync(path.join(root, ${JSON.stringify(step.target)}), path.join(root, ${JSON.stringify(step.link)}), "dir");`,
		);
	return [
		'import * as fs from "node:fs";',
		'import * as path from "node:path";',
		'import * as url from "node:url";',
		"const root = import.meta.dir;",
		`const log = ${logOf(logKey)};`,
		`const target = url.pathToFileURL(path.join(root, ${JSON.stringify(member.entry)})).href;`,
		'const field = (value, key) => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);',
		"// The entry's URL is built at run time: the native reach under test.",
		"const attempt = async () => {",
		"\ttry {",
		"\t\tawait import(target);",
		"\t\treturn { ok: true };",
		"\t} catch (error) {",
		'\t\treturn { ok: false, error, name: String(field(error, "name") ?? typeof error), code: field(error, "code") ?? null, causeName: String(field(field(error, "cause"), "name") ?? "") };',
		"\t}",
		"};",
		"const first = await attempt();",
		...repairs,
		"const second = await attempt();",
		"const shown = ({ ok, name, code, causeName }) => ({ ok, name, code, causeName });",
		'log.events.push({ file: "retry", phase: "complete", facts: { first: shown(first), second: shown(second), sameError: !first.ok && !second.ok && first.error === second.error, evaluations: log.events.filter(item => item.file === "E").length } });',
		"",
	].join("\n");
}

async function entryRetryCase(memberName: string, member: RetryMember): Promise<void> {
	const id = `ENTRY-RETRY.${memberName}`;
	const nativeId = `${id}.native`;
	const fixture = async (name: string, extra: Record<string, string>): Promise<string> => {
		const root = await writePackage({ "package.json": pkg(name), ...member.files(`${LOG}.${name}`), ...extra });
		for (const [link, target] of Object.entries(member.links ?? {}))
			await fs.promises.symlink(path.join(root, target), path.join(root, link), "dir");
		return root;
	};
	state(id);
	const nativeRoot = await fixture(nativeId, { "drive.mjs": retryDriver(member, `${LOG}.${nativeId}`) });
	const native = await nativeChildImport(nativeRoot, "drive.mjs", nativeId);
	expect(native.ok, `${id}: setup: the native driver completes both calls`).toBe(true);
	const [nativeFacts] = loggedFacts(nativeId, "retry");
	assert(isRecord(nativeFacts), `${id}: setup: the native driver logs both calls`);
	expect(record(nativeFacts.first).ok, `${id}: setup: native's first call fails`).toBe(false);
	const keyOnly = "export const key = import.meta.url;\n";
	const root = await fixture(id, { "rank-before.mjs": keyOnly, "rank-after.mjs": keyOnly });
	const entry = path.join(root, member.entry);
	const { facts: loaderFacts, firstCallRanks } = await (async () => {
		// Frozen time makes each new rank the last plus one, so the loads around the first call show whether it took one.
		const clock = spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			const before = await load(path.join(root, "rank-before.mjs"), "memo");
			const first = await outcome(() => load(entry, "memo"));
			const after = await load(path.join(root, "rank-after.mjs"), "memo");
			for (const step of member.repair(`${LOG}.${id}`)) await applyRepair(root, step);
			const second = await outcome(() => load(entry, "memo"));
			return {
				facts: {
					first: retryAttempt(first),
					second: retryAttempt(second),
					sameError: !first.ok && !second.ok && first.error === second.error,
					evaluations: events(id, "E").length,
				},
				firstCallRanks: Number(rank(String(after.key))) - Number(rank(String(before.key))) - 1,
			};
		} finally {
			clock.mockRestore();
		}
	})();
	console.info(
		JSON.stringify({
			case: id,
			bun: Bun.version,
			witness: member.stage,
			native: nativeFacts,
			loader: loaderFacts,
			firstCallRanks,
		}),
	);
	expect(
		retryComparable(loaderFacts, member.nativeFirstFailure),
		`${id}: both calls, error identity and evaluations are native's, but a loader refusal's repeat is that refusal`,
	).toEqual(retryComparable(nativeFacts, member.nativeFirstFailure, loaderFacts));
}

// ENTRY-RETRY. A `reload: false` call of an entry that fails, then a repair of its files and a repeat of the
// call, separately for a failure before the call's rank, in its preparation, at its import and in its body.
// Each row is a witness: the two calls against the same two native imports with the same repair between them,
// in an isolated child with no Bun plugin. The ranks that the first call takes are logged beside them.
describe("reload: false entry retry", () => {
	it("ENTRY-RETRY inventories every failure stage", () => {
		const gaps: string[] = [];
		for (const stage of RETRY_STAGES)
			if (!Object.values(RETRY_MEMBERS).some(member => member.stage === stage))
				gaps.push(`no member fails at ${stage}`);
		for (const [name, member] of Object.entries(RETRY_MEMBERS))
			if (member.repair(`${LOG}.ENTRY-RETRY.inventory`).length === 0)
				gaps.push(`${name}: no repair between its calls`);
		gaps.push(...rowGaps("ENTRY-RETRY", Object.fromEntries(Object.keys(RETRY_MEMBERS).map(member => [member, 1]))));
		expect(gaps, "every failure stage, its repair and its row").toEqual([]);
	});

	for (const [memberName, member] of Object.entries(RETRY_MEMBERS))
		familyRow("ENTRY-RETRY", memberName, `ENTRY-RETRY.${memberName} ${member.title}`, () =>
			entryRetryCase(memberName, member),
		);
});
