/**
 * Ownership child of `legacy-pi-metadata-require-probe.test.ts`.
 *
 * The test writes a runner that imports this module and nothing else. This module imports
 * Node builtins and the helpers of `legacy-pi-metadata-child.ts`, which import Node builtins
 * only, so the native child loads no production code. A child first compares the
 * environment-name set it was spawned with against {@link METADATA_ENV_NAMES}. Only then does
 * the production-loader child import `loadLegacyPiModule` from
 * {@link OwnershipSpec.loaderPath}. The child loads one entry, reads the subject's metadata,
 * calls its `require` on a file of the load's graph and on a file outside it, and prints one
 * JSON record after {@link OWNERSHIP_MARKER}. Each fixture file that a call can evaluate
 * appends its name to {@link EVALUATION_LOG} when it is evaluated, so the record counts
 * evaluations outside every module cache. The child decides nothing.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
	acquisitionApi,
	type ChildSide,
	describeError,
	describeValue,
	type EntryMode,
	type Json,
	type JsonObject,
	type KeyFamily,
	type LoadLegacyPiModule,
	METADATA_ENV_NAMES,
	type ModuleKind,
	type Outcome,
	outcome,
} from "./legacy-pi-metadata-child";

export const OWNERSHIP_MARKER = "<<omp-metadata-require-ownership>>";
/** The file, in the fixture root, that each evaluation of a logging fixture file appends a line to. */
export const EVALUATION_LOG = "evaluations.log";
/** A file of the load's graph: the subject and the entry reach it statically. */
export const GRAPH_TARGET = "./dep.cjs";
/** A file outside the load's graph: no graph file names it. */
export const OUTSIDE_TARGET = "./outside.cjs";

/** `loaderPath` is the loader module the loader child imports after its environment check; null natively. */
export type OwnershipSpec = {
	side: ChildSide;
	cell: string;
	executable: string;
	loaderPath: string | null;
	kind: ModuleKind;
	entryMode: EntryMode;
	keyFamily: KeyFamily;
	root: string;
	entryPath: string;
	subjectPath: string;
};

const hostRequire = createRequire(import.meta.url);
// A native runtime boundary: the fixture entry, and the loader child's loader module, are chosen at run time.
const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;

function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

function read(target: unknown, key: PropertyKey): unknown {
	return isObjectLike(target) ? Reflect.get(target, key) : undefined;
}

/** The outcome of `run`, and the value it settled with. */
async function settle(run: () => Promise<unknown>): Promise<{ outcome: Outcome; value: unknown }> {
	try {
		return { outcome: { ok: true, value: null }, value: await run() };
	} catch (error) {
		return { outcome: { ok: false, error: describeError(error) }, value: undefined };
	}
}

/** Root-relative text, with the rank of a record key written `<rank>`. */
function normalized(text: string, root: string): string {
	return text.replaceAll(root, "<root>").replace(/\?(mtime|omp-context)=\d+/g, "?$1=<rank>");
}

/** How often the fixture file `label` has been evaluated in the fixture root. */
function evaluations(root: string, label: string): number {
	let log: string;
	try {
		log = fs.readFileSync(path.join(root, EVALUATION_LOG), "utf8");
	} catch {
		return 0;
	}
	return log.split("\n").filter(line => line === label).length;
}

/** The require-cache keys of `file`, and those of them whose record's exports are `value`. */
function cacheRecords(file: string, value: unknown, root: string): Json {
	const cache = hostRequire.cache;
	const keys = Object.keys(cache)
		.filter(key => key === file || key.startsWith(`${file}?`))
		.sort();
	const holding = keys.filter(key => isObjectLike(value) && cache[key]?.exports === value);
	return { keys: keys.map(key => normalized(key, root)), holdingReturned: holding.map(key => normalized(key, root)) };
}

/** What one call of the metadata's `require` returned, and what that call evaluated. */
function targetCall(
	spec: OwnershipSpec,
	metaRequire: unknown,
	meta: object,
	specifier: string,
	label: string,
	compare: (returned: unknown) => JsonObject,
): JsonObject {
	const file = path.join(spec.root, specifier);
	const evaluationsBefore = evaluations(spec.root, label);
	let returned: unknown;
	const call = outcome(() => {
		if (typeof metaRequire !== "function") throw new TypeError("meta.require is not a function");
		returned = Reflect.apply(metaRequire, meta, [specifier]);
		return describeValue(returned, 1);
	});
	const evaluationsAfterCall = evaluations(spec.root, label);
	const facts: JsonObject = call.ok ? compare(returned) : {};
	return {
		specifier,
		call,
		...facts,
		cacheRecords: outcome(() => cacheRecords(file, returned, spec.root)),
		evaluationsBefore,
		evaluationsAfterCall,
		evaluationsAtEnd: evaluations(spec.root, label),
	};
}

function functionFacts(value: unknown): Json {
	if (typeof value !== "function") return describeValue(value, 0);
	return { ...(describeValue(value, 0) as JsonObject), ownKeys: outcome(() => Reflect.ownKeys(value).map(String)) };
}

