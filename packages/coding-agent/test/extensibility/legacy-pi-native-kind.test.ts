/**
 * Native-kind rows: every frozen physical native cell of the native-kind preflight, run once
 * through native Bun and once through the legacy extension loader.
 *
 * `../fixtures/legacy-pi-native-kind/cells.ts` generates the 2,388 physical cells with their
 * exact frozen bytes; the inventory row proves them against the frozen digest. For each cell
 * a native child and a loader child, each with its own fresh fixture root, a frozen
 * environment dictionary and the cell's exact configuration, reach the subject the same way:
 * E by an ES import (`e.mjs`), R by a require (`e.cjs`), entry as the entry itself (for the
 * loader: the extension entry). The comparison covers the event log (body and completion
 * counts and each `typeof arguments` label), returned names and default shape, values,
 * within-load identity, nested reaches and stable errors (class, code and the first line of
 * the message). It normalizes only the fixture roots and the loader's contextual key
 * (`?mtime=<rank>` for a default load, `?omp-context=<rank>` for a `reload: false` load),
 * which it asserts apart: every key in the family the load gives, and, for a successful load
 * of a discovered graph file, a key of the observed file with the rank of the entry's key and
 * no plain key. It never compares a native object with a loader object. The NK-ORACLE rows
 * hold an observed body and its empty-body twin to the same key relations and identity, and
 * each body to its own native shape. Negative controls plant one wrong observable at a time
 * into real captured records and require `verdictOf`, or the NK-ORACLE neutrality comparison,
 * to reject each with a difference, never with a setup failure. A record whose child reports
 * its own failed setup, such as a pending record without one key in its gate read's frames,
 * is a failed setup on either side, never a comparison.
 *
 * Approved loader exceptions replace parity for the exact cells listed in
 * `../fixtures/legacy-pi-native-kind/exceptions.ts`; there the native child must still give
 * the frozen native observation, and the loader must give the documented exception result.
 * `../fixtures/legacy-pi-native-kind/kind-open-ledger.json` records the original-source kind
 * facts that put each kind-open candidate in the table or keep it at parity.
 * One parity cell, `NK-HINT-PATH/module-main/js/typeless/E`, imports a package root whose manifest has
 * `module` and `main` and no exports map. Its comparison with native sets aside only the loader's
 * `module` target, where native loads `main`, and asserts that target apart.
 *
 * Children: one per side for each group of `childGroupKey`, so E and R cells of one family
 * and configuration share a child and every entry cell has a child of its own.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	ADMISSIONS,
	type Admission,
	type CaseFixture,
	fixtureOf,
	JSX_COMMENTS_CORRUPTIONS,
	JSX_COMMENTS_FAMILY,
	type LoadObservation,
	type MemoryObservation,
	type ProbeCase,
	type ProbePlan,
	plantFor,
	SPAN_CORRUPTIONS,
	SPAN_FAMILIES,
	type SpanCorruption,
	type SpanPlant,
	serializeStored,
} from "../fixtures/legacy-pi-native-kind/cache-span";
import {
	childGroupKey,
	inventoryDigest,
	type NativeCell,
	physicalNativeCells,
} from "../fixtures/legacy-pi-native-kind/cells";
import {
	CELL_MARKER,
	type ChildPlan,
	type ChildSpec,
	DONE_MARKER,
	type Json,
	type JsonObject,
	REPAIRED_ENTRY,
	type Side,
	TWIN_SUFFIX,
	type Take,
} from "../fixtures/legacy-pi-native-kind/child";
import {
	EXCEPTION_AUTHORITY,
	EXCEPTION_KINDS,
	EXCEPTIONS,
	type ExceptionKind,
	exceptionOf,
	type FrozenNative,
	WALK_MERGE_KIND,
} from "../fixtures/legacy-pi-native-kind/exceptions";
import kindOpenLedger from "../fixtures/legacy-pi-native-kind/kind-open-ledger.json" with { type: "json" };

const roots: string[] = [];
const SIDES: readonly Side[] = ["native", "loader"];
/** Children that run at once. */
const CHILD_POOL = 4;
const CELL_TIMEOUT_MS = 20_000;
const CHILD_TIMEOUT_MS = 900_000;
/** The first row to run waits for every child. */
const RUN_TIMEOUT_MS = 3_600_000;
const FIXTURES = "<fixtures>";
const MODULE_MAIN_IMPORT = "NK-HINT-PATH/module-main/js/typeless/E";
/** The namespace of the module-main cell's `module` target, `esm.js`: one `value`, subject.js's empty namespace. */
const MODULE_TARGET_NAMESPACE: JsonObject = {
	type: "object",
	names: ["value"],
	defaultPresent: false,
	values: { value: { type: "object", names: [], defaultPresent: false } },
};
/** The plan id suffix of a walk-merge cell run in its other walk order. */
const OTHER_ORDER_SUFFIX = "#other-walk-order";
const CHILD_PATH = path.join(import.meta.dir, "../fixtures/legacy-pi-native-kind/child.ts");
const PROBE_PATH = path.join(import.meta.dir, "../fixtures/legacy-pi-native-kind/parse-cache-probe.ts");
const LOADER_PATH = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);
/** The port check computed this digest from the four frozen `cells.json` manifests. */
const FROZEN_INVENTORY_DIGEST = "53fec90fde92cce60537db2eeda4a71856290f443615617439715e38e6aaac0d";
/** Physical native cells per family in `matrix.json`. */
const FROZEN_FAMILY_COUNTS: Readonly<Record<string, number>> = {
	"NK-CLEAN-ENV": 32,
	"NK-CYCLE": 9,
	"NK-DEAD": 72,
	"NK-DEOPT-ADDITIONAL": 24,
	"NK-ES": 291,
	"NK-ES-ADDITIONAL": 3,
	"NK-EXT": 480,
	"NK-HINT-PATH": 36,
	"NK-MARK": 180,
	"NK-MARK-CONSUMED": 45,
	"NK-ORACLE": 6,
	"NK-ORACLE-ADDITIONAL": 4,
	"NK-PRAGMA": 24,
	"NK-SCOPE": 296,
	"NK-SCOPE-CONSUMED": 30,
	"NK-SHEBANG": 72,
	"NK-STRICT": 136,
	"NK-THIS": 48,
	"NK-TS-CONFIG": 48,
	"NK-TS-CONSUMED": 16,
	"NK-W1-ASSIGN": 20,
	"NK-WITH-RETURN": 96,
	"NK-WRITE": 160,
	"RF-DEFAULT": 30,
	"RF-EXCLUDED": 36,
	"RF-MANIFEST": 80,
	"RF-NONMEMBER": 4,
	"RF-PARSER": 81,
	"RF-PREP": 12,
	"RF-REL": 15,
	"RF-WORKSPACE": 2,
};
/** The frozen W1 subject: `"use strict"` before the neutral observation. */
const W1_SUBJECT_SHA256 = "98a2f5bcf97296610ef4e0ea631892431a30777debf7849988c6a3e28b753e10";
/**
 * The observables the comparison covers; identity is the within-load `value === again`, or, in an
 * oracle walk order, whether the import's value is the required value.
 */
const COMPARED = [
	"outcome",
	"events",
	"bodyCount",
	"completeCount",
	"entry",
	"value",
	"identity",
	"error",
	"extra",
	"pendingRequire",
	"settledRequire",
	"lazy",
	"nonmemberInvoked",
	"repaired",
	"first",
	"second",
	"workspaceScan",
	"jsonc",
	"manifestRead",
	"unhandled",
	"selectedFiles",
] as const;
const KEY_PATTERN = /\?(mtime|omp-context)=(\d+)/g;
/** The rank of the conforming loader copies that the negative controls start from. */
const CONTROL_RANK = "1700000000000";
/** Text added to a planted observable; no Bun output contains it. */
const PLANT = "\u0000planted";
/** A planted error that names no fixture file and carries a parse cause. */
const PLANTED_ERROR: JsonObject = {
	name: "SyntaxError",
	code: null,
	message: PLANT,
	file: null,
	stack: PLANT,
	causes: [],
};

type SideResult = {
	record: JsonObject | null;
	/** Failed setup of the child that ran the plan. */
	setup: string[];
	sideRoot: string;
	root: string;
	/** The exact text of every fixture file the plan was given. */
	files: Readonly<Record<string, string>>;
};
type Run = Record<Side, Map<string, SideResult>> & { children: number };
type Verdict = { setup: string[]; differences: string[] };
type KeyUse = { families: Set<string>; untagged: boolean };

function isJsonObject(value: Json | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function same(left: Json | undefined, right: Json | undefined): boolean {
	return Bun.deepEquals(left, right, true);
}

function brief(value: Json | undefined): string {
	const shown = value === undefined ? "absent" : JSON.stringify(value);
	return shown.length > 300 ? `${shown.slice(0, 300)}…` : shown;
}

/** Every differing leaf, as `where: left -> right`, up to a bound. */
function differences(left: Json | undefined, right: Json | undefined, where: string, out: string[]): void {
	if (out.length >= 20 || same(left, right)) return;
	if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
		left.forEach((item, index) => differences(item, right[index], `${where}[${index}]`, out));
		return;
	}
	if (isJsonObject(left) && isJsonObject(right)) {
		for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
			differences(left[key], right[key], `${where}.${key}`, out);
		}
		return;
	}
	out.push(`${where}: ${brief(left)} -> ${brief(right)}`);
}

/** Replaces fixture roots and, under the loader, strips the contextual key after counting its family. */
function normalize(value: Json, replacements: readonly (readonly [string, string])[], keys: KeyUse): Json {
	if (typeof value === "string") {
		let text = value.replace(KEY_PATTERN, (_match, family: string) => {
			keys.families.add(family);
			return "";
		});
		if (text.includes("omp-untagged")) keys.untagged = true;
		for (const [from, to] of replacements) text = text.split(from).join(to);
		return text;
	}
	if (Array.isArray(value)) return value.map(item => normalize(item, replacements, keys));
	if (isJsonObject(value)) {
		const result: JsonObject = {};
		for (const [key, item] of Object.entries(value)) result[key] = normalize(item, replacements, keys);
		return result;
	}
	return value;
}

/** An error's stable facts: class, code and message category (its first line). */
function stableErrors(value: Json): Json {
	if (Array.isArray(value)) return value.map(stableErrors);
	if (!isJsonObject(value)) return value;
	if ("name" in value && "code" in value && "message" in value && "stack" in value) {
		return {
			name: value.name ?? null,
			code: value.code ?? null,
			category: String(value.message).split("\n", 1)[0] ?? "",
		};
	}
	const result: JsonObject = {};
	for (const [key, item] of Object.entries(value)) result[key] = stableErrors(item);
	return result;
}

function comparable(
	record: JsonObject,
	replacements: readonly (readonly [string, string])[],
	keys: KeyUse,
): JsonObject {
	const view: JsonObject = {};
	for (const name of COMPARED) if (record[name] !== undefined) view[name] = record[name] ?? null;
	const stable = stableErrors(normalize(view, replacements, keys));
	return isJsonObject(stable) ? stable : {};
}

function eventsOf(record: JsonObject): JsonObject[] {
	return Array.isArray(record.events) ? record.events.filter(isJsonObject) : [];
}

/** The frozen projection of a native record: `[outcome, labels, bodies, completions, names, default, error class]`. */
function projection(record: JsonObject): FrozenNative {
	const value = isJsonObject(record.value) ? record.value : null;
	const error = isJsonObject(record.error) ? record.error : null;
	const names = value && Array.isArray(value.names) ? value.names.map(String) : null;
	return [
		String(record.outcome),
		eventsOf(record)
			.filter(row => row.event === "body")
			.map(row => String(row.argumentsType)),
		Number(record.bodyCount),
		Number(record.completeCount),
		names,
		value && typeof value.defaultPresent === "boolean" ? value.defaultPresent : null,
		error && typeof error.name === "string" ? error.name : null,
	];
}

function setupOf(cell: NativeCell, label: string, result: SideResult | undefined): string[] {
	if (!result?.record) return [`${label}: no record for this cell`, ...(result?.setup ?? [])];
	const record = result.record;
	const reasons = [...result.setup];
	const hashes = isJsonObject(record.fileSha256) ? record.fileSha256 : {};
	for (const [name, text] of Object.entries(result.files)) {
		const observed = hashes[name];
		// The unreadable manifest is frozen unreadable: the child cannot hash it.
		if (observed === null && cell.manifestVariant === "unreadable" && name === "nested/package.json") continue;
		if (observed !== new Bun.CryptoHasher("sha256").update(text).digest("hex")) {
			reasons.push(`${label}: ${name} does not hold the frozen bytes`);
		}
	}
	const config = isJsonObject(record.config) ? record.config : {};
	if (config.NODE_ENV !== cell.config.NODE_ENV || config.BUN_ENV !== cell.config.BUN_ENV) {
		reasons.push(`${label}: NODE_ENV/BUN_ENV ${brief(config)} are not the frozen configuration`);
	}
	if (record.outcome === "timeout") reasons.push(`${label}: the cell did not settle within ${CELL_TIMEOUT_MS} ms`);
	if (cell.manifestVariant === "unreadable" && record.uid === 0)
		reasons.push(`${label}: the unreadable manifest ran as root`);
	if (cell.mutation === "unreadable" && record.uidAfterMutation === 0) {
		reasons.push(`${label}: the unreadable lazy target was read as root`);
	}
	// Evidence the child's observer needed and did not get, such as the one key of a pending record.
	if (Array.isArray(record.setup)) {
		for (const reason of record.setup) reasons.push(`${label}: ${String(reason)}`);
	}
	return reasons;
}

function keyUse(): KeyUse {
	return { families: new Set(), untagged: false };
}

function rootReplacement(result: SideResult): readonly [string, string] {
	return [result.sideRoot, FIXTURES];
}

/** The file whose kind the cell observes: the subject, or the dual package's file that a route reaches. */
function reachedOf(cell: NativeCell): string {
	return cell.route === "module-main" || cell.route === "conditional" || cell.route?.startsWith("dual")
		? "node_modules/dual/subject.js"
		: cell.subject;
}

/** How the cell reaches the file whose kind it observes: by an ES import, or by a require. */
function reachOf(cell: NativeCell): "import" | "require" {
	if (cell.routeAcquisition) return cell.routeAcquisition;
	return cell.mode === "R" ? "require" : "import";
}

/** The same walk-merge cell in the other walk order: the other import/require order of the same reaches. */
function otherOrder(cell: NativeCell): NativeCell {
	if (cell.oracleOrder) {
		const oracleOrder = cell.oracleOrder === "import-first" ? "require-first" : "import-first";
		return { ...cell, oracleOrder, id: cell.id.replace(cell.oracleOrder, oracleOrder) };
	}
	const route = cell.route === "dual-import-first" ? "dual-require-first" : "dual-import-first";
	return { ...cell, route, id: cell.id.replace(cell.route ?? "", route) };
}

