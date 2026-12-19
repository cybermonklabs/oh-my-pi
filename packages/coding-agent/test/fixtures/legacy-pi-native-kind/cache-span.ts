/**
 * CACHE-SPAN fixtures for `legacy-pi-native-kind.test.ts` and its fresh child `parse-cache-probe.ts`.
 *
 * Each family of edit spans that the loader stores in its cached source analysis has one extension
 * here, whose subject file populates that family and whose entry exports a `result` computed through
 * the code that the family's edits rewrite. A plant changes the subject's stored analysis: the test
 * applies it to the JSON of the subject's SQLite row, the probe to the analysis object that the
 * loader holds in memory for the subject's cache key. Both sides use the same functions, so a row's
 * corruption is the same bytes of analysis at either admission.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Json } from "./child";

export type Admission = "sqlite" | "memory";
export const ADMISSIONS: readonly Admission[] = ["sqlite", "memory"];

export type SpanCorruption =
	| "negative"
	| "reversed"
	| "fractional"
	| "non-finite"
	| "outside the source"
	| "inconsistent nesting";
export const SPAN_CORRUPTIONS: readonly SpanCorruption[] = [
	"negative",
	"reversed",
	"fractional",
	"non-finite",
	"outside the source",
	"inconsistent nesting",
];

export type JsxCommentsCorruption =
	| "not an array"
	| "a member that is not a string"
	| "an entry without @jsx"
	| "an entry absent from the source";
export const JSX_COMMENTS_CORRUPTIONS: readonly JsxCommentsCorruption[] = [
	"not an array",
	"a member that is not a string",
	"an entry without @jsx",
	"an entry absent from the source",
];

/** What a row does to the subject's stored analysis before the admission it tests. */
export type SpanPlant =
	| { readonly kind: "none"; readonly family: string }
	| {
			readonly kind: "span";
			readonly family: string;
			/** Null for a nesting corruption, which breaks the family's spans against each other. */
			readonly target: string | null;
			readonly corruption: SpanCorruption;
	  }
	| { readonly kind: "jsx"; readonly corruption: JsxCommentsCorruption }
	| { readonly kind: "zero-length" };

/**
 * One extension of a plan: its entry, the subject file whose analysis a plant changes, and, in
 * `memory` mode, the plant.
 */
export interface ProbeCase {
	readonly id: string;
	readonly entry: string;
	readonly subject: string;
	readonly plant?: SpanPlant;
}

/**
 * `loads`: load every entry once, in order. `memory`: load every entry, plant into the subject's
 * analysis in the loader's memory, and load the entry again.
 */
export interface ProbePlan {
	readonly mode: "loads" | "memory";
	readonly cases: readonly ProbeCase[];
}

/** A load of one entry: its `result` or its error, and whether the parser read the subject's source during it. */
export interface LoadObservation {
	readonly result?: Json;
	readonly error?: string;
	readonly parsedSubject: boolean;
}

export interface MemoryObservation {
	/** The first load, which parses the subject cold and puts its analysis into memory. */
	readonly first: LoadObservation;
	/** The loader put an analysis for the subject's cache key into memory during the first load. */
	readonly captured: boolean;
	/** That analysis populated what the plant needs, and the plant was applied to it. */
	readonly populated: boolean;
	readonly second: LoadObservation;
	/** The loader put another analysis object for the subject's cache key into memory during the second load. */
	readonly replaced: boolean;
}

/** One extension's files, by path relative to its directory, with its subject and a cold parse's `result`. */
export interface CaseFixture {
	readonly files: Readonly<Record<string, string>>;
	readonly subject: string;
	readonly result: string;
}

type Stored = Record<string, unknown>;

/** A stored span family: its fixture, its spans by target label, and its nesting corruption. */
export interface SpanFamily extends CaseFixture {
	readonly name: string;
	/** A family whose stored value is one offset (`at`) instead of a span. */
	readonly offset?: true;
	/** Each corruptible span of the family in the subject's analysis, by label. */
	readonly targets: Readonly<Record<string, (stored: Stored) => Stored | undefined>>;
	/** The change that breaks the family's nesting, or undefined when the analysis lacks what it needs. */
	readonly nesting?: (stored: Stored, length: number) => (() => void) | undefined;
}