async function observeOwnership(spec: OwnershipSpec, loader: LoadLegacyPiModule | null): Promise<JsonObject> {
	const loaded = await settle(() =>
		loader
			? loader(spec.entryPath, spec.keyFamily === "omp-context" ? { reload: false } : {})
			: nativeImport(spec.entryPath),
	);
	const record: JsonObject = {
		load: loaded.outcome,
		acquisition: { api: acquisitionApi(spec.side, spec.keyFamily), reach: spec.entryMode },
		metadata: { present: false, type: "not loaded" },
	};
	if (!loaded.outcome.ok) return record;
	// A CommonJS entry's namespace holds `module.exports` as its default.
	const entryExports = spec.entryMode === "require" ? read(loaded.value, "default") : loaded.value;
	const subject = read(entryExports, "subject");
	// The load's own reach of the graph file: the entry's import, or its require.
	const entryReach = read(entryExports, "dep");
	const meta = read(subject, "meta");
	record.metadata = { present: isObjectLike(meta), type: meta === null ? "null" : typeof meta };
	if (!isObjectLike(meta)) return record;
	// The CommonJS wrapper's `require`, which the subject exported through `arguments`; an ES subject has none.
	const wrapperRequire = spec.kind === "cjs" ? read(read(subject, "ompWrapper"), 1) : undefined;
	const metaRequire: unknown = Reflect.get(meta, "require");
	record.metaRequire = {
		facts: functionFacts(metaRequire),
		isWrapperRequire: spec.kind === "cjs" ? metaRequire === wrapperRequire : null,
		hasNativeRequirePrototype: outcome(
			() => isObjectLike(metaRequire) && Object.getPrototypeOf(metaRequire) === Object.getPrototypeOf(hostRequire),
		),
	};
	record.graphTarget = targetCall(spec, metaRequire, meta, GRAPH_TARGET, "dep", returned => ({
		isWrapperRequireResult:
			spec.kind === "cjs"
				? outcome(() => {
						if (typeof wrapperRequire !== "function") throw new TypeError("the wrapper passed no require");
						return Reflect.apply(wrapperRequire, undefined, [GRAPH_TARGET]) === returned;
					})
				: null,
		isSubjectDependency: returned === read(subject, "dep"),
		isEntryReach: returned === entryReach,
	}));
	record.outsideTarget = targetCall(spec, metaRequire, meta, OUTSIDE_TARGET, "outside", returned => ({
		isNativeRequireResult: outcome(() => createRequire(spec.subjectPath)(OUTSIDE_TARGET) === returned),
	}));
	const member = (key: string): unknown => read(metaRequire, key);
	const resolve = member("resolve");
	const resolved = (specifier: string): Outcome =>
		outcome(() => {
			if (typeof resolve !== "function") return null;
			return normalized(String(Reflect.apply(resolve, metaRequire, [specifier])), spec.root);
		});
	record.resolve = {
		facts: functionFacts(resolve),
		own: outcome(() => isObjectLike(metaRequire) && Object.hasOwn(metaRequire, "resolve")),
		graphTarget: resolved(GRAPH_TARGET),
		outsideTarget: resolved(OUTSIDE_TARGET),
	};
	record.cache = {
		type: outcome(() => typeof member("cache")),
		own: outcome(() => isObjectLike(metaRequire) && Object.hasOwn(metaRequire, "cache")),
		isNativeCache: outcome(() => member("cache") === hostRequire.cache),
	};
	record.main = {
		value: outcome(() => describeValue(member("main"), 0)),
		own: outcome(() => isObjectLike(metaRequire) && Object.hasOwn(metaRequire, "main")),
		isNativeMain: outcome(() => member("main") === hostRequire.main),
	};
	record.name = outcome(() => (typeof metaRequire === "function" ? metaRequire.name : null));
	return record;
}

/** Names only: an unexpected or missing name is failed setup, and no value is read or printed. */
function checkEnvironmentNames(): JsonObject {
	const allowed: readonly string[] = METADATA_ENV_NAMES;
	const present = Object.keys(process.env);
	const unexpected = present.filter(name => !allowed.includes(name)).sort();
	const missing = METADATA_ENV_NAMES.filter(name => !present.includes(name)).sort();
	return unexpected.length > 0 || missing.length > 0
		? { ok: false, reason: "environment-names", unexpected, missing }
		: { ok: true };
}

/**
 * The environment check runs before any loader module is imported, so it reads the names
 * the child was spawned with, not names a loader module writes into `process.env` later.
 */
export async function runOwnershipChild(spec: OwnershipSpec): Promise<void> {
	let setup = checkEnvironmentNames();
	let loader: LoadLegacyPiModule | null = null;
	if (setup.ok === true && spec.side === "native" && spec.loaderPath !== null) {
		setup = { ok: false, reason: "entry-api", unexpected: [], missing: [] };
	}
	if (setup.ok === true && spec.side === "loader") {
		const imported = await settle(async () => {
			if (spec.loaderPath === null) throw new Error("the loader child has no loader path");
			return nativeImport(spec.loaderPath);
		});
		const entry = read(imported.value, "loadLegacyPiModule");
		if (typeof entry === "function") {
			loader = entry as LoadLegacyPiModule;
		} else {
			const cause = imported.outcome.ok
				? "the module exports no loadLegacyPiModule"
				: `${imported.outcome.error.name}: ${imported.outcome.error.message}`;
			setup = { ok: false, reason: `loader-import (${cause})`, unexpected: [], missing: [] };
		}
	}
	const record = {
		side: spec.side,
		cell: spec.cell,
		setup,
		bun: { version: Bun.version, revision: Bun.revision, sameExecutable: process.execPath === spec.executable },
		ownership: setup.ok === true ? await observeOwnership(spec, loader) : null,
	};
	console.log(`${OWNERSHIP_MARKER}${JSON.stringify(record)}`);
}