type Companion = { label: string; side: Side; id: string; cell: NativeCell };

/** The records besides the cell's own native and loader record that its exception compares. */
function companionsOf(cell: NativeCell): Companion[] {
	const kind = exceptionOf(cell.id);
	const twin: Companion = { label: "native twin", side: "native", id: `${cell.id}${TWIN_SUFFIX}`, cell };
	if (kind === "kind-open" || kind === "own-entry") return [twin];
	if (kind !== "walk-merge") return [];
	const otherLoader: Companion = {
		label: "loader in the other walk order",
		side: "loader",
		id: `${cell.id}${OTHER_ORDER_SUFFIX}`,
		cell,
	};
	if (WALK_MERGE_KIND[cell.id] === "commonjs") {
		const otherTwin = {
			...twin,
			label: "native twin in the other walk order",
			id: `${twin.id}${OTHER_ORDER_SUFFIX}`,
		};
		return [otherLoader, twin, otherTwin];
	}
	// An ES merge result is native Bun's own result: the native cell of the other order is its expectation.
	const sibling = cellById.get(otherOrder(cell).id) ?? cell;
	return [
		otherLoader,
		{ label: "native cell of the other walk order", side: "native", id: sibling.id, cell: sibling },
	];
}

/** Whether a cell's exception expects a native twin: kind-open, own-entry and a CommonJS walk merge. */
function isTwinned(cell: NativeCell): boolean {
	const kind = exceptionOf(cell.id);
	if (kind === "walk-merge") return WALK_MERGE_KIND[cell.id] === "commonjs";
	return kind === "kind-open" || kind === "own-entry";
}

/** The native record that a parity or twinned cell's loader record must equal: its twin, else the native cell. */
function expectationOf(cell: NativeCell, run: Run): SideResult | undefined {
	return run.native.get(isTwinned(cell) ? `${cell.id}${TWIN_SUFFIX}` : cell.id);
}

/** The key family of a cell's loader acquisition: `?omp-context=` for a `reload: false` entry load, else `?mtime=`. */
function keyFamilyOf(cell: NativeCell): "mtime" | "omp-context" {
	return cell.mode === "entry" ? "omp-context" : "mtime";
}

/** The file a loader cell's own load starts from, as the child names it: a runner entry, else the mode's entry. */
function entryFileOf(cell: NativeCell, root: string): string {
	const modeEntry = cell.mode === "entry" ? cell.subject : cell.mode === "E" ? "e.mjs" : "e.cjs";
	return loaderEntryOf(cell, root)?.file ?? modeEntry;
}

/** The numeric ranks of the `<file>?<family>=<rank>` keys among `keys`. */
function keyRanks(keys: Json | undefined, file: string, family: string): string[] {
	const prefix = `${file}?${family}=`;
	const ranks: string[] = [];
	for (const key of Array.isArray(keys) ? keys : []) {
		const rank = typeof key === "string" && key.startsWith(prefix) ? key.slice(prefix.length) : "";
		if (/^\d+$/.test(rank)) ranks.push(rank);
	}
	return ranks;
}

/**
 * Whether a loader record is a successful load of a discovered graph subject, whose observed
 * file must hold the load's contextual key. Preparation, rejected-source and failed loads
 * need no subject key. An excluded `#imports` target is never the observed subject: an
 * uncalled reach still loads its subject, while a called or static reach fails the load.
 */
function isGraphSubjectLoad(cell: NativeCell, record: JsonObject): boolean {
	const exception = exceptionOf(cell.id);
	return exception !== "preparation" && exception !== "rejected-source" && record.outcome === "ok";
}

/**
 * The host keys of the file a cell observes, as a graph subject's load leaves them: a key of
 * the expected family whose numeric rank matches a required entry key of that family, and
 * no plain key, which only a native load takes.
 */
function contextKeyDifferences(cell: NativeCell, result: SideResult, label: string): string[] {
	const record = result.record;
	if (!record) return [`keys: no ${label} record`];
	const family = keyFamilyOf(cell);
	const reached = reachedOf(cell);
	const file = path.join(result.root, reached);
	const keys = Array.isArray(record.recordKeys) ? record.recordKeys : [];
	const shown = brief(keys.map(key => (typeof key === "string" ? key.split(result.root).join("<cell>") : key)));
	const found: string[] = [];
	if (keys.includes(file)) found.push(`keys: the ${label} record lists the plain key of ${reached}: ${shown}`);
	const entry = entryFileOf(cell, result.root);
	const entryRanks = keyRanks(record.entryKeys, path.join(result.root, entry), family);
	if (entryRanks.length === 0) {
		const entryKeys = record.entryKeys;
		const shownEntry = brief(
			Array.isArray(entryKeys)
				? entryKeys.map(key => (typeof key === "string" ? key.split(result.root).join("<cell>") : key))
				: entryKeys,
		);
		found.push(
			`keys: the ${label} record lists no ?${family}= entry key of ${entry} with a numeric rank: ${shownEntry}`,
		);
	}
	const ranks = keyRanks(keys, file, family).filter(rank => entryRanks.includes(rank));
	if (ranks.length === 0) {
		const rank =
			entryRanks.length > 0 ? `the entry's rank ${entryRanks.join(", ")}` : "a matching numeric entry rank";
		found.push(`keys: the ${label} record lists no ?${family}= key of ${reached} with ${rank}: ${shown}`);
	}
	return found;
}

/**
 * The keys of a loader record, asserted apart from the comparison: no key of the other family
 * and no untagged key anywhere in the record, and, for a successful load of a discovered graph
 * subject, the contextual key of the observed file ({@link contextKeyDifferences}).
 */
function keyFamilyDifferences(cell: NativeCell, result: SideResult, label: string): string[] {
	const record = result.record;
	if (!record) return [`key family: no ${label} record`];
	const keys = keyUse();
	normalize(record, [], keys);
	const expected = keyFamilyOf(cell);
	const found = [...keys.families]
		.filter(family => family !== expected)
		.map(family => `key family: the ${label} record holds ?${family}=, expected ?${expected}=`);
	if (keys.untagged) found.push(`key family: a ${label} key holds ?omp-untagged`);
	if (isGraphSubjectLoad(cell, record)) found.push(...contextKeyDifferences(cell, result, label));
	return found;
}

/** A record with its own cell root and side root normalized, for a comparison across fixture trees. */
function cellView(result: SideResult, record: JsonObject, renames: readonly (readonly [string, string])[] = []) {
	return comparable(record, [[result.root, "<cell>"], ...renames, rootReplacement(result)], keyUse());
}

/**
 * The observer's reads of the fixture's own `nested/package.json` and workspace, which no
 * loader acquires. A twin's rewritten manifest changes them, so a twin comparison takes them
 * from a native record of the original fixture.
 */
const FIXTURE_READS = ["manifestRead", "jsonc", "workspaceScan"] as const;

/** A twin's view with the fixture reads of `original`, a native view of the original fixture. */
function withFixtureReads(twinView: JsonObject, original: JsonObject): JsonObject {
	const view: JsonObject = { ...twinView };
	for (const name of FIXTURE_READS) {
		const read = original[name];
		if (read === undefined) delete view[name];
		else view[name] = read;
	}
	return view;
}

/** An error link that carries a parse or read failure: a parser or build error, or a file-read error code. */
function isParseOrReadCause(link: JsonObject): boolean {
	const code = typeof link.code === "string" ? link.code : "";
	return (
		link.name === "SyntaxError" ||
		link.name === "BuildMessage" ||
		code.startsWith("BABEL_PARSER") ||
		["ENOENT", "EACCES", "EISDIR", "ENOTDIR", "EIO", "EPERM"].includes(code)
	);
}

/** The mandatory-preparation policy: the load rejects before any body, naming the invalid file and its cause. */
function preparationDifferences(cell: NativeCell, loader: SideResult, record: JsonObject): string[] {
	const found: string[] = [];
	const invalid = `<cell>/${cell.family === "RF-PARSER" ? cell.subject : "invalid.js"}`;
	const error = isJsonObject(record.error)
		? normalize(record.error, [[loader.root, "<cell>"], rootReplacement(loader)], keyUse())
		: null;
	const causes = isJsonObject(error) && Array.isArray(error.causes) ? error.causes.filter(isJsonObject) : [];
	const chain = isJsonObject(error) ? [error, ...causes] : [];
	if (record.outcome !== "native-error" || chain.length === 0) found.push("preparation: the load did not reject");
	if (record.bodyCount !== 0 || record.completeCount !== 0) {
		found.push(`preparation: a body ran before the load rejected: ${brief(record.events)}`);
	}
	const names = chain.some(link => [link.message, link.file, link.stack].some(text => String(text).includes(invalid)));
	if (!names) found.push(`preparation: the loader's error does not name ${invalid}: ${brief(error ?? null)}`);
	if (!chain.some(isParseOrReadCause)) {
		found.push(`preparation: the loader's error carries no parse or read cause: ${brief(error ?? null)}`);
	}
	const joined = isJsonObject(record.joined) ? record.joined : null;
	if (cell.mode === "entry" && joined?.sameError !== true) {
		found.push(`preparation: a joined reload: false call did not get the same error: ${brief(joined)}`);
	}
	return found;
}

/**
 * A view of the module-main import cell with only the loader's `module` target set aside:
 * `target` among the selected files, and its namespace, which `route.mjs` re-exports as `value`.
 */
function withoutModuleTarget(view: JsonObject, target: string): JsonObject {
	const copy: JsonObject = { ...view };
	if (Array.isArray(view.selectedFiles)) {
		copy.selectedFiles = view.selectedFiles.filter(
			file => typeof file !== "string" || !file.endsWith(`/node_modules/dual/${target}`),
		);
	}
	if (isJsonObject(view.value) && isJsonObject(view.value.values)) {
		const { value: _target, ...values } = view.value.values;
		copy.value = { ...view.value, values };
	}
	return copy;
}

function verdictOf(cell: NativeCell, run: Run): Verdict {
	const native = run.native.get(cell.id);
	const loader = run.loader.get(cell.id);
	const exception = exceptionOf(cell.id);
	const setup = [...setupOf(cell, "native", native), ...setupOf(cell, "loader", loader)];
	for (const companion of companionsOf(cell)) {
		setup.push(...setupOf(companion.cell, companion.label, run[companion.side].get(companion.id)));
	}
	if (setup.length > 0 || !native?.record || !loader?.record) return { setup, differences: [] };
	const nativeKeys = keyUse();
	const nativeView = comparable(native.record, [rootReplacement(native)], nativeKeys);
	const found: string[] = [];
	if (nativeKeys.families.size > 0 || nativeKeys.untagged)
		found.push("key family: a native record holds a loader key");
	found.push(...keyFamilyDifferences(cell, loader, "loader"));
	if (cell.id === MODULE_MAIN_IMPORT) {
		// These are loaded cache records, not the fixture manifest or a resolver prediction. Native loads
		// dual's `main` target; the loader loads its `module` target.
		for (const [label, result, target] of [
			["native", native, "main.cjs"],
			["loader", loader, "esm.js"],
		] as const) {
			const selected = [
				`<cell>/node_modules/dual/${target}`,
				"<cell>/node_modules/dual/subject.js",
				"<cell>/route.mjs",
			];
			const view = result.record ? cellView(result, result.record) : {};
			differences(selected, view.selectedFiles, `module-main ${label}.selectedFiles`, found);
		}
		// Keep the original native observation.
		differences(
			[{ event: "body", argumentsType: "undefined" }, { event: "complete" }],
			native.record.events,
			"module-main native.events",
			found,
		);
		const namespace = isJsonObject(native.record.value) ? native.record.value : {};
		const values = isJsonObject(namespace.values) ? namespace.values : {};
		const value = isJsonObject(values.value) ? values.value : {};
		differences(["default"], value.names, "module-main native.value.values.value.names", found);
		differences(true, value.defaultPresent, "module-main native.value.values.value.defaultPresent", found);
		// The loader's `value` is the `module` target's namespace.
		const loaderNamespace = isJsonObject(loader.record.value) ? loader.record.value : {};
		const loaderValues = isJsonObject(loaderNamespace.values) ? loaderNamespace.values : {};
		differences(MODULE_TARGET_NAMESPACE, loaderValues.value, "module-main loader.value.values.value", found);
	}
	if (!exception) {
		const loaderView = comparable(loader.record, [rootReplacement(loader)], keyUse());
		if (cell.id === MODULE_MAIN_IMPORT) {
			// Only the different resolution targets are set aside; they are asserted above.
			const expected = withoutModuleTarget(nativeView, "main.cjs");
			differences(expected, withoutModuleTarget(loaderView, "esm.js"), "native -> loader", found);
		} else {
			differences(nativeView, loaderView, "native -> loader", found);
		}
		return { setup, differences: found };
	}
	const frozen = EXCEPTIONS[exception][cell.id];
	const observed = projection(native.record);
	if (!same(frozen, observed)) {
		found.push(
			`${exception}: the native child no longer gives the frozen observation ${brief(frozen)}; it gave ${brief(observed)}`,
		);
	}
	if (exception === "preparation" || exception === "rejected-source") {
		found.push(...preparationDifferences(cell, loader, loader.record));
		return { setup, differences: found };
	}
	if (exception === "walk-merge") {
		const commonJs = WALK_MERGE_KIND[cell.id] === "commonjs";
		const twinId = `${cell.id}${TWIN_SUFFIX}`;
		const orders = [
			["own walk order", expectationOf(cell, run), loader, native],
			[
				"other walk order",
				run.native.get(commonJs ? `${twinId}${OTHER_ORDER_SUFFIX}` : otherOrder(cell).id),
				run.loader.get(`${cell.id}${OTHER_ORDER_SUFFIX}`),
				run.native.get(otherOrder(cell).id),
			],
		] as const;
		for (const [order, expected, actual, original] of orders) {
			if (!expected?.record || !actual?.record) {
				found.push(`walk-merge: no record of the ${order}`);
				continue;
			}
			if (actual !== loader) found.push(...keyFamilyDifferences(cell, actual, "other-order loader"));
			const label = `walk-merge ${order}: native ${commonJs ? "CommonJS twin" : "ES result"} -> loader`;
			const expectedView = cellView(expected, expected.record);
			const view = original?.record
				? withFixtureReads(expectedView, cellView(original, original.record))
				: expectedView;
			differences(view, cellView(actual, actual.record), label, found);
		}
		return { setup, differences: found };
	}
	const twin = expectationOf(cell, run);
	if (!twin?.record) return { setup: ["native twin: no record"], differences: [] };
	const label = `${exception} twin -> loader`;
	const twinView = withFixtureReads(cellView(twin, twin.record, twinRenames(cell)), cellView(native, native.record));
	differences(twinView, cellView(loader, loader.record), label, found);
	return { setup, differences: found };
}