const PACKAGE = '{"name":"cache-span"}\n';
const DEP_ESM = "export const value = 42;\n";
const DEP_CJS = "module.exports = { value: 42 };\n";

function esFixture(subject: string, result: string, files: Readonly<Record<string, string>> = {}): CaseFixture {
	return {
		files: {
			"package.json": PACKAGE,
			"entry.mjs": 'export { result } from "./subject.mjs";\n',
			"subject.mjs": subject,
			...files,
		},
		subject: "subject.mjs",
		result,
	};
}

function commonJsFixture(subject: string, result: string, files: Readonly<Record<string, string>> = {}): CaseFixture {
	return {
		files: {
			"package.json": PACKAGE,
			"entry.mjs": 'import subject from "./subject.cjs";\nexport const result = subject.result;\n',
			"subject.cjs": subject,
			...files,
		},
		subject: "subject.cjs",
		result,
	};
}

function records(stored: Stored, key: string): Stored[] {
	const value = stored[key];
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** A span as the producer writes it: safe integers, not empty, inside the source. */
function isProducedSpan(value: Stored | undefined, length: number): value is Stored & { start: number; end: number } {
	return (
		value !== undefined &&
		Number.isSafeInteger(value.start) &&
		Number.isSafeInteger(value.end) &&
		(value.start as number) >= 0 &&
		(value.start as number) < (value.end as number) &&
		(value.end as number) <= length
	);
}

/** An offset as the producer writes it: a safe integer inside the source, before its end. */
function isProducedOffset(value: Stored | undefined, length: number): value is Stored & { at: number } {
	return (
		value !== undefined &&
		Number.isSafeInteger(value.at) &&
		(value.at as number) >= 0 &&
		(value.at as number) < length
	);
}

/**
 * A copy of `span` moved one unit right, added to `list`: the two spans then overlap without either
 * holding the other, which no producer writes, while each alone is a valid span inside the source.
 */
function crossingTwin(list: unknown, span: Stored | undefined, length: number): (() => void) | undefined {
	if (!Array.isArray(list) || !isProducedSpan(span, length) || span.end + 1 > length) return undefined;
	return () => {
		list.push({ ...span, start: span.start + 1, end: span.end + 1 });
	};
}

/** `inner`, which the producer writes inside `outer`, made to end one unit past the end of `outer`. */
function leavingSpan(outer: Stored | undefined, inner: Stored | undefined, length: number): (() => void) | undefined {
	if (!isProducedSpan(outer, length) || !isProducedSpan(inner, length) || outer.end + 1 > length) return undefined;
	return () => {
		inner.end = outer.end + 1;
	};
}

const firstOf = (key: string) => (stored: Stored) => records(stored, key)[0];

const referenceTo = (specifier: string) => (stored: Stored) =>
	records(stored, "references").find(
		reference => reference.specifier === specifier && reference.runtimeImport === undefined,
	);

/** A record field of `stored` by name, or undefined. */
function recordField(stored: Stored | undefined, key: string): Stored | undefined {
	const value = stored?.[key];
	return isRecord(value) ? value : undefined;
}

const runtimeImportPart = (part: "call" | "options") => (stored: Stored) => {
	const reference = records(stored, "references").find(entry => isRecord(entry.runtimeImport));
	return recordField(recordField(reference, "runtimeImport"), part);
};

const computedImportPart = (part: "call" | "source" | "options") => (stored: Stored) =>
	recordField(firstOf("computedImports")(stored), part);

const wrapperOf = (stored: Stored) => recordField(recordField(stored, "kindFacts"), "commonJsWrapper");

/** The array family `key`, whose first entry is the target, nested wrong by a crossing twin of that entry. */
function arrayFamily(
	name: string,
	key: string,
	fixture: CaseFixture,
): Pick<SpanFamily, "name" | "targets" | "nesting"> & CaseFixture {
	return {
		name,
		...fixture,
		targets: { span: firstOf(key) },
		nesting: (stored, length) => crossingTwin(stored[key], firstOf(key)(stored), length),
	};
}

/**
 * The eleven span families of the stored analysis at analysis revision 11, in the plan's order. The
 * test appends a line comment naming the case to each subject, so that each case's subject has its
 * own bytes and cache key while its spans stay where the fixture puts them.
 */
export const SPAN_FAMILIES: readonly SpanFamily[] = [
	{
		name: "references[].start/end",
		...esFixture(
			`import { value } from "./dep.mjs";\nexport const result = \`references:\${value}\`;\n`,
			"references:42",
			{ "dep.mjs": DEP_ESM },
		),
		targets: { span: referenceTo("./dep.mjs") },
		nesting: (stored, length) => crossingTwin(stored.references, referenceTo("./dep.mjs")(stored), length),
	},
	{
		name: "references[].runtimeImport.call/options",
		...esFixture(
			`const options = {};\nconst dep = await import("./dep.mjs", options);\nexport const result = \`runtime-import:\${dep.value}\`;\n`,
			"runtime-import:42",
			{ "dep.mjs": DEP_ESM },
		),
		targets: { call: runtimeImportPart("call"), options: runtimeImportPart("options") },
		// The options argument leaves its call.
		nesting: (stored, length) =>
			leavingSpan(runtimeImportPart("call")(stored), runtimeImportPart("options")(stored), length),
	},
	arrayFamily(
		"createRequireCallees[]",
		"createRequireCallees",
		esFixture(
			`import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const result = \`create-require-callee:\${load("./dep.cjs").value}\`;\n`,
			"create-require-callee:42",
			{ "dep.cjs": DEP_CJS },
		),
	),
	arrayFamily(
		"factoryValues[]",
		"factoryValues",
		esFixture(
			`import { createRequire } from "node:module";\nconst make = factory => factory(import.meta.url);\nexport const result = \`factory-value:\${make(createRequire)("./dep.cjs").value}\`;\n`,
			"factory-value:42",
			{ "dep.cjs": DEP_CJS },
		),
	),
	arrayFamily(
		"builtinGetterCalls[]",
		"builtinGetterCalls",
		esFixture(
			`const builtin = process.getBuiltinModule("node:path");\nexport const result = \`builtin-getter-call:\${builtin.basename("/cache-span/value.txt")}\`;\n`,
			"builtin-getter-call:value.txt",
		),
	),
	arrayFamily(
		"importMetaRequires[]",
		"importMetaRequires",
		esFixture(
			`const load = import.meta.require;\nexport const result = \`import-meta-require:\${load("./dep.cjs").value}\`;\n`,
			"import-meta-require:42",
			{ "dep.cjs": DEP_CJS },
		),
	),
	{
		name: "computedImports[].call/source/options",
		...esFixture(
			`const name = "./dep.mjs";\nconst options = {};\nconst dep = await import(name, options);\nexport const result = \`computed-import:\${dep.value}\`;\n`,
			"computed-import:42",
			{ "dep.mjs": DEP_ESM },
		),
		targets: {
			call: computedImportPart("call"),
			source: computedImportPart("source"),
			options: computedImportPart("options"),
		},
		// The source argument leaves its call.
		nesting: (stored, length) =>
			leavingSpan(computedImportPart("call")(stored), computedImportPart("source")(stored), length),
	},
	arrayFamily(
		"importedCalls[].start/end",
		"importedCalls",
		esFixture(
			`import { load } from "./lib.mjs";\nexport const result = \`imported-call:\${load("./dep.cjs").value}\`;\n`,
			"imported-call:42",
			{
				"lib.mjs":
					'import { createRequire } from "node:module";\nexport const load = createRequire(import.meta.url);\n',
				"dep.cjs": DEP_CJS,
			},
		),
	),
	arrayFamily(
		"commonJsMetaSpans[]",
		"commonJsMetaSpans",
		commonJsFixture(
			`module.exports = { result: \`common-js-meta-span:\${typeof import.meta.url}\` };\n`,
			"common-js-meta-span:string",
		),
	),
	{
		name: "kindFacts.commonJsWrapper",
		...commonJsFixture(
			'// @bun @bun-cjs\n(function(exports, require, module, __filename, __dirname) {module.exports = { result: "common-js-wrapper:" + typeof module, later: () => import("./dep.mjs") };})\n',
			"common-js-wrapper:object",
			{ "dep.mjs": DEP_ESM },
		),
		targets: { span: wrapperOf },
		// The wrapper ends inside the literal of the import() that its body holds.
		nesting: (stored, length) => {
			const wrapper = wrapperOf(stored);
			const literal = referenceTo("./dep.mjs")(stored);
			if (!isProducedSpan(wrapper, length) || !isProducedSpan(literal, length)) return undefined;
			if (literal.start <= wrapper.start || literal.end > wrapper.end) return undefined;
			return () => {
				wrapper.end = literal.start + 1;
			};
		},
	},
	{
		name: "parserDiagnostics[].at",
		...commonJsFixture(
			'module.exports = { result: "parser-diagnostic:returned" };\nreturn;\n',
			"parser-diagnostic:returned",
		),
		offset: true,
		targets: { at: firstOf("parserDiagnostics") },
	},
];

/** The comments of the jsxComments subject that contain `@jsx`, in source order, and one that does not. */
const JSX_PRAGMA_COMMENTS = ["/** @jsx h */", "/** @jsxFrag Fragment */"] as const;
const JSX_PLAIN_COMMENT = "/* a comment without the pragma */";

/** The revision-12 fact `kindFacts.jsxComments`: the verbatim text of each comment holding `@jsx`, in source order. */
export const JSX_COMMENTS_FAMILY: CaseFixture & { readonly name: string } = {
	name: "kindFacts.jsxComments",
	...esFixture(
		`${JSX_PLAIN_COMMENT}\n${JSX_PRAGMA_COMMENTS.join("\n")}\nexport const result = "jsx-comments:" + typeof h;\nfunction h() {}\n`,
		"jsx-comments:function",
	),
};

/**
 * The subject's stored `kindFacts.jsxComments` when it holds one string per `@jsx` comment of the
 * subject, each holding `@jsx` and found in the source, in source order; else undefined. Whether an
 * entry keeps the comment delimiters is the producer's choice.
 */
function jsxCommentsOf(stored: Stored, source: string): string[] | undefined {
	const kindFacts = stored.kindFacts;
	const list = isRecord(kindFacts) ? kindFacts.jsxComments : undefined;
	if (!Array.isArray(list) || list.length !== JSX_PRAGMA_COMMENTS.length) return undefined;
	let from = 0;
	for (const entry of list) {
		if (typeof entry !== "string" || !entry.includes("@jsx")) return undefined;
		const at = source.indexOf(entry, from);
		if (at === -1) return undefined;
		from = at + entry.length;
	}
	return list as string[];
}

/**
 * A valid zero-length span: an empty `commonJsMetaSpans` entry at offset 0 of an ES subject, which no
 * rewrite of an ES module reads, so the load's result stays the cold parse's.
 */
const ZERO_LENGTH_FIXTURE: CaseFixture = esFixture(
	`export const result = \`zero-length-span:\${typeof import.meta.url}\`;\n`,
	"zero-length-span:string",
);

function spanFamilyNamed(name: string): SpanFamily | undefined {
	return SPAN_FAMILIES.find(family => family.name === name);
}

/** The fixture that a plant changes. */
export function fixtureOf(plant: SpanPlant): CaseFixture {
	if (plant.kind === "zero-length") return ZERO_LENGTH_FIXTURE;
	if (plant.kind === "jsx" || (plant.kind === "none" && plant.family === JSX_COMMENTS_FAMILY.name)) {
		return JSX_COMMENTS_FAMILY;
	}
	const family = spanFamilyNamed(plant.family);
	if (!family) throw new Error(`failed setup: no CACHE-SPAN family ${plant.family}`);
	return family;
}

function valueCorruption(target: Stored, corruption: SpanCorruption, length: number, offset: boolean): () => void {
	return () => {
		const field = offset ? "at" : "start";
		const value = target[field] as number;
		switch (corruption) {
			case "negative":
				target[field] = -1;
				break;
			case "reversed":
				[target.start, target.end] = [target.end, target.start];
				break;
			case "fractional":
				target[field] = value + 0.5;
				break;
			case "non-finite":
				target[offset ? "at" : "end"] = Number.POSITIVE_INFINITY;
				break;
			case "outside the source":
				target[offset ? "at" : "end"] = length + 1;
				break;
			case "inconsistent nesting":
				throw new Error("failed setup: nesting is a family corruption");
		}
	};
}

function jsxCorruption(stored: Stored, list: string[], corruption: JsxCommentsCorruption): () => void {
	return () => {
		const kindFacts = stored.kindFacts as Stored;
		const [first, second] = list;
		switch (corruption) {
			case "not an array":
				kindFacts.jsxComments = first;
				break;
			case "a member that is not a string":
				kindFacts.jsxComments = [first, 42];
				break;
			case "an entry without @jsx":
				kindFacts.jsxComments = [JSX_PLAIN_COMMENT, second];
				break;
			case "an entry absent from the source":
				kindFacts.jsxComments = [first, "/** @jsx absentFactory */"];
				break;
		}
	};
}

/**
 * The change that `plant` makes to `stored`, the analysis of `source`, or undefined when that
 * analysis does not populate what the plant needs: the family's spans as the producer writes them,
 * or a `jsxComments` fact that matches the source.
 */
export function plantFor(stored: Stored, plant: SpanPlant, source: string): (() => void) | undefined {
	const length = source.length;
	switch (plant.kind) {
		case "zero-length": {
			const spans = stored.commonJsMetaSpans;
			if (!Array.isArray(spans) || !spans.some(span => isProducedSpan(isRecord(span) ? span : undefined, length))) {
				return undefined;
			}
			return () => {
				spans.push({ start: 0, end: 0, form: "meta" });
			};
		}
		case "jsx": {
			const list = jsxCommentsOf(stored, source);
			return list && jsxCorruption(stored, list, plant.corruption);
		}
		case "none": {
			if (plant.family === JSX_COMMENTS_FAMILY.name) return jsxCommentsOf(stored, source) && (() => {});
			const family = spanFamilyNamed(plant.family);
			if (!family) return undefined;
			const valid = Object.values(family.targets).every(target =>
				family.offset ? isProducedOffset(target(stored), length) : isProducedSpan(target(stored), length),
			);
			return valid ? () => {} : undefined;
		}
		case "span": {
			const family = spanFamilyNamed(plant.family);
			if (!family) return undefined;
			if (plant.target === null) return family.nesting?.(stored, length);
			const target = family.targets[plant.target]?.(stored);
			if (family.offset) {
				return isProducedOffset(target, length)
					? valueCorruption(target, plant.corruption, length, true)
					: undefined;
			}
			return isProducedSpan(target, length) ? valueCorruption(target, plant.corruption, length, false) : undefined;
		}
	}
}

/** A placeholder that {@link serializeStored} turns into the JSON number text whose value is +Infinity. */
const POSITIVE_INFINITY_TEXT = "__cache_span_positive_infinity__";

/**
 * The JSON text of a stored analysis, as the loader's writer would store it, except that a
 * non-finite number is written `1e999`: JSON has no infinity, and `JSON.parse` reads `1e999` as
 * +Infinity, so a SQLite row can carry the non-finite value that the memory plant sets directly.
 */
export function serializeStored(stored: Stored): string {
	return JSON.stringify(stored, (_key, value: unknown) =>
		value === Number.POSITIVE_INFINITY ? POSITIVE_INFINITY_TEXT : value,
	).replaceAll(`"${POSITIVE_INFINITY_TEXT}"`, "1e999");
}