/** A fixture tree to write: its files, its subject and the file whose kind the cell observes. */
type Placement = { files: Readonly<Record<string, string>>; subject: string; reached: string };

/** The fixture with the reached file's nearest manifest saying `type`, or a new root manifest that says it. */
function typedPlacement(cell: NativeCell, type: "module" | "commonjs"): Placement {
	const reached = reachedOf(cell);
	const files: Record<string, string> = { ...cell.files };
	for (let dir = path.posix.dirname(reached); ; dir = path.posix.dirname(dir)) {
		const name = dir === "." ? "package.json" : `${dir}/package.json`;
		const text = cell.files[name];
		if (text !== undefined) {
			const manifest: Json = JSON.parse(text);
			if (!isJsonObject(manifest))
				throw new Error(`failed setup: the manifest ${name} of ${cell.id} is not an object`);
			files[name] = `${JSON.stringify({ ...manifest, type })}\n`;
			break;
		}
		if (dir === ".") {
			files["package.json"] = `${JSON.stringify({ type })}\n`;
			break;
		}
	}
	return { files, subject: cell.subject, reached };
}

/**
 * The files of a native exception twin. A kind-open file reached by a require is renamed to
 * `.cjs`, which Bun requires as CommonJS; one reached by an import gets a package that says
 * `type: commonjs`, as does a CommonJS walk merge. An own-entry twin's package says `type: module`.
 */
function twinPlacement(cell: NativeCell, kind: ExceptionKind): Placement {
	if (kind === "own-entry") return typedPlacement(cell, "module");
	if (kind !== "kind-open" || reachOf(cell) === "import") return typedPlacement(cell, "commonjs");
	const original = path.basename(reachedOf(cell));
	const rename = (name: string) =>
		path.basename(name) === original ? `${name.slice(0, -original.length)}subject.cjs` : name;
	const files: Record<string, string> = {};
	for (const [name, text] of Object.entries(cell.files)) {
		files[rename(name)] = path.basename(name) === original ? text : text.split(original).join("subject.cjs");
	}
	return { files, subject: rename(cell.subject), reached: rename(reachedOf(cell)) };
}

/**
 * The renames that name a native twin's file as its cell does: a kind-open file that a
 * require reaches is `subject.cjs` in its twin.
 */
function twinRenames(cell: NativeCell): (readonly [string, string])[] {
	if (exceptionOf(cell.id) !== "kind-open" || reachOf(cell) !== "require") return [];
	return [["subject.cjs", path.basename(reachedOf(cell))]];
}

/** The loader's runner entry for a route or order cell: the observer's own reach, held by an extension entry. */
function loaderEntryOf(cell: NativeCell, root: string): { file: string; take: Take; text?: string } | undefined {
	const subject = path.join(root, cell.subject);
	const alias = path.join(root, "alias.js");
	const required = cell.routeAcquisition === "require";
	const requireEntry = (specifier: string) => ({
		file: "nk-route.cjs",
		take: "default" as const,
		text: `module.exports=require(${JSON.stringify(specifier)});\n`,
	});
	const importEntry = (specifier: string) => ({
		file: "nk-route.mjs",
		take: "value" as const,
		text: `import * as value from ${JSON.stringify(specifier)};export {value};\n`,
	});
	if (cell.oracleOrder === "import-first") {
		return {
			file: "nk-order.mjs",
			take: "namespace",
			text: 'import * as first from "./subject.js";import { createRequire } from "node:module";export const second=createRequire(import.meta.url)("./subject.js");export {first};\n',
		};
	}
	if (cell.oracleOrder === "require-first") {
		return {
			file: "nk-order.mjs",
			take: "namespace",
			text: 'import { createRequire } from "node:module";export const first=createRequire(import.meta.url)("./subject.js");export const second=await import("./subject.js");\n',
		};
	}
	switch (cell.route) {
		case undefined:
			return undefined;
		case "imports":
			return required ? requireEntry("#target") : { file: "route.mjs", take: "namespace" };
		case "absolute":
			return required ? requireEntry(subject) : importEntry(subject);
		case "file":
			return required ? requireEntry(url.pathToFileURL(subject).href) : importEntry(url.pathToFileURL(subject).href);
		case "symlink":
			return required ? requireEntry(alias) : importEntry(url.pathToFileURL(alias).href);
		case "module-main":
		case "conditional":
			return required ? requireEntry("dual") : { file: "route.mjs", take: "namespace" };
		case "dual-import-first":
			return {
				file: "nk-route.mjs",
				take: "value",
				text: 'import * as first from "./route.mjs";import { createRequire } from "node:module";export const value={first,second:createRequire(import.meta.url)("dual")};\n',
			};
		case "dual-require-first":
			return {
				file: "nk-route.mjs",
				take: "value",
				text: 'import { createRequire } from "node:module";const first=createRequire(import.meta.url)("dual");const second=await import("./route.mjs");export const value={first,second};\n',
			};
	}
}

async function materialize(cell: NativeCell, root: string, placement: Placement) {
	await Promise.all(Object.entries(placement.files).map(([name, text]) => Bun.write(path.join(root, name), text)));
	if (cell.route === "symlink") await fs.symlink(path.basename(placement.subject), path.join(root, "alias.js"));
	if (cell.manifestVariant === "directory")
		await fs.mkdir(path.join(root, "nested/package.json"), { recursive: true });
	if (cell.manifestVariant === "unreadable") await fs.chmod(path.join(root, "nested/package.json"), 0);
}

function plan(cell: NativeCell, id: string, root: string, placement: Placement): ChildPlan {
	return {
		id,
		root,
		subject: placement.subject,
		reached: placement.reached,
		files: Object.keys(placement.files),
		mode: cell.mode,
		operation: cell.operation,
		route: cell.route,
		routeAcquisition: cell.routeAcquisition,
		oracleOrder: cell.oracleOrder,
		mutation: cell.mutation,
		manifestVariant: cell.manifestVariant,
		invokeNonmember: cell.invokeNonmember,
		jsoncCompare: cell.jsoncCompare,
		workspaceScan: cell.workspaceScan,
		memo: cell.mode === "entry",
	};
}

/** The frozen environment dictionary: fixture-owned directories and fixed values, never this process's environment. */
async function childEnvironment(dir: string, cell: NativeCell): Promise<Record<string, string>> {
	for (const name of ["home", "tmp", "cache", "transpiler"]) {
		await fs.mkdir(path.join(dir, name), { recursive: true });
		await fs.chmod(path.join(dir, name), 0o777);
	}
	const env: Record<string, string> = {
		PATH: "/usr/bin:/bin",
		HOME: path.join(dir, "home"),
		TMPDIR: path.join(dir, "tmp"),
		TMP: path.join(dir, "tmp"),
		TEMP: path.join(dir, "tmp"),
		XDG_CACHE_HOME: path.join(dir, "cache"),
		NO_COLOR: "1",
		FORCE_COLOR: "0",
		TZ: "UTC",
		LC_ALL: "C.UTF-8",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(dir, "transpiler"),
	};
	if (!("BUN_BE_BUN" in cell.config)) env.BUN_BE_BUN = "1";
	if (cell.config.NODE_ENV !== null) env.NODE_ENV = cell.config.NODE_ENV;
	if (cell.config.BUN_ENV !== null) env.BUN_ENV = cell.config.BUN_ENV;
	return env;
}

/** The runner imports the child module only; a loader child imports the loader after its environment check. */
function runnerSource(spec: ChildSpec): string {
	return [
		`import { runNativeKindChild } from ${JSON.stringify(CHILD_PATH)};`,
		`await runNativeKindChild(${JSON.stringify(spec)});`,
		"",
	].join("\n");
}

function parseChild(stdout: string, stderr: string, exitCode: number, killed: boolean, envDir: string) {
	const setup: string[] = [];
	const records = new Map<string, JsonObject>();
	let started = false;
	let ended = false;
	for (const line of stdout.split("\n")) {
		const marker = line.startsWith(CELL_MARKER) ? CELL_MARKER : line.startsWith(DONE_MARKER) ? DONE_MARKER : null;
		if (marker === null) continue;
		let printed: Json;
		try {
			printed = JSON.parse(line.slice(marker.length));
		} catch (error) {
			setup.push(`the child printed an unreadable record: ${String(error)}`);
			continue;
		}
		if (!isJsonObject(printed)) continue;
		if (marker === CELL_MARKER) {
			if (typeof printed.id === "string") records.set(printed.id, printed);
			continue;
		}
		if (printed.phase === "end") ended = true;
		if (printed.phase !== "start") continue;
		started = true;
		if (Array.isArray(printed.setup)) setup.push(...printed.setup.map(String));
		const bun = isJsonObject(printed.bun) ? printed.bun : {};
		if (bun.version !== Bun.version || bun.revision !== Bun.revision || bun.sameExecutable !== true) {
			setup.push(`the child ran Bun ${brief(bun)}, not this test's Bun ${Bun.version} ${Bun.revision}`);
		}
	}
	if (killed) setup.push(`the child was stopped after ${CHILD_TIMEOUT_MS} ms`);
	if (!started) setup.push("the child printed no start record");
	if (!ended || exitCode !== 0) {
		setup.push(
			`the child exited with ${exitCode} before its last cell: ${stderr.split(envDir).join("<env>").trim().slice(-1500)}`,
		);
	}
	return { setup, records };
}

async function inPool(tasks: readonly (() => Promise<void>)[], size: number): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < tasks.length) await tasks[next++]?.();
	};
	await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
}

async function runGroup(
	base: string,
	batch: string,
	cells: readonly NativeCell[],
	side: Side,
	run: Run,
	index: Map<string, number>,
) {
	const sideRoot = path.join(base, side);
	const batchDir = path.join(sideRoot, batch);
	const plans: ChildPlan[] = [];
	const placed: { id: string; root: string; files: Readonly<Record<string, string>> }[] = [];
	for (const cell of cells) {
		const root = path.join(batchDir, `c${String(index.get(cell.id)).padStart(4, "0")}`);
		const kind = exceptionOf(cell.id);
		const place = async (planned: NativeCell, id: string, at: string, placement: Placement) => {
			await materialize(planned, at, placement);
			const childPlan = plan(planned, id, at, placement);
			if (side === "loader") {
				const entry = loaderEntryOf(planned, at);
				if (entry) {
					if (entry.text !== undefined) await Bun.write(path.join(at, entry.file), entry.text);
					childPlan.loaderEntry = { file: entry.file, take: entry.take };
				}
				if (planned.manifestVariant === "repaired") {
					await Bun.write(
						path.join(at, REPAIRED_ENTRY),
						'import * as value from "./nested/repaired.js";export {value};\n',
					);
				}
				// Every reload: false call that joins a failed preparation gets its one error.
				childPlan.joined = planned.mode === "entry" && (kind === "preparation" || kind === "rejected-source");
			}
			plans.push(childPlan);
			placed.push({ id, root: at, files: placement.files });
		};
		await place(cell, cell.id, root, { files: cell.files, subject: cell.subject, reached: reachedOf(cell) });
		if (kind === "walk-merge" && side === "loader") {
			const other = otherOrder(cell);
			const placement = { files: other.files, subject: other.subject, reached: reachedOf(other) };
			await place(other, `${cell.id}${OTHER_ORDER_SUFFIX}`, `${root}-other`, placement);
		}
		if (side === "native" && kind && isTwinned(cell)) {
			await place(cell, `${cell.id}${TWIN_SUFFIX}`, `${root}-twin`, twinPlacement(cell, kind));
			if (kind === "walk-merge") {
				const other = otherOrder(cell);
				const id = `${cell.id}${TWIN_SUFFIX}${OTHER_ORDER_SUFFIX}`;
				await place(other, id, `${root}-twin-other`, twinPlacement(other, kind));
			}
		}
	}
	const tsconfig = cells[0]?.files["tsconfig.json"];
	if (tsconfig !== undefined) await Bun.write(path.join(batchDir, "tsconfig.json"), tsconfig);
	const first = cells[0];
	if (!first) return;
	const envDir = path.join(base, "environments", `${side}-${batch}`);
	const env = await childEnvironment(envDir, first);
	const spec: ChildSpec = {
		side,
		executable: process.execPath,
		environmentNames: Object.keys(env),
		cellTimeoutMs: CELL_TIMEOUT_MS,
		loaderPath: side === "loader" ? LOADER_PATH : null,
		plans,
	};
	const runner = path.join(base, "runners", `${side}-${batch}.mjs`);
	await Bun.write(runner, runnerSource(spec));
	// The frozen runner ran an unreadable-manifest cell as an unprivileged user when it was root.
	const asNobody = first.manifestVariant === "unreadable" && process.getuid?.() === 0;
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runner], {
		cwd: batchDir,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: CHILD_TIMEOUT_MS,
		killSignal: "SIGKILL",
		...(asNobody ? { uid: 65534, gid: 65534 } : {}),
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	run.children++;
	const parsed = parseChild(stdout, stderr, exitCode, child.signalCode === "SIGKILL", envDir);
	for (const { id, root, files } of placed) {
		run[side].set(id, { record: parsed.records.get(id) ?? null, setup: parsed.setup, sideRoot, root, files });
	}
}

async function executeRun(): Promise<Run> {
	const cells = physicalNativeCells();
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-kind-")));
	roots.push(base);
	// An unprivileged child must reach its runner, fixtures and environment.
	await fs.chmod(base, 0o755);
	await fs.mkdir(path.join(base, "runners"), { recursive: true });
	const index = new Map(cells.map((cell, position) => [cell.id, position]));
	const groups = new Map<string, NativeCell[]>();
	for (const cell of cells) {
		const key = childGroupKey(cell);
		const group = groups.get(key);
		if (group) group.push(cell);
		else groups.set(key, [cell]);
	}
	const run: Run = { native: new Map(), loader: new Map(), children: 0 };
	const tasks: (() => Promise<void>)[] = [];
	// Large groups first, so the pool ends on short entry children.
	const ordered = [...groups.values()].sort((left, right) => right.length - left.length);
	ordered.forEach((group, position) => {
		const batch = `b${String(position).padStart(4, "0")}`;
		for (const side of SIDES) tasks.push(() => runGroup(base, batch, group, side, run, index));
	});
	await inPool(tasks, CHILD_POOL);
	return run;
}

let runPromise: Promise<Run> | undefined;
function nativeKindRun(): Promise<Run> {
	runPromise ??= executeRun();
	return runPromise;
}

const verdicts = new Map<string, Verdict>();
async function verdict(cell: NativeCell): Promise<Verdict> {
	const run = await nativeKindRun();
	let found = verdicts.get(cell.id);
	if (!found) {
		found = verdictOf(cell, run);
		verdicts.set(cell.id, found);
	}
	return found;
}

/**
 * When set, the directory that receives `failures.jsonl`: every failure of the inventory and
 * every failing cell verdict, uncapped, one JSON object per line, written before the assertion.
 * The `OMP_TEST_` prefix survives the test preload, which removes other `OMP_` names.
 */
const FAILURES_DIR = process.env.OMP_TEST_NATIVE_KIND_FAILURES_OUT;
let failureFile: Promise<string> | undefined;
/** Cells whose verdict is in the file: the W1 and W2 rows assert a verdict their family row also asserts. */
const writtenVerdicts = new Set<string>();

/** Empties `<dir>/failures.jsonl` once per run, so the file holds this run's failures only. */
async function emptyFailureFile(dir: string): Promise<string> {
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, "failures.jsonl");
	await Bun.write(file, "");
	return file;
}

/** Appends failures to `<FAILURES_DIR>/failures.jsonl`. */
async function writeFailures(entries: readonly JsonObject[]): Promise<void> {
	const dir = FAILURES_DIR;
	if (!dir) return;
	failureFile ??= emptyFailureFile(dir);
	const file = await failureFile;
	if (entries.length === 0) return;
	await fs.appendFile(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
}

beforeAll(async () => {
	await writeFailures([]);
});

/** Asserts a cell's verdict; `context` follows its differences in the failure message. */
async function assertVerdict(cell: NativeCell, result: Verdict, context = ""): Promise<void> {
	const exception = exceptionOf(cell.id);
	if ((result.setup.length > 0 || result.differences.length > 0) && !writtenVerdicts.has(cell.id)) {
		writtenVerdicts.add(cell.id);
		await writeFailures([
			{
				row: "cell",
				id: cell.id,
				family: cell.family,
				table: exception ?? "parity",
				setup: result.setup,
				differences: result.differences,
			},
		]);
	}
	const label = exception ? `${cell.id} (${EXCEPTION_AUTHORITY[exception]})` : cell.id;
	expect(result.setup, `failed setup, not a comparison, for ${label}:\n${result.setup.join("\n")}`).toEqual([]);
	expect(result.differences, `${label} differs:\n${result.differences.join("\n")}${context}`).toEqual([]);
}

/**
 * A loader record's keys as relations to its own load, since two loads have their own numeric
 * ranks: each `?<family>=<rank>` key of the observed file shows a rank of the load's entry key
 * as `<load rank>` and any other as `<another rank>`. With them, every key family and untagged
 * key anywhere in the record, and the within-load identity the record holds.
 */
function keyRelations(cell: NativeCell, result: SideResult, record: JsonObject): JsonObject {
	const entry = path.join(result.root, entryFileOf(cell, result.root));
	const own = new Set(["mtime", "omp-context"].flatMap(family => keyRanks(record.entryKeys, entry, family)));
	const relate = (key: Json): Json => {
		if (typeof key !== "string") return key;
		const cellKey = key.split(result.root).join("<cell>");
		return cellKey.replace(KEY_PATTERN, (_match, family: string, rank: string) => {
			return `?${family}=${own.has(rank) ? "<load rank>" : "<another rank>"}`;
		});
	};
	const keys = keyUse();
	normalize(record, [], keys);
	return {
		families: [...keys.families].sort(),
		untagged: keys.untagged,
		recordKeys: Array.isArray(record.recordKeys) ? record.recordKeys.map(relate) : null,
		identity: record.identity,
	};
}

/**
 * Production-hook neutrality between an observed body and its empty-body twin, which reach the
 * same files the same way: the same key relations and identity ({@link keyRelations}). A record
 * that holds no observed identity is a failed setup, never an equal absence. It compares no
 * returned shape, which each body's own native comparison decides ({@link verdictOf}).
 */
function neutralityOf(observation: NativeCell, empty: NativeCell, run: Run): Verdict {
	const observed = run.loader.get(observation.id);
	const bare = run.loader.get(empty.id);
	const setup = [...setupOf(observation, "observed loader", observed), ...setupOf(empty, "empty loader", bare)];
	for (const [label, result] of [
		["observed loader", observed],
		["empty loader", bare],
	] as const) {
		if (result?.record && typeof result.record.identity !== "boolean") setup.push(`${label}: no observed identity`);
	}
	if (setup.length > 0 || !observed?.record || !bare?.record) return { setup, differences: [] };
	const emptyKeys = keyRelations(empty, bare, bare.record);
	const observedKeys = keyRelations(observation, observed, observed.record);
	const found: string[] = [];
	differences(emptyKeys, observedKeys, "neutrality empty -> observation", found);
	return { setup, differences: found };
}

/** A loader copy of a real native record, or its expected twin, with the keys of a load of `rank` added. */
function conformingRecord(
	cell: NativeCell,
	native: SideResult,
	expected: SideResult = native,
	rank = CONTROL_RANK,
): JsonObject {
	if (!native.record || !expected.record) throw new Error(`failed setup: no native baseline of ${cell.id}`);
	const source = normalize(expected.record, [[expected.root, native.root]], keyUse());
	if (!isJsonObject(source)) throw new Error(`failed setup: no native object of ${cell.id}`);
	const suffix = `?${keyFamilyOf(cell)}=${rank}`;
	const record: JsonObject = {
		...native.record,
		side: "loader",
		recordKeys: [`${path.join(native.root, reachedOf(cell))}${suffix}`],
		entryKeys: [`${path.join(native.root, entryFileOf(cell, native.root))}${suffix}`],
	};
	// Keep the original file hashes and configuration even when the expected values come from a twin.
	for (const name of COMPARED) {
		delete record[name];
		if (source[name] !== undefined) record[name] = source[name];
	}
	if (cell.id === MODULE_MAIN_IMPORT) {
		// A conforming loader loads the `module` target, whose namespace `route.mjs` re-exports.
		const selected = Array.isArray(record.selectedFiles) ? record.selectedFiles : [];
		record.selectedFiles = selected
			.map(file =>
				typeof file === "string"
					? file.replace(/\/node_modules\/dual\/main\.cjs$/, "/node_modules/dual/esm.js")
					: file,
			)
			.sort();
		const namespace = isJsonObject(record.value) ? record.value : {};
		const values = isJsonObject(namespace.values) ? namespace.values : {};
		record.value = { ...namespace, values: { ...values, value: MODULE_TARGET_NAMESPACE } };
	}
	return withFixtureReads(record, native.record);
}

/** One planted change of a baseline loader record, and the text of a difference that rejects it. */
type Plant = { label: string; names: string; plant: (record: JsonObject) => JsonObject };

function patchPlant(label: string, names: string, patch: JsonObject): Plant {
	return { label, names, plant: record => ({ ...record, ...patch }) };
}

function without(record: JsonObject, name: string): JsonObject {
	const copy = { ...record };
	delete copy[name];
	return copy;
}

/** The plants that `judge` lets through: each must give a difference naming its text, never a setup failure. */
function escapes(plants: readonly Plant[], record: JsonObject, judge: (planted: JsonObject) => Verdict): string[] {
	const escaped: string[] = [];
	for (const { label, names, plant } of plants) {
		// A setup refusal is never the planted failure.
		const result = judge(plant(structuredClone(record)));
		if (result.setup.length > 0) escaped.push(`${label}: failed setup (${result.setup.join("; ")})`);
		else if (!result.differences.some(difference => difference.includes(names))) {
			escaped.push(`${label}: no difference names ${names}: ${brief(result.differences)}`);
		}
	}
	return escaped;
}

/**
 * Keys that no conforming load leaves: of the other family or untagged anywhere, and, for a
 * successful graph subject, none, the plain key, another rank than the entry's, or no numeric
 * entry key of the expected family.
 */
function keyPlants(cell: NativeCell, root: string, baseline: JsonObject): Plant[] {
	const family = keyFamilyOf(cell);
	const other = family === "mtime" ? "omp-context" : "mtime";
	const file = path.join(root, reachedOf(cell));
	const entry = path.join(root, entryFileOf(cell, root));
	const plants = [
		patchPlant(`a ?${other}= key`, "key family", { recordKeys: [`${file}?${other}=${CONTROL_RANK}`] }),
		patchPlant("an untagged key", "omp-untagged", { recordKeys: [`${file}?omp-untagged=${CONTROL_RANK}`] }),
		patchPlant(`an entry key of ?${other}=`, "key family", { entryKeys: [`${entry}?${other}=${CONTROL_RANK}`] }),
	];
	if (!isGraphSubjectLoad(cell, baseline)) return plants;
	const loadKey = `${file}?${family}=${CONTROL_RANK}`;
	const otherRank = String(Number(CONTROL_RANK) + 1);
	const entryAnchor = `no ?${family}= entry key`;
	plants.push(
		patchPlant("no key of the observed file", "keys:", { recordKeys: [] }),
		patchPlant("the plain key only", "plain key", { recordKeys: [file] }),
		patchPlant("the plain key beside the load's key", "plain key", { recordKeys: [file, loadKey] }),
		patchPlant("another load's rank", "the entry's rank", { recordKeys: [`${file}?${family}=${otherRank}`] }),
		{ label: "no entryKeys field", names: entryAnchor, plant: record => without(record, "entryKeys") },
		patchPlant("an empty entry key list", entryAnchor, { entryKeys: [] }),
		patchPlant("the plain entry key only", entryAnchor, { entryKeys: [entry] }),
		patchPlant("a malformed entry rank", entryAnchor, { entryKeys: [`${entry}?${family}=x1`] }),
	);
	return plants;
}

/**
 * Changes of a captured record: no execution, another completion count, the other kind's
 * `typeof arguments`, another namespace name, default presence or value, the other identity,
 * another error or outcome, and each populated compared observable removed.
 */
function observablePlants(baseline: JsonObject): Plant[] {
	const completions = Number(baseline.completeCount) + 1;
	const plants: Plant[] = [
		patchPlant("no body and no completion", "loader.events", { events: [], bodyCount: 0, completeCount: 0 }),
		patchPlant("another completion count", "loader.completeCount", { completeCount: completions }),
	];
	const events = eventsOf(baseline);
	if (events.some(row => row.event === "body")) {
		const relabeled = events.map(row => {
			if (row.event !== "body") return row;
			return { ...row, argumentsType: row.argumentsType === "object" ? "undefined" : "object" };
		});
		plants.push(patchPlant("the other kind's typeof arguments", "argumentsType", { events: relabeled }));
	}
	for (const name of ["entry", "value"] as const) {
		const described = baseline[name];
		if (!isJsonObject(described)) continue;
		const names = Array.isArray(described.names) ? described.names : [];
		const renamed: JsonObject = { ...described, names: [...names, PLANT] };
		const flipped: JsonObject = { ...described, defaultPresent: described.defaultPresent !== true };
		plants.push(
			patchPlant(`another own name of ${name}`, `loader.${name}`, { [name]: renamed }),
			patchPlant(`the other default presence of ${name}`, `loader.${name}`, { [name]: flipped }),
		);
		const values = isJsonObject(described.values) ? described.values : {};
		const [first] = Object.keys(values);
		if (first === undefined) continue;
		const changed: JsonObject = { ...values, [first]: { type: "string", value: PLANT } };
		const revalued: JsonObject = { ...described, values: changed };
		plants.push(patchPlant(`another value of ${name}.${first}`, `loader.${name}`, { [name]: revalued }));
	}
	if (typeof baseline.identity === "boolean") {
		plants.push(patchPlant("the other identity", "loader.identity", { identity: !baseline.identity }));
	}
	const error = baseline.error;
	if (isJsonObject(error)) {
		plants.push(
			patchPlant("another error class", "loader.error.name", { error: { ...error, name: PLANT } }),
			patchPlant("another error code", "loader.error.code", { error: { ...error, code: PLANT } }),
			patchPlant("another error message", "loader.error.category", { error: { ...error, message: PLANT } }),
			{
				label: "a load that succeeds",
				names: "loader.outcome",
				plant: record => ({ ...without(record, "error"), outcome: "ok" }),
			},
		);
	} else {
		const failed: JsonObject = { outcome: "native-error", error: PLANTED_ERROR };
		plants.push(patchPlant("the error of a failed load", "loader.outcome", failed));
	}
	if (Array.isArray(baseline.selectedFiles)) {
		const selected = baseline.selectedFiles;
		const esm = selected.find(file => typeof file === "string" && file.endsWith("/node_modules/dual/esm.js"));
		if (typeof esm === "string") {
			const main = esm.replace("/esm.js", "/main.cjs");
			plants.push(
				patchPlant("main.cjs selected instead of esm.js", "loader.selectedFiles", {
					selectedFiles: selected.map(file => (file === esm ? main : file)).sort(),
				}),
				patchPlant("unused main.cjs loaded beside esm.js", "loader.selectedFiles", {
					selectedFiles: [...selected, main].sort(),
				}),
			);
		}
	}
	for (const name of COMPARED) {
		if (baseline[name] === undefined) continue;
		plants.push({ label: `no ${name}`, names: `loader.${name}`, plant: record => without(record, name) });
	}
	return plants;
}

/**
 * Rejections that the mandatory-preparation policy refuses: a success, a body first, an error
 * that names no file or carries no parse or read cause, a key of the other family, and, for an
 * entry, a joined call with another outcome.
 */
function preparationPlants(cell: NativeCell, baseline: JsonObject): Plant[] {
	const error = isJsonObject(baseline.error) ? baseline.error : {};
	const causes: Json[] = [];
	for (const link of Array.isArray(error.causes) ? error.causes : []) {
		causes.push(isJsonObject(link) ? { ...link, name: "Error", code: null } : link);
	}
	const other = keyFamilyOf(cell) === "mtime" ? "omp-context" : "mtime";
	const body: JsonObject = { event: "body", argumentsType: "undefined" };
	const uncaused: JsonObject = { ...error, name: "Error", code: null, causes };
	const keyed: JsonObject = { ...error, stack: `${String(error.stack)} ?${other}=${CONTROL_RANK}` };
	const plants: Plant[] = [
		{
			label: "a load that succeeds",
			names: "did not reject",
			plant: record => ({ ...without(record, "error"), outcome: "ok" }),
		},
		patchPlant("a body before the rejection", "a body ran", { events: [body], bodyCount: 1 }),
		patchPlant("an error that names no file", "does not name", { error: PLANTED_ERROR }),
		patchPlant("an error without a parse or read cause", "no parse or read cause", { error: uncaused }),
		patchPlant(`a ?${other}= key in the error`, "key family", { error: keyed }),
	];
	if (cell.mode === "entry") {
		const joined: JsonObject = { outcomes: ["rejected", "fulfilled"], sameError: false };
		plants.push(patchPlant("a joined call with another outcome", "joined", { joined }));
	}
	return plants;
}

afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

const CELLS = physicalNativeCells();
const FAMILIES = [...new Set(CELLS.map(cell => cell.family))].sort();
const cellById = new Map(CELLS.map(cell => [cell.id, cell]));

/** An NK-ORACLE row: an observed body, its empty-body twin reached the same way, and their returned-shape fields. */
type OraclePair = { label: string; observation: string; empty: string; shapes: readonly string[] };

const ORACLE_PAIRS: readonly OraclePair[] = [
	...(["E", "R", "entry"] as const).map(mode => ({
		label: `${mode} mode`,
		observation: `NK-ORACLE/observation-only/js/typeless/${mode}`,
		empty: `NK-ORACLE/empty/js/typeless/${mode}`,
		shapes: ["entry", "value"],
	})),
	...(["import-first", "require-first"] as const).map(order => ({
		label: `the ${order} walk order`,
		observation: `NK-ORACLE-ADDITIONAL/${order}-observation/js/typeless/entry`,
		empty: `NK-ORACLE-ADDITIONAL/${order}-empty/js/typeless/entry`,
		shapes: ["first", "second"],
	})),
];

/** The two cells of an NK-ORACLE row: its observed body and its empty body. */
function oracleCells(pair: OraclePair): [NativeCell, NativeCell] {
	const observation = cellById.get(pair.observation);
	const empty = cellById.get(pair.empty);
	if (!observation || !empty) throw new Error(`failed setup: no cells ${pair.observation} and ${pair.empty}`);
	return [observation, empty];
}

describe("native-kind cells against native Bun", () => {
	it(
		"inventories every physical native cell",
		async () => {
			const digest = inventoryDigest(CELLS);
			if (digest !== FROZEN_INVENTORY_DIGEST) await writeFailures([{ row: "inventory", digest }]);
			expect(digest).toBe(FROZEN_INVENTORY_DIGEST);
			const counts: Record<string, number> = {};
			for (const cell of CELLS) counts[cell.family] = (counts[cell.family] ?? 0) + 1;
			if (!Bun.deepEquals(counts, FROZEN_FAMILY_COUNTS)) {
				await writeFailures([{ row: "inventory", familyCounts: counts }]);
			}
			expect(counts).toEqual({ ...FROZEN_FAMILY_COUNTS });
			const tableCounts: Record<string, number> = {};
			for (const cell of CELLS) {
				const table = exceptionOf(cell.id) ?? "parity";
				tableCounts[table] = (tableCounts[table] ?? 0) + 1;
			}
			const expectedTableCounts = {
				"kind-open": 196,
				parity: 2093,
				"walk-merge": 8,
				"own-entry": 3,
				preparation: 9,
				"rejected-source": 79,
			};
			if (!Bun.deepEquals(tableCounts, expectedTableCounts)) {
				await writeFailures([{ row: "inventory", tableCounts }]);
			}
			expect(tableCounts).toEqual(expectedTableCounts);
			const run = await nativeKindRun();
			const unexecuted: string[] = [];
			for (const cell of CELLS) {
				for (const side of SIDES) if (!run[side].get(cell.id)?.record) unexecuted.push(`${side}: ${cell.id}`);
				for (const companion of companionsOf(cell)) {
					if (!run[companion.side].get(companion.id)?.record)
						unexecuted.push(`${companion.label}: ${companion.id}`);
				}
			}
			for (const kind of EXCEPTION_KINDS) {
				for (const id of Object.keys(EXCEPTIONS[kind]))
					if (!cellById.has(id)) unexecuted.push(`${kind} names no cell: ${id}`);
			}
			await writeFailures(unexecuted.map(entry => ({ row: "inventory", unexecuted: entry })));
			expect(unexecuted, `cells without a record:\n${unexecuted.slice(0, 50).join("\n")}`).toEqual([]);
			// The fact ledger and the tables name the same kind-open and walk-merge cells.
			const authorities: Readonly<Record<string, string>> = kindOpenLedger.authorities;
			const ledgerMismatch: string[] = [];
			const ledgered = new Set<string>();
			for (const [id, facts, decision, cited] of kindOpenLedger.cells) {
				const key = String(id);
				ledgered.add(key);
				const table = exceptionOf(key);
				const listed = table === "kind-open" || table === "walk-merge" ? table : "parity";
				if (!cellById.has(key)) ledgerMismatch.push(`${key}: no such cell`);
				if (listed !== decision)
					ledgerMismatch.push(`${key}: the ledger says ${decision}, the table says ${listed}`);
				if (!Array.isArray(facts) || facts.length === 0) ledgerMismatch.push(`${key}: no recorded facts`);
				for (const code of Array.isArray(cited) ? cited : [cited]) {
					if (!authorities[String(code)]) ledgerMismatch.push(`${key}: unknown authority ${String(code)}`);
				}
			}
			for (const kind of ["kind-open", "walk-merge"] as const) {
				for (const id of Object.keys(EXCEPTIONS[kind]))
					if (!ledgered.has(id)) ledgerMismatch.push(`${id}: not in the ledger`);
			}
			await writeFailures(ledgerMismatch.map(mismatch => ({ row: "inventory", ledger: mismatch })));
			expect(ledgerMismatch, ledgerMismatch.slice(0, 50).join("\n")).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);

	for (const family of FAMILIES) {
		describe(family, () => {
			for (const cell of CELLS.filter(candidate => candidate.family === family)) {
				it(cell.id, async () => assertVerdict(cell, await verdict(cell)), RUN_TIMEOUT_MS);
			}
		});
	}
});

describe("W1 and W2 strict subjects", () => {
	for (const cell of CELLS.filter(candidate => candidate.name === "W1-native")) {
		it(
			`${cell.id} keeps the frozen W1 subject and its same-mode native namespace and execution`,
			async () => {
				expect(cell.subjectSha256).toBe(W1_SUBJECT_SHA256);
				const run = await nativeKindRun();
				// A zero-body result is a failure, never a skip.
				expect(run.native.get(cell.id)?.record?.bodyCount).toBe(1);
				expect(run.loader.get(cell.id)?.record?.bodyCount).toBe(1);
				await assertVerdict(cell, await verdict(cell));
			},
			RUN_TIMEOUT_MS,
		);
	}
	for (const cell of CELLS.filter(candidate => candidate.name === "W2-native")) {
		it(
			`${cell.id} throws ReferenceError natively and through the loader`,
			async () => {
				const run = await nativeKindRun();
				const errorName = (side: Side) => {
					const error = run[side].get(cell.id)?.record?.error;
					return isJsonObject(error) ? error.name : null;
				};
				expect(errorName("native")).toBe("ReferenceError");
				expect(errorName("loader")).toBe("ReferenceError");
				await assertVerdict(cell, await verdict(cell));
			},
			RUN_TIMEOUT_MS,
		);
	}
});

describe("NK-ORACLE production-hook neutrality against the empty-body twin", () => {
	for (const pair of ORACLE_PAIRS) {
		it(
			`the observation and empty subjects get the same key relations and identity and their own native shapes in ${pair.label}`,
			async () => {
				const run = await nativeKindRun();
				const observed = run.loader.get(pair.observation);
				const bare = run.loader.get(pair.empty);
				expect(observed?.record?.bodyCount, `${pair.observation} ran no observed body`).toBe(1);
				expect(bare?.record?.bodyCount, `${pair.empty} is not an empty body`).toBe(0);
				const [observation, empty] = oracleCells(pair);
				// Equal key lists prove nothing when both are empty or plain: each record holds its load's key.
				for (const [cell, result] of [
					[observation, observed],
					[empty, bare],
				] as const) {
					if (!result) throw new Error(`failed setup: no loader record of ${cell.id}`);
					expect(contextKeyDifferences(cell, result, "loader"), `${cell.id} holds its load's key`).toEqual([]);
				}
				// The observation statement changes no key family, no rank or tag against the record's own
				// load and no within-load identity.
				const neutral = neutralityOf(observation, empty, run);
				expect(neutral.setup, `failed setup, not a comparison: ${neutral.setup.join("; ")}`).toEqual([]);
				expect(neutral.differences, neutral.differences.join("\n")).toEqual([]);
				// Native Bun can give the two bodies different returned shapes, such as a `default` on one only.
				// A failure below shows how this Bun's native expectations of the two bodies differ.
				const nativeShape = (cell: NativeCell): JsonObject => {
					const expected = expectationOf(cell, run);
					if (!expected?.record) throw new Error(`failed setup: no native expectation of ${cell.id}`);
					return cellView(expected, expected.record, twinRenames(cell));
				};
				const before = nativeShape(empty);
				const after = nativeShape(observation);
				const shapeDifference: string[] = [];
				for (const name of pair.shapes) {
					differences(before[name], after[name], `native empty -> observation.${name}`, shapeDifference);
				}
				const context = `\nnative shape differences between the bodies:\n${shapeDifference.join("\n") || "none"}`;
				// Each body's shape is its own same-mode native expectation's, in both walk orders.
				for (const cell of [observation, empty]) await assertVerdict(cell, await verdict(cell), context);
			},
			RUN_TIMEOUT_MS,
		);
	}
});

describe("native-kind comparator negative controls", () => {
	/** Each row names the compared fields its captured baseline must populate before any plant runs. */
	const CONTROLS: readonly (readonly [string, Side | "native-twin", readonly (typeof COMPARED)[number][]])[] = [
		[
			"NK-EXT/neutral/mjs/none/E",
			"native",
			["outcome", "events", "bodyCount", "completeCount", "entry", "value", "identity", "extra", "unhandled"],
		],
		["NK-EXT/cjs/cjs/none/R", "native", ["entry", "value", "identity"]],
		["NK-EXT/neutral/mjs/none/entry", "native", ["entry", "value", "identity"]],
		["NK-STRICT/W2-native/cjs/typeless/E", "native", ["error"]],
		["NK-ES/pending-settled/js/typeless/entry", "native", ["pendingRequire", "settledRequire"]],
		["RF-DEFAULT/add-default/mjs/typeless/E", "native", ["lazy"]],
		["RF-NONMEMBER/bom-target-True/mjs/typeless/E", "native", ["nonmemberInvoked"]],
		["RF-MANIFEST/module-repaired/js/module/E-jsonc", "native", ["repaired", "manifestRead", "jsonc"]],
		["RF-WORKSPACE/nul-ancestor/mjs/typeless/E", "native", ["workspaceScan"]],
		["NK-ORACLE-ADDITIONAL/import-first-observation/js/typeless/entry", "native-twin", ["first", "second"]],
		[MODULE_MAIN_IMPORT, "native", ["selectedFiles"]],
		["NK-ORACLE/observation-only/js/typeless/E", "native-twin", ["entry", "value"]],
		["RF-PREP/called/mjs/typeless/entry", "loader", []],
		["RF-PARSER/duplicate-default/js/typeless/entry", "loader", []],
	];
	it("plants every compared observable", () => {
		const covered = new Set(CONTROLS.flatMap(([, base, fields]) => (base === "loader" ? [] : fields)));
		expect(
			COMPARED.filter(name => !covered.has(name)),
			"compared fields without a planted control",
		).toEqual([]);
	});
	for (const [id, base, fields] of CONTROLS) {
		const from = base === "loader" ? "its loader record" : `a conforming copy of its ${base} record`;
		it(
			`verdictOf rejects each planted observable of ${from} for ${id}`,
			async () => {
				const run = await nativeKindRun();
				const cell = cellById.get(id);
				const native = run.native.get(id);
				const side = run[base === "loader" ? "loader" : "native"].get(id);
				if (!cell || !native?.record || !side?.record) throw new Error(`failed setup: no record of ${id}`);
				const expected = base === "native-twin" ? run.native.get(`${id}${TWIN_SUFFIX}`) : native;
				if (!expected?.record) throw new Error(`failed setup: no expected record of ${id}`);
				const baseline = base === "loader" ? side.record : conformingRecord(cell, native, expected);
				for (const name of fields) expect(baseline[name], `${id} populates ${name}`).not.toBeUndefined();
				const loader = new Map<string, SideResult>([[id, { ...side, record: baseline }]]);
				if (base === "native-twin" && exceptionOf(id) === "walk-merge") {
					// Both walk orders start from native twins, not from a possibly wrong loader companion.
					const other = otherOrder(cell);
					const otherNative = run.native.get(other.id);
					const otherTwin = run.native.get(`${id}${TWIN_SUFFIX}${OTHER_ORDER_SUFFIX}`);
					if (!otherNative?.record || !otherTwin?.record) {
						throw new Error(`failed setup: no other-order native records of ${id}`);
					}
					loader.set(`${id}${OTHER_ORDER_SUFFIX}`, {
						...otherNative,
						record: conformingRecord(other, otherNative, otherTwin),
					});
				}
				const control = (target: string, record: JsonObject): Verdict => {
					const mutated = new Map(loader);
					const original = mutated.get(target);
					if (!original) throw new Error(`failed setup: no control record of ${target}`);
					mutated.set(target, { ...original, record });
					return verdictOf(cell, { native: run.native, loader: mutated, children: run.children });
				};
				const clean = control(id, baseline);
				expect(clean.setup, `failed setup, not a control: ${clean.setup.join("; ")}`).toEqual([]);
				expect(clean.differences, `unplanted: ${clean.differences.join("; ")}`).toEqual([]);
				for (const [target, captured] of loader) {
					const record = captured.record;
					if (!record) throw new Error(`failed setup: no control record of ${target}`);
					const plants =
						base === "loader"
							? preparationPlants(cell, record)
							: [...keyPlants(cell, captured.root, record), ...observablePlants(record)];
					const escaped = escapes(plants, record, planted => control(target, planted));
					expect(plants.length, `${target} has planted observables`).toBeGreaterThan(0);
					expect(escaped, `${escaped.length} of ${plants.length} plants of ${target} passed verdictOf`).toEqual(
						[],
					);
				}
			},
			RUN_TIMEOUT_MS,
		);
	}
	it(
		"verdictOf reports a pending-state record's own failed setup on either side, never a comparison",
		async () => {
			const run = await nativeKindRun();
			const id = "NK-ES/pending-settled/js/typeless/entry";
			const cell = cellById.get(id);
			const native = run.native.get(id);
			if (!cell || !native?.record) throw new Error(`failed setup: no record of ${id}`);
			const conforming = conformingRecord(cell, native);
			// A child that finds no single key of the pending record requires nothing and says why.
			const unkeyed = (record: JsonObject): JsonObject => {
				const copy: JsonObject = { ...record, setup: [PLANT] };
				for (const name of ["pendingKey", "pendingRequire", "settledRequire"]) delete copy[name];
				return copy;
			};
			const runs: Record<Side, Run> = {
				native: {
					native: new Map(run.native).set(id, { ...native, record: unkeyed(native.record) }),
					loader: new Map<string, SideResult>([[id, { ...native, record: conforming }]]),
					children: run.children,
				},
				loader: {
					native: run.native,
					loader: new Map<string, SideResult>([[id, { ...native, record: unkeyed(conforming) }]]),
					children: run.children,
				},
			};
			for (const side of SIDES) {
				const result = verdictOf(cell, runs[side]);
				expect(result.setup, `the ${side} record's failed setup`).toEqual([`${side}: ${PLANT}`]);
				expect(result.differences, `the ${side} record was compared`).toEqual([]);
			}
		},
		RUN_TIMEOUT_MS,
	);
	/** The rank of the empty body's conforming copy in an NK-ORACLE control: another load's rank. */
	const EMPTY_RANK = String(Number(CONTROL_RANK) + 1);
	/**
	 * Conforming copies of both bodies of an NK-ORACLE row and of their other walk order, each body
	 * at its own load's rank, after the clean copies pass their native and neutrality comparisons.
	 */
	const oracleControl = (run: Run, pair: OraclePair) => {
		const [observation, empty] = oracleCells(pair);
		const loader = new Map<string, SideResult>();
		/** The body whose own native comparison reads each copy. */
		const owners = new Map<string, NativeCell>();
		for (const [cell, rank] of [
			[observation, CONTROL_RANK],
			[empty, EMPTY_RANK],
		] as const) {
			const native = run.native.get(cell.id);
			const expected = expectationOf(cell, run);
			if (!native?.record || !expected?.record) throw new Error(`failed setup: no native records of ${cell.id}`);
			loader.set(cell.id, { ...native, record: conformingRecord(cell, native, expected, rank) });
			owners.set(cell.id, cell);
			if (exceptionOf(cell.id) !== "walk-merge") continue;
			// The other walk order also starts from its native twin, not from a possibly wrong loader companion.
			const other = otherOrder(cell);
			const otherNative = run.native.get(other.id);
			const otherTwin = run.native.get(`${cell.id}${TWIN_SUFFIX}${OTHER_ORDER_SUFFIX}`);
			if (!otherNative?.record || !otherTwin?.record) {
				throw new Error(`failed setup: no other-order native records of ${cell.id}`);
			}
			const id = `${cell.id}${OTHER_ORDER_SUFFIX}`;
			loader.set(id, { ...otherNative, record: conformingRecord(other, otherNative, otherTwin, rank) });
			owners.set(id, cell);
		}
		/** The run with `target`'s copy replaced by `record`. */
		const withCopy = (target: string, record: JsonObject): Run => {
			const records = new Map(loader);
			const original = records.get(target);
			if (!original) throw new Error(`failed setup: no control record of ${target}`);
			records.set(target, { ...original, record });
			return { ...run, loader: records };
		};
		for (const cell of [observation, empty]) {
			const clean = verdictOf(cell, { ...run, loader });
			expect(clean.setup, `failed setup, not a control: ${clean.setup.join("; ")}`).toEqual([]);
			expect(clean.differences, `unplanted: ${clean.differences.join("; ")}`).toEqual([]);
		}
		const neutral = neutralityOf(observation, empty, { ...run, loader });
		expect(neutral.setup, `failed setup, not a control: ${neutral.setup.join("; ")}`).toEqual([]);
		expect(neutral.differences, `unplanted: ${neutral.differences.join("; ")}`).toEqual([]);
		return { observation, empty, loader, owners, withCopy };
	};
	it(
		"verdictOf rejects a planted default presence on each NK-ORACLE body's conforming copy",
		async () => {
			const run = await nativeKindRun();
			const escaped: string[] = [];
			for (const pair of ORACLE_PAIRS) {
				const { loader, owners, withCopy } = oracleControl(run, pair);
				for (const [target, captured] of loader) {
					const owner = owners.get(target);
					const record = captured.record;
					if (!owner || !record) throw new Error(`failed setup: no control record of ${target}`);
					const plants = pair.shapes.map(name => {
						const described = record[name];
						if (!isJsonObject(described)) throw new Error(`failed setup: ${target} populates no ${name}`);
						const flipped: JsonObject = { ...described, defaultPresent: described.defaultPresent !== true };
						const label = `${target}: the other default presence of ${name}`;
						return patchPlant(label, `loader.${name}.defaultPresent`, { [name]: flipped });
					});
					escaped.push(...escapes(plants, record, copy => verdictOf(owner, withCopy(target, copy))));
				}
			}
			expect(escaped, `${escaped.length} planted default presences passed verdictOf`).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);
	it(
		"the neutrality comparison rejects another key family or load rank on each NK-ORACLE observed body",
		async () => {
			const run = await nativeKindRun();
			const escaped: string[] = [];
			for (const pair of ORACLE_PAIRS) {
				const { observation, empty, loader, withCopy } = oracleControl(run, pair);
				const target = observation.id;
				const captured = loader.get(target);
				if (!captured?.record) throw new Error(`failed setup: no control record of ${target}`);
				const record = captured.record;
				const family = keyFamilyOf(observation);
				const other = family === "mtime" ? "omp-context" : "mtime";
				const file = path.join(captured.root, reachedOf(observation));
				const entry = path.join(captured.root, entryFileOf(observation, captured.root));
				const plants = [
					patchPlant(`${pair.label}: a ?${other}= load`, "neutrality empty -> observation.families", {
						recordKeys: [`${file}?${other}=${CONTROL_RANK}`],
						entryKeys: [`${entry}?${other}=${CONTROL_RANK}`],
					}),
					patchPlant(`${pair.label}: the empty body's rank`, "neutrality empty -> observation.recordKeys", {
						recordKeys: [`${file}?${family}=${EMPTY_RANK}`],
					}),
				];
				escaped.push(...escapes(plants, record, copy => neutralityOf(observation, empty, withCopy(target, copy))));
			}
			expect(escaped, `${escaped.length} planted keys passed the neutrality comparison`).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);
});

describe("NC-REVISION persistent extension_parse_cache", () => {
	// dep.js and dep.jsx carry an explicit ES export, so their kind is ES before and after the
	// native-kind facts: each row tests the cache, not a kind-open classification.
	const DEP = "export const value = 42;\n";
	/** The cache key layout of revision 9, the analysis revision before the native-kind facts. */
	const revisionNineKey = (extension: string, source: string) => `3:9:${extension}:${Bun.hash(source).toString(16)}`;
	const REVISION_NINE_ANALYSIS = JSON.stringify({
		references: [],
		createRequireCallees: [],
		factoryValues: [],
		importMetaRequires: [],
		exportedRequires: [],
		computedImports: [],
		builtinGetterCalls: [],
		reexports: [],
		starReexports: [],
		localExports: [],
		importedCalls: [],
		hostRequires: [],
		declaresRequire: false,
		usesGlobalRequire: false,
		escapesRequire: false,
	});
	type Row = { cache_key: string; source_type: string; references: string; commonjs_syntax: number };
	type CacheFixture = {
		dir: string;
		env: Record<string, string>;
		entryJs: string;
		entryJsx: string;
		database: string;
	};

	async function fixture(): Promise<CacheFixture> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-kind-cache-")));
		roots.push(dir);
		const extension = path.join(dir, "extension");
		await Bun.write(path.join(extension, "package.json"), '{"name":"nc-revision"}\n');
		await Bun.write(path.join(extension, "dep.js"), DEP);
		await Bun.write(path.join(extension, "dep.jsx"), DEP);
		await Bun.write(
			path.join(extension, "entry-js.mjs"),
			'import { value } from "./dep.js";\nexport const result = value;\n',
		);
		await Bun.write(
			path.join(extension, "entry-jsx.mjs"),
			'import { value } from "./dep.jsx";\nexport const result = value;\n',
		);
		for (const name of ["home", "tmp", "cache"]) await fs.mkdir(path.join(dir, name), { recursive: true });
		// The resolver puts the cache under XDG_CACHE_HOME only when `<XDG_CACHE_HOME>/omp` exists,
		// as the existing cache test's layout does; otherwise it goes under HOME's `.omp`.
		await fs.mkdir(path.join(dir, "cache", "omp", "cache"), { recursive: true });
		const env: Record<string, string> = {
			PATH: "/usr/bin:/bin",
			HOME: path.join(dir, "home"),
			TMPDIR: path.join(dir, "tmp"),
			XDG_CACHE_HOME: path.join(dir, "cache"),
			NO_COLOR: "1",
			TZ: "UTC",
			LC_ALL: "C.UTF-8",
		};
		return {
			dir,
			env,
			entryJs: path.join(extension, "entry-js.mjs"),
			entryJsx: path.join(extension, "entry-jsx.mjs"),
			database: path.join(dir, "cache", "omp", "cache", "legacy-pi-extension-cache.db"),
		};
	}

	async function probe(
		cache: CacheFixture,
		entry: string,
	): Promise<{ result?: Json; error?: string; parsed: string[] }> {
		const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", PROBE_PATH, entry], {
			cwd: cache.dir,
			env: cache.env,
			stdout: "pipe",
			stderr: "pipe",
			timeout: 120_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		const printed: Json = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
		if (!isJsonObject(printed) || !Array.isArray(printed.parsed))
			throw new Error(`failed setup: the probe printed ${stdout}`);
		return {
			result: printed.result,
			error: typeof printed.error === "string" ? printed.error : undefined,
			parsed: printed.parsed.map(String),
		};
	}

	async function rows(cache: CacheFixture): Promise<Row[]> {
		try {
			await fs.access(cache.database);
		} catch {
			throw new Error(`failed setup: the probe wrote no parse cache at ${cache.database}`);
		}
		const db = new Database(cache.database, { readonly: true });
		try {
			return db
				.query<Row, []>("SELECT cache_key, source_type, [references], commonjs_syntax FROM extension_parse_cache")
				.all();
		} finally {
			db.close();
		}
	}

	it("does not reuse a revision-9 row of an unchanged source and keeps that row", async () => {
		const cache = await fixture();
		const seed = new Database(cache.database, { create: true });
		const seeded: Row = {
			cache_key: revisionNineKey(".js", DEP),
			source_type: "script",
			references: REVISION_NINE_ANALYSIS,
			commonjs_syntax: 1,
		};
		try {
			seed.run(
				"CREATE TABLE extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)",
			);
			seed.run("PRAGMA user_version = 3");
			// A valid revision-9 analysis that calls dep.js a CommonJS script, which its explicit export contradicts.
			seed.run("INSERT INTO extension_parse_cache VALUES (?, ?, ?, ?)", [
				seeded.cache_key,
				seeded.source_type,
				seeded.references,
				seeded.commonjs_syntax,
			]);
		} finally {
			seed.close();
		}
		const loaded = await probe(cache, cache.entryJs);
		expect(loaded.error).toBeUndefined();
		expect(loaded.result).toBe(42);
		expect(loaded.parsed).toContain(DEP);
		expect((await rows(cache)).find(row => row.cache_key === seeded.cache_key)).toEqual(seeded);
	}, 240_000);

	it("parses again when the current row of a source holds corrupt JSON", async () => {
		const cache = await fixture();
		const cold = await probe(cache, cache.entryJs);
		expect(cold.result).toBe(42);
		expect(cold.parsed).toContain(DEP);
		const suffix = `:.js:${Bun.hash(DEP).toString(16)}`;
		const current = (await rows(cache)).filter(row => row.cache_key.endsWith(suffix));
		expect(current.length, "the cold load wrote one row for dep.js").toBe(1);
		const db = new Database(cache.database);
		try {
			db.run("UPDATE extension_parse_cache SET [references] = '{' WHERE cache_key = ?", [
				current[0]?.cache_key ?? "",
			]);
		} finally {
			db.close();
		}
		const repaired = await probe(cache, cache.entryJs);
		expect(repaired.result).toBe(42);
		expect(repaired.parsed).toContain(DEP);
	}, 240_000);

	it("reuses a warm row without parsing", async () => {
		const cache = await fixture();
		const cold = await probe(cache, cache.entryJs);
		expect(cold.result).toBe(42);
		expect(cold.parsed).toContain(DEP);
		const warm = await probe(cache, cache.entryJs);
		expect(warm.result).toBe(42);
		expect(warm.parsed).toEqual([]);
	}, 240_000);

	it("keeps the .js and .jsx rows of the same bytes apart", async () => {
		const cache = await fixture();
		expect((await probe(cache, cache.entryJs)).result).toBe(42);
		const jsx = await probe(cache, cache.entryJsx);
		expect(jsx.result).toBe(42);
		// The .js row of the same bytes does not answer the .jsx source.
		expect(jsx.parsed).toContain(DEP);
		const hash = Bun.hash(DEP).toString(16);
		const keys = (await rows(cache)).map(row => row.cache_key);
		expect(keys.filter(key => key.endsWith(`:.js:${hash}`)).length).toBe(1);
		expect(keys.filter(key => key.endsWith(`:.jsx:${hash}`)).length).toBe(1);
	}, 240_000);
});

describe("CACHE-SPAN stored analysis spans at SQLite and memory admission", () => {
	// Each case is an extension of its own whose subject has its own bytes and cache key, so one child
	// loads every case of an admission in turn. The SQLite cases share one cache: a cold child writes
	// each subject's row, the test plants into those rows, and an admission child loads every entry
	// again. The memory cases run in one child whose SQLite cache cannot open, so an analysis that the
	// loader drops from memory can only come back from the parser.
	const INVENTORY = "cached analysis inventories every stored edit-span family";
	/** The stored span families that the plan names, in its order. */
	const FROZEN_SPAN_FAMILIES = [
		"references[].start/end",
		"references[].runtimeImport.call/options",
		"createRequireCallees[]",
		"factoryValues[]",
		"builtinGetterCalls[]",
		"importMetaRequires[]",
		"computedImports[].call/source/options",
		"importedCalls[].start/end",
		"commonJsMetaSpans[]",
		"kindFacts.commonJsWrapper",
		"parserDiagnostics[].at",
	] as const;
	/** The corruptible spans of each family's subject, by the labels that the row names use. */
	const FROZEN_TARGETS: Readonly<Record<string, string[]>> = {
		"references[].start/end": ["span"],
		"references[].runtimeImport.call/options": ["call", "options"],
		"createRequireCallees[]": ["span"],
		"factoryValues[]": ["span"],
		"builtinGetterCalls[]": ["span"],
		"importMetaRequires[]": ["span"],
		"computedImports[].call/source/options": ["call", "source", "options"],
		"importedCalls[].start/end": ["span"],
		"commonJsMetaSpans[]": ["span"],
		"kindFacts.commonJsWrapper": ["span"],
		"parserDiagnostics[].at": ["at"],
	};
	const FROZEN_SPAN_CORRUPTIONS = [
		"negative",
		"reversed",
		"fractional",
		"non-finite",
		"outside the source",
		"inconsistent nesting",
	] as const;
	const FROZEN_JSX_COMMENTS_CORRUPTIONS = [
		"not an array",
		"a member that is not a string",
		"an entry without @jsx",
		"an entry absent from the source",
	] as const;
	/** Each family's stored numbers, as JSON paths in which `[]` stands for any array index. */
	const STORED_OFFSET_PATHS: Readonly<Record<string, readonly string[]>> = {
		"references[].start/end": ["references[].start", "references[].end"],
		"references[].runtimeImport.call/options": [
			"references[].runtimeImport.call.start",
			"references[].runtimeImport.call.end",
			"references[].runtimeImport.options.start",
			"references[].runtimeImport.options.end",
		],
		"createRequireCallees[]": ["createRequireCallees[].start", "createRequireCallees[].end"],
		"factoryValues[]": ["factoryValues[].start", "factoryValues[].end"],
		"builtinGetterCalls[]": ["builtinGetterCalls[].start", "builtinGetterCalls[].end"],
		"importMetaRequires[]": ["importMetaRequires[].start", "importMetaRequires[].end"],
		"computedImports[].call/source/options": [
			"computedImports[].call.start",
			"computedImports[].call.end",
			"computedImports[].source.start",
			"computedImports[].source.end",
			"computedImports[].options.start",
			"computedImports[].options.end",
		],
		"importedCalls[].start/end": ["importedCalls[].start", "importedCalls[].end"],
		"commonJsMetaSpans[]": ["commonJsMetaSpans[].start", "commonJsMetaSpans[].end"],
		"kindFacts.commonJsWrapper": ["kindFacts.commonJsWrapper.start", "kindFacts.commonJsWrapper.end"],
		"parserDiagnostics[].at": ["parserDiagnostics[].at"],
	};
	/** Corruptions that cannot apply to a family, with the reason; no row is run for them. */
	const DISPOSITIONS: Readonly<Record<string, Partial<Record<SpanCorruption, string>>>> = {
		"parserDiagnostics[].at": {
			reversed: "a diagnostic stores one offset, which has no end to swap with",
			"inconsistent nesting": "a diagnostic stores one offset, which neither holds nor crosses another span",
		},
	};
	const REVISION_ROWS = {
		oldProducer:
			"the revision-12 key ignores a revision-11 row that the revision-11 producer wrote for the same source, and keeps that row",
		currentKey: "a cold load stores its analysis under the revision-12 key, which a warm load reuses without a parse",
		corruptCurrent: "a corrupt current revision-12 row is evicted and its source parsed again",
	} as const;
	const REVISION_DEP = "export const value = 42;\n";
	const REVISION_FILES: Readonly<Record<string, string>> = {
		"package.json": '{"name":"cache-span"}\n',
		"entry.mjs": 'import { value } from "./dep.js";\nexport const result = value;\n',
		"dep.js": REVISION_DEP,
	};
	/**
	 * What the revision-11 producer stores for REVISION_DEP in `.js`: every field of its analysis but
	 * `sourceType`, in the producer's order, with the facts that the source gives each.
	 */
	const REVISION_ELEVEN_ANALYSIS = JSON.stringify({
		references: [],
		createRequireCallees: [],
		factoryValues: [],
		importMetaRequires: [],
		exportedRequires: [],
		computedImports: [],
		builtinGetterCalls: [],
		reexports: [],
		starReexports: [],
		localExports: [],
		importedCalls: [],
		hostRequires: [],
		declaresRequire: false,
		usesGlobalRequire: false,
		escapesRequire: false,
		hasImportMeta: false,
		commonJsMetaSpans: [],
		strictDirective: false,
		hasJsx: false,
		kindFacts: {
			esExport: true,
			commonJsExport: false,
			commonJsImport: false,
			importDeclaration: false,
			imports: [],
			dynamicImport: false,
			importMeta: false,
			topLevelAwait: false,
			topLevelThis: false,
			withStatement: false,
			topLevelReturn: false,
			strictDirective: false,
			hasJsx: false,
			nativeEmpty: false,
			moduleShadows: [],
			ambientUses: [],
			deadMarker: false,
			namedCommonJsExports: false,
			deoptimizedCommonJsExports: false,
			shebang: false,
			pragma: "none",
			commonJsWrapper: null,
		},
		parserDiagnostics: [],
	});
	const CACHE_SPAN_CHILD_TIMEOUT_MS = 900_000;
	const ADMISSION_LABEL: Readonly<Record<Admission, string>> = { sqlite: "SQLite", memory: "memory" };

	type SpanRow = { name: string; admission: Admission; plant: SpanPlant; evicted: boolean };
	type CaseRun = { id: string; row: SpanRow; fixture: CaseFixture; entry: string; subject: string; source: string };
	type Row = { cache_key: string; source_type: string; references: string; commonjs_syntax: number };
	type ProbeEnvironment = { dir: string; database: string; env: Record<string, string> };

	const corruptedName = (subject: string, corruption: string, admission: Admission) =>
		`${subject} corrupted ${corruption} at ${ADMISSION_LABEL[admission]} admission: evicted, parsed again, equal to a cold parse`;
	const validName = (family: string, admission: Admission) =>
		`${family} valid row at ${ADMISSION_LABEL[admission]} admission: admitted without a parse, equal to a cold parse`;
	const zeroLengthName = (admission: Admission) =>
		`a valid zero-length span at ${ADMISSION_LABEL[admission]} admission: admitted without a parse, equal to a cold parse`;
	const spanSubject = (family: string, target: string | null) =>
		target === null || (FROZEN_TARGETS[family]?.length ?? 0) < 2 ? family : `${family} ${target}`;

	const ROWS: SpanRow[] = [];
	for (const admission of ADMISSIONS) {
		for (const family of SPAN_FAMILIES) {
			const plant: SpanPlant = { kind: "none", family: family.name };
			ROWS.push({ name: validName(family.name, admission), admission, plant, evicted: false });
			for (const corruption of SPAN_CORRUPTIONS) {
				if (DISPOSITIONS[family.name]?.[corruption] !== undefined) continue;
				const nesting = corruption === "inconsistent nesting";
				for (const target of nesting ? [null] : Object.keys(family.targets)) {
					ROWS.push({
						name: corruptedName(spanSubject(family.name, target), corruption, admission),
						admission,
						plant: { kind: "span", family: family.name, target, corruption },
						evicted: true,
					});
				}
			}
		}
		ROWS.push({
			name: validName(JSX_COMMENTS_FAMILY.name, admission),
			admission,
			plant: { kind: "none", family: JSX_COMMENTS_FAMILY.name },
			evicted: false,
		});
		for (const corruption of JSX_COMMENTS_CORRUPTIONS) {
			ROWS.push({
				name: corruptedName(JSX_COMMENTS_FAMILY.name, corruption, admission),
				admission,
				plant: { kind: "jsx", corruption },
				evicted: true,
			});
		}
		ROWS.push({ name: zeroLengthName(admission), admission, plant: { kind: "zero-length" }, evicted: false });
	}

	/** The row names that the frozen tables call for, whatever the fixture module holds. */
	function expectedRowNames(): Set<string> {
		const names = new Set<string>([INVENTORY, ...Object.values(REVISION_ROWS)]);
		for (const admission of ["sqlite", "memory"] as const) {
			for (const family of FROZEN_SPAN_FAMILIES) {
				names.add(validName(family, admission));
				for (const corruption of FROZEN_SPAN_CORRUPTIONS) {
					if (DISPOSITIONS[family]?.[corruption] !== undefined) continue;
					const targets = corruption === "inconsistent nesting" ? [null] : (FROZEN_TARGETS[family] ?? []);
					for (const target of targets) {
						names.add(corruptedName(spanSubject(family, target), corruption, admission));
					}
				}
			}
			names.add(validName("kindFacts.jsxComments", admission));
			for (const corruption of FROZEN_JSX_COMMENTS_CORRUPTIONS) {
				names.add(corruptedName("kindFacts.jsxComments", corruption, admission));
			}
			names.add(zeroLengthName(admission));
		}
		return names;
	}

	const declared = new Set<string>();
	function row(name: string, test: () => Promise<void>): void {
		declared.add(name);
		it(name, test, RUN_TIMEOUT_MS);
	}

	let rootPromise: Promise<string> | undefined;
	function cacheSpanRoot(): Promise<string> {
		rootPromise ??= fs.mkdtemp(path.join(os.tmpdir(), "omp-cache-span-")).then(async dir => {
			const root = await fs.realpath(dir);
			roots.push(root);
			return root;
		});
		return rootPromise;
	}

	async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
		for (const [name, text] of Object.entries(files)) await Bun.write(path.join(dir, name), text);
	}

	let layoutPromise: Promise<Map<string, CaseRun>> | undefined;
	function layout(): Promise<Map<string, CaseRun>> {
		layoutPromise ??= writeLayout();
		return layoutPromise;
	}
	async function writeLayout(): Promise<Map<string, CaseRun>> {
		const root = await cacheSpanRoot();
		const cases = new Map<string, CaseRun>();
		for (const [index, spanRow] of ROWS.entries()) {
			const fixture = fixtureOf(spanRow.plant);
			const dir = path.join(root, "cases", spanRow.admission, String(index));
			const source = `${fixture.files[fixture.subject]}// cache-span case ${spanRow.admission} ${index}\n`;
			await writeFiles(dir, { ...fixture.files, [fixture.subject]: source });
			cases.set(spanRow.name, {
				id: `${spanRow.admission}-${index}`,
				row: spanRow,
				fixture,
				entry: path.join(dir, "entry.mjs"),
				subject: path.join(dir, fixture.subject),
				source,
			});
		}
		return cases;
	}

	function casesOf(cases: Map<string, CaseRun>, admission: Admission): CaseRun[] {
		return [...cases.values()].filter(item => item.row.admission === admission);
	}

	function caseOf(cases: Map<string, CaseRun>, name: string): CaseRun {
		const item = cases.get(name);
		if (!item) throw new Error(`failed setup: no CACHE-SPAN case for ${name}`);
		return item;
	}

	function probeCase(item: CaseRun, withPlant: boolean): ProbeCase {
		return { id: item.id, entry: item.entry, subject: item.subject, ...(withPlant ? { plant: item.row.plant } : {}) };
	}

	/** The cache key's tail for a subject: its extension and the hash of its bytes, under any revision. */
	function keySuffix(subject: string, source: string): string {
		return `:${path.extname(subject).toLowerCase()}:${Bun.hash(source).toString(16)}`;
	}

	function rowOf(rows: readonly Row[], suffix: string): Row | undefined {
		const matching = rows.filter(stored => stored.cache_key.endsWith(suffix));
		return matching.length === 1 ? matching[0] : undefined;
	}

	/**
	 * A child's directories, with the parse cache under `XDG_CACHE_HOME` as NC-REVISION lays it out.
	 * Without `sqlite`, a directory stands where the database file belongs, so the loader cannot open
	 * its SQLite cache and keeps analyses in memory only.
	 */
	async function probeEnvironment(name: string, sqlite: boolean): Promise<ProbeEnvironment> {
		const dir = path.join(await cacheSpanRoot(), name);
		const cache = path.join(dir, "cache", "omp", "cache");
		for (const directory of [path.join(dir, "home"), path.join(dir, "tmp"), cache]) {
			await fs.mkdir(directory, { recursive: true });
		}
		const database = path.join(cache, "legacy-pi-extension-cache.db");
		if (!sqlite) await fs.mkdir(database);
		return {
			dir,
			database,
			env: {
				PATH: "/usr/bin:/bin",
				HOME: path.join(dir, "home"),
				TMPDIR: path.join(dir, "tmp"),
				XDG_CACHE_HOME: path.join(dir, "cache"),
				NO_COLOR: "1",
				TZ: "UTC",
				LC_ALL: "C.UTF-8",
			},
		};
	}

	let planCount = 0;
	async function runProbe(environment: ProbeEnvironment, plan: ProbePlan): Promise<JsonObject> {
		planCount += 1;
		const planPath = path.join(environment.dir, `plan-${planCount}.json`);
		await Bun.write(planPath, JSON.stringify(plan));
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", "--no-install", PROBE_PATH, "--cache-span", planPath],
			{
				cwd: environment.dir,
				env: environment.env,
				stdout: "pipe",
				stderr: "pipe",
				timeout: CACHE_SPAN_CHILD_TIMEOUT_MS,
				killSignal: "SIGKILL",
			},
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const line = stdout.split("\n").findLast(text => text.startsWith('{"observations":'));
		if (exitCode !== 0 || line === undefined) {
			throw new Error(
				`failed setup: the CACHE-SPAN probe exited ${exitCode} without observations: ${stderr.slice(-2000)}`,
			);
		}
		const printed: Json = JSON.parse(line);
		if (!isJsonObject(printed) || !isJsonObject(printed.observations)) {
			throw new Error(`failed setup: the CACHE-SPAN probe printed ${line.slice(0, 500)}`);
		}
		return printed.observations;
	}

	async function readRows(database: string): Promise<Row[]> {
		try {
			await fs.access(database);
		} catch {
			throw new Error(`failed setup: the probe wrote no parse cache at ${database}`);
		}
		const db = new Database(database, { readonly: true });
		try {
			return db
				.query<Row, []>("SELECT cache_key, source_type, [references], commonjs_syntax FROM extension_parse_cache")
				.all();
		} finally {
			db.close();
		}
	}

	function loadObservation(value: Json | undefined): LoadObservation | undefined {
		if (!isJsonObject(value) || typeof value.parsedSubject !== "boolean") return undefined;
		return {
			result: value.result,
			error: typeof value.error === "string" ? value.error : undefined,
			parsedSubject: value.parsedSubject,
		};
	}

	function memoryObservation(value: Json | undefined): MemoryObservation | undefined {
		if (!isJsonObject(value)) return undefined;
		const first = loadObservation(value.first);
		const second = loadObservation(value.second);
		const { captured, populated, replaced } = value;
		if (!first || !second || typeof captured !== "boolean" || typeof populated !== "boolean") return undefined;
		if (typeof replaced !== "boolean") return undefined;
		return { first, captured, populated, second, replaced };
	}

	type SqliteCold = { environment: ProbeEnvironment; loads: JsonObject; rows: Row[] };
	let sqliteColdPromise: Promise<SqliteCold> | undefined;
	function sqliteCold(): Promise<SqliteCold> {
		sqliteColdPromise ??= runSqliteCold();
		return sqliteColdPromise;
	}
	async function runSqliteCold(): Promise<SqliteCold> {
		const items = casesOf(await layout(), "sqlite");
		const environment = await probeEnvironment("sqlite", true);
		const loads = await runProbe(environment, { mode: "loads", cases: items.map(item => probeCase(item, false)) });
		return { environment, loads, rows: await readRows(environment.database) };
	}

	type SqliteAdmission = { loads: JsonObject; rows: Row[]; written: Map<string, string> };
	let sqliteAdmissionPromise: Promise<SqliteAdmission> | undefined;
	function sqliteAdmission(): Promise<SqliteAdmission> {
		sqliteAdmissionPromise ??= runSqliteAdmission();
		return sqliteAdmissionPromise;
	}
	async function runSqliteAdmission(): Promise<SqliteAdmission> {
		const cold = await sqliteCold();
		const items = casesOf(await layout(), "sqlite");
		const written = new Map<string, string>();
		const db = new Database(cold.environment.database);
		try {
			for (const item of items) {
				if (item.row.plant.kind === "none") continue;
				const stored = rowOf(cold.rows, keySuffix(item.subject, item.source));
				if (!stored) continue;
				const analysis: Record<string, unknown> = JSON.parse(stored.references);
				const plant = plantFor(analysis, item.row.plant, item.source);
				if (!plant) continue;
				plant();
				const text = serializeStored(analysis);
				db.run("UPDATE extension_parse_cache SET [references] = ? WHERE cache_key = ?", [text, stored.cache_key]);
				written.set(item.id, text);
			}
		} finally {
			db.close();
		}
		const loads = await runProbe(cold.environment, {
			mode: "loads",
			cases: items.map(item => probeCase(item, false)),
		});
		return { loads, rows: await readRows(cold.environment.database), written };
	}

	let memoryPromise: Promise<JsonObject> | undefined;
	function memoryRun(): Promise<JsonObject> {
		memoryPromise ??= layout().then(async cases => {
			const environment = await probeEnvironment("memory", false);
			return runProbe(environment, {
				mode: "memory",
				cases: casesOf(cases, "memory").map(item => probeCase(item, true)),
			});
		});
		return memoryPromise;
	}

	function failedSetup(spanRow: SpanRow, problem: string): Error {
		return new Error(`failed setup: ${spanRow.name}: ${problem}`);
	}

	/** The cold load of a case, which every comparison starts from: a failed or warm cold load is a failed setup. */
	function coldLoad(item: CaseRun, load: LoadObservation | undefined): LoadObservation {
		if (!load || load.error !== undefined || load.result !== item.fixture.result || !load.parsedSubject) {
			throw failedSetup(item.row, `the cold load of ${item.subject} gave ${JSON.stringify(load)}`);
		}
		return load;
	}

	/**
	 * The subject's analysis must hold what the row plants into. For `kindFacts.jsxComments` that is
	 * the producer's fact under test; for every other family it is the fixture's to provide.
	 */
	function requirePopulated(spanRow: SpanRow, populated: boolean): void {
		const plant = spanRow.plant;
		if (plant.kind === "jsx" || (plant.kind === "none" && plant.family === JSX_COMMENTS_FAMILY.name)) {
			expect(
				populated,
				`${spanRow.name}: the stored kindFacts.jsxComments holds the subject's @jsx comments in source order`,
			).toBe(true);
		} else if (!populated) {
			throw failedSetup(spanRow, "the subject's analysis does not populate what the row plants into");
		}
	}

	async function sqliteRow(spanRow: SpanRow): Promise<void> {
		const item = caseOf(await layout(), spanRow.name);
		const suffix = keySuffix(item.subject, item.source);
		const cold = await sqliteCold();
		const first = coldLoad(item, loadObservation(cold.loads[item.id]));
		const coldRow = rowOf(cold.rows, suffix);
		if (!coldRow) throw failedSetup(spanRow, `the cold load wrote no single row for ${item.subject}`);
		requirePopulated(spanRow, plantFor(JSON.parse(coldRow.references), spanRow.plant, item.source) !== undefined);
		const admitted = await sqliteAdmission();
		const stored = spanRow.plant.kind === "none" ? coldRow.references : admitted.written.get(item.id);
		if (stored === undefined) throw failedSetup(spanRow, `nothing was planted into ${coldRow.cache_key}`);
		const load = loadObservation(admitted.loads[item.id]);
		if (!load) throw failedSetup(spanRow, `the admission child observed no load of ${item.entry}`);
		const after = rowOf(admitted.rows, suffix)?.references;
		if (spanRow.evicted) {
			expect(load.parsedSubject, `${spanRow.name}: the subject is parsed again`).toBe(true);
			expect(after, `${spanRow.name}: the cold parse's analysis replaces the planted row`).toBe(coldRow.references);
		} else {
			expect(load.parsedSubject, `${spanRow.name}: the stored row answers without a parse`).toBe(false);
			expect(after, `${spanRow.name}: the admitted row stays as stored`).toBe(stored);
		}
		const result = { result: load.result, error: load.error };
		expect(result, `${spanRow.name}: the load's result`).toEqual({ result: first.result, error: undefined });
	}

	async function memoryRow(spanRow: SpanRow): Promise<void> {
		const item = caseOf(await layout(), spanRow.name);
		const seen = memoryObservation((await memoryRun())[item.id]);
		if (!seen) throw failedSetup(spanRow, `the memory child observed no case ${item.id}`);
		const first = coldLoad(item, seen.first);
		if (!seen.captured) throw failedSetup(spanRow, `the loader held no analysis under the key of ${item.subject}`);
		requirePopulated(spanRow, seen.populated);
		if (spanRow.evicted) {
			expect(seen.second.parsedSubject, `${spanRow.name}: the subject is parsed again`).toBe(true);
			expect(seen.replaced, `${spanRow.name}: a new analysis replaces the planted one`).toBe(true);
		} else {
			expect(seen.second.parsedSubject, `${spanRow.name}: the held analysis answers without a parse`).toBe(false);
			expect(seen.replaced, `${spanRow.name}: the held analysis keeps its key`).toBe(false);
		}
		const result = { result: seen.second.result, error: seen.second.error };
		expect(result, `${spanRow.name}: the second load's result`).toEqual({ result: first.result, error: undefined });
	}

	/** One case of a revision row in a child environment of its own, with a fresh SQLite cache. */
	async function revisionCase(
		name: string,
		files: Readonly<Record<string, string>>,
		subject: string,
	): Promise<{ environment: ProbeEnvironment; item: ProbeCase; source: string }> {
		const environment = await probeEnvironment(name, true);
		const dir = path.join(environment.dir, "extension");
		await writeFiles(dir, files);
		const item = { id: name, entry: path.join(dir, "entry.mjs"), subject: path.join(dir, subject) };
		return { environment, item, source: files[subject] ?? "" };
	}

	async function loadOnce(environment: ProbeEnvironment, item: ProbeCase): Promise<LoadObservation> {
		const load = loadObservation((await runProbe(environment, { mode: "loads", cases: [item] }))[item.id]);
		if (!load) throw new Error(`failed setup: the probe observed no load of ${item.entry}`);
		return load;
	}

	row(INVENTORY, async () => {
		expect(SPAN_FAMILIES.map(family => family.name)).toEqual([...FROZEN_SPAN_FAMILIES]);
		const targets = Object.fromEntries(SPAN_FAMILIES.map(family => [family.name, Object.keys(family.targets)]));
		expect(targets).toEqual(FROZEN_TARGETS);
		expect(Object.keys(STORED_OFFSET_PATHS)).toEqual([...FROZEN_SPAN_FAMILIES]);
		expect([...SPAN_CORRUPTIONS]).toEqual([...FROZEN_SPAN_CORRUPTIONS]);
		expect(JSX_COMMENTS_FAMILY.name).toBe("kindFacts.jsxComments");
		expect([...JSX_COMMENTS_CORRUPTIONS]).toEqual([...FROZEN_JSX_COMMENTS_CORRUPTIONS]);
		expect([...ADMISSIONS]).toEqual(["sqlite", "memory"]);
		const misplaced: string[] = [];
		const listedFamilies: readonly string[] = FROZEN_SPAN_FAMILIES;
		const listedCorruptions: readonly string[] = FROZEN_SPAN_CORRUPTIONS;
		for (const [family, entries] of Object.entries(DISPOSITIONS)) {
			if (!listedFamilies.includes(family)) misplaced.push(`a disposition names no family: ${family}`);
			for (const corruption of Object.keys(entries)) {
				if (!listedCorruptions.includes(corruption)) misplaced.push(`${family}: no corruption ${corruption}`);
			}
		}
		for (const family of SPAN_FAMILIES) {
			const nests = DISPOSITIONS[family.name]?.["inconsistent nesting"] === undefined;
			if ((family.nesting !== undefined) !== nests) misplaced.push(`${family.name}: nesting and disposition differ`);
		}
		expect(misplaced).toEqual([]);
		expect([...declared].sort(), "declared CACHE-SPAN rows").toEqual([...expectedRowNames()].sort());
		// Every case of both admissions ran in its child.
		const cases = await layout();
		const cold = await sqliteCold();
		const memory = await memoryRun();
		const unexecuted: string[] = [];
		for (const item of casesOf(cases, "sqlite")) {
			if (!loadObservation(cold.loads[item.id])) unexecuted.push(`SQLite cold: ${item.row.name}`);
		}
		for (const item of casesOf(cases, "memory")) {
			if (!memoryObservation(memory[item.id])) unexecuted.push(`memory: ${item.row.name}`);
		}
		expect(unexecuted, "cases without an observation").toEqual([]);
		// Every number that the producer stores for any file of the fixtures is a span of a listed family.
		const listedPaths = new Set(Object.values(STORED_OFFSET_PATHS).flat());
		const unlisted = new Set<string>();
		const visit = (value: Json, at: string): void => {
			if (typeof value === "number") {
				if (!listedPaths.has(at)) unlisted.add(at);
			} else if (Array.isArray(value)) {
				for (const item of value) visit(item, `${at}[]`);
			} else if (isJsonObject(value)) {
				for (const [key, item] of Object.entries(value)) visit(item, at ? `${at}.${key}` : key);
			}
		};
		for (const stored of cold.rows) visit(JSON.parse(stored.references), "");
		expect(cold.rows.length, "the cold child stored the fixtures' analyses").toBeGreaterThan(0);
		expect([...unlisted], "stored numbers that no listed family names").toEqual([]);
	});

	for (const spanRow of ROWS) {
		row(spanRow.name, () => (spanRow.admission === "sqlite" ? sqliteRow(spanRow) : memoryRow(spanRow)));
	}

	row(REVISION_ROWS.oldProducer, async () => {
		const { environment, item } = await revisionCase("revision-11", REVISION_FILES, "dep.js");
		const seeded: Row = {
			cache_key: `3:11:.js:${Bun.hash(REVISION_DEP).toString(16)}`,
			source_type: "module",
			references: REVISION_ELEVEN_ANALYSIS,
			commonjs_syntax: 0,
		};
		const seed = new Database(environment.database, { create: true });
		try {
			seed.run(
				"CREATE TABLE extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)",
			);
			seed.run("PRAGMA user_version = 3");
			seed.run("INSERT INTO extension_parse_cache VALUES (?, ?, ?, ?)", [
				seeded.cache_key,
				seeded.source_type,
				seeded.references,
				seeded.commonjs_syntax,
			]);
		} finally {
			seed.close();
		}
		const load = await loadOnce(environment, item);
		expect(load.parsedSubject, "the revision-12 key misses the revision-11 row, so dep.js is parsed").toBe(true);
		expect({ result: load.result, error: load.error }).toEqual({ result: 42, error: undefined });
		expect(
			(await readRows(environment.database)).find(stored => stored.cache_key === seeded.cache_key),
			"the revision-11 row stays for the releases that read it",
		).toEqual(seeded);
	});

	row(REVISION_ROWS.currentKey, async () => {
		const { environment, item } = await revisionCase("revision-12-key", REVISION_FILES, "dep.js");
		const hash = Bun.hash(REVISION_DEP).toString(16);
		const cold = await loadOnce(environment, item);
		expect(cold.parsedSubject, "the first load parses dep.js").toBe(true);
		const keys = (await readRows(environment.database)).map(stored => stored.cache_key);
		expect(
			keys.filter(key => key.endsWith(`:.js:${hash}`)),
			"the key of dep.js's row",
		).toEqual([`3:12:.js:${hash}`]);
		const warm = await loadOnce(environment, item);
		expect(warm.parsedSubject, "the revision-12 row answers the next process without a parse").toBe(false);
		expect({ result: warm.result, error: warm.error }).toEqual({ result: 42, error: undefined });
	});

	row(REVISION_ROWS.corruptCurrent, async () => {
		const plant: SpanPlant = {
			kind: "span",
			family: "references[].start/end",
			target: "span",
			corruption: "negative",
		};
		const fixture = fixtureOf(plant);
		const { environment, item, source } = await revisionCase("revision-12-corrupt", fixture.files, fixture.subject);
		const cold = await loadOnce(environment, item);
		if (cold.error !== undefined || cold.result !== fixture.result || !cold.parsedSubject) {
			throw new Error(`failed setup: the cold load of ${item.subject} gave ${JSON.stringify(cold)}`);
		}
		const suffix = keySuffix(item.subject, source);
		const current = (await readRows(environment.database)).filter(stored => stored.cache_key.endsWith(suffix));
		expect(
			current.map(stored => stored.cache_key),
			"the key of the subject's current row",
		).toEqual([`3:12${suffix}`]);
		const [stored] = current;
		const analysis: Record<string, unknown> = JSON.parse(stored.references);
		const corrupt = plantFor(analysis, plant, source);
		if (!corrupt) throw new Error(`failed setup: the current row of ${item.subject} holds no reference span`);
		corrupt();
		const db = new Database(environment.database);
		try {
			db.run("UPDATE extension_parse_cache SET [references] = ? WHERE cache_key = ?", [
				serializeStored(analysis),
				stored.cache_key,
			]);
		} finally {
			db.close();
		}
		const again = await loadOnce(environment, item);
		expect(again.parsedSubject, "the corrupt current row is refused and the subject parsed again").toBe(true);
		expect(
			(await readRows(environment.database)).find(entry => entry.cache_key === stored.cache_key)?.references,
			"the cold parse's analysis replaces the corrupt row",
		).toBe(stored.references);
		expect({ result: again.result, error: again.error }).toEqual({ result: fixture.result, error: undefined });
	});
});
