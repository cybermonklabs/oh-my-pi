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
 * whose family it asserts apart. It never compares a native object with a loader object.
 *
 * Three approved loader exceptions replace parity for the exact cells listed in
 * `../fixtures/legacy-pi-native-kind/exceptions.ts`; there the native child must still give
 * the frozen native observation, and the loader must give the documented exception result.
 *
 * Children: one per side for each group of `childGroupKey`, so E and R cells of one family
 * and configuration share a child and every entry cell has a child of its own.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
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
} from "../fixtures/legacy-pi-native-kind/exceptions";

const roots: string[] = [];
const SIDES: readonly Side[] = ["native", "loader"];
/** Children that run at once. */
const CHILD_POOL = 4;
const CELL_TIMEOUT_MS = 20_000;
const CHILD_TIMEOUT_MS = 900_000;
/** The first row to run waits for every child. */
const RUN_TIMEOUT_MS = 3_600_000;
const FIXTURES = "<fixtures>";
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
/** The observables the comparison covers; identity is the within-load `value === again`. */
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
] as const;
const KEY_PATTERN = /\?(mtime|omp-context)=(\d+)/g;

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
	const keys = Object.keys(value).sort().join(",");
	if (keys === "code,message,name,stack") {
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

function verdictOf(cell: NativeCell, run: Run): Verdict {
	const native = run.native.get(cell.id);
	const loader = run.loader.get(cell.id);
	const exception = exceptionOf(cell.id);
	const twin =
		exception === "kind-open" || exception === "own-entry" ? run.native.get(`${cell.id}${TWIN_SUFFIX}`) : undefined;
	const setup = [...setupOf(cell, "native", native), ...setupOf(cell, "loader", loader)];
	if (exception === "kind-open" || exception === "own-entry") setup.push(...setupOf(cell, "native twin", twin));
	if (setup.length > 0 || !native?.record || !loader?.record) return { setup, differences: [] };
	const nativeKeys = keyUse();
	const loaderKeys = keyUse();
	const nativeView = comparable(native.record, [rootReplacement(native)], nativeKeys);
	const loaderView = comparable(loader.record, [rootReplacement(loader)], loaderKeys);
	normalize(loader.record.recordKeys ?? [], [], loaderKeys);
	const found: string[] = [];
	if (nativeKeys.families.size > 0 || nativeKeys.untagged)
		found.push("key family: a native record holds a loader key");
	const expected = cell.mode === "entry" ? "omp-context" : "mtime";
	for (const family of loaderKeys.families) {
		if (family !== expected) found.push(`key family: the loader record holds ?${family}=, expected ?${expected}=`);
	}
	if (loaderKeys.untagged) found.push("key family: a loader key holds ?omp-untagged");
	if (!exception) {
		differences(nativeView, loaderView, "native -> loader", found);
		return { setup, differences: found };
	}
	const kind: ExceptionKind = exception;
	const frozen = EXCEPTIONS[kind][cell.id];
	const observed = projection(native.record);
	if (!same(frozen, observed)) {
		found.push(
			`${kind}: the native child no longer gives the frozen observation ${brief(frozen)}; it gave ${brief(observed)}`,
		);
	}
	if (kind === "preparation") {
		const invalid = `${loader.root.split(loader.sideRoot).join(FIXTURES)}/invalid.js`;
		const error = isJsonObject(loaderView.error) ? loaderView.error : null;
		const stack = isJsonObject(loader.record.error)
			? String(normalize(loader.record.error.stack ?? "", [rootReplacement(loader)], keyUse()))
			: "";
		if (loaderView.outcome !== "native-error" || !error) found.push("preparation: the load did not fail");
		if (loaderView.bodyCount !== 0 || loaderView.completeCount !== 0) {
			found.push(`preparation: a body ran before the load failed: ${brief(loaderView.events)}`);
		}
		if (!String(error?.category ?? "").includes(invalid) && !stack.includes(invalid)) {
			found.push(`preparation: the error does not name ${invalid}: ${brief(error)}`);
		}
		return { setup, differences: found };
	}
	if (!twin?.record) return { setup: ["native twin: no record"], differences: [] };
	const replacements: (readonly [string, string])[] = [[twin.root, native.root]];
	if (kind === "kind-open") replacements.push(["subject.cjs", path.basename(reachedOf(cell))]);
	replacements.push(rootReplacement(twin));
	const twinView = comparable(twin.record, replacements, keyUse());
	differences(twinView, loaderView, `${kind} twin -> loader`, found);
	return { setup, differences: found };
}

/** A fixture tree to write: its files, its subject and the file whose kind the cell observes. */
type Placement = { files: Readonly<Record<string, string>>; subject: string; reached: string };

/** The files of a native exception twin: the reached file run as CommonJS (`.cjs`), or the package typed `module`. */
function twinPlacement(cell: NativeCell, kind: ExceptionKind): Placement {
	if (kind === "own-entry") {
		const manifest = cell.files["package.json"] ?? "";
		return {
			files: { ...cell.files, "package.json": manifest.replace('"type":"commonjs"', '"type":"module"') },
			subject: cell.subject,
			reached: cell.subject,
		};
	}
	const original = path.basename(reachedOf(cell));
	const rename = (name: string) =>
		path.basename(name) === original ? `${name.slice(0, -original.length)}subject.cjs` : name;
	const files: Record<string, string> = {};
	for (const [name, text] of Object.entries(cell.files)) {
		files[rename(name)] = path.basename(name) === original ? text : text.split(original).join("subject.cjs");
	}
	return { files, subject: rename(cell.subject), reached: rename(reachedOf(cell)) };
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

function runnerSource(spec: ChildSpec): string {
	const lines = [`import { runNativeKindChild } from ${JSON.stringify(CHILD_PATH)};`];
	if (spec.side === "loader") lines.push(`import { loadLegacyPiModule } from ${JSON.stringify(LOADER_PATH)};`);
	lines.push(
		`await runNativeKindChild(${JSON.stringify(spec)}, ${spec.side === "loader" ? "loadLegacyPiModule" : "null"});`,
		"",
	);
	return lines.join("\n");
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
		const placement: Placement = { files: cell.files, subject: cell.subject, reached: reachedOf(cell) };
		await materialize(cell, root, placement);
		const cellPlan = plan(cell, cell.id, root, placement);
		if (side === "loader") {
			const entry = loaderEntryOf(cell, root);
			if (entry) {
				if (entry.text !== undefined) await Bun.write(path.join(root, entry.file), entry.text);
				cellPlan.loaderEntry = { file: entry.file, take: entry.take };
			}
			if (cell.manifestVariant === "repaired") {
				await Bun.write(
					path.join(root, REPAIRED_ENTRY),
					'import * as value from "./nested/repaired.js";export {value};\n',
				);
			}
		}
		plans.push(cellPlan);
		placed.push({ id: cell.id, root, files: cell.files });
		const kind = exceptionOf(cell.id);
		if (side === "native" && (kind === "kind-open" || kind === "own-entry")) {
			const twin = twinPlacement(cell, kind);
			const twinRoot = `${root}-twin`;
			await materialize(cell, twinRoot, twin);
			plans.push(plan(cell, `${cell.id}${TWIN_SUFFIX}`, twinRoot, twin));
			placed.push({ id: `${cell.id}${TWIN_SUFFIX}`, root: twinRoot, files: twin.files });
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

function assertVerdict(cell: NativeCell, result: Verdict): void {
	const exception = exceptionOf(cell.id);
	const label = exception ? `${cell.id} (${EXCEPTION_AUTHORITY[exception]})` : cell.id;
	expect(result.setup, `failed setup, not a comparison, for ${label}:\n${result.setup.join("\n")}`).toEqual([]);
	expect(result.differences, `${label} differs:\n${result.differences.join("\n")}`).toEqual([]);
}

/** A loader record's subject keys and value shapes, with the cell root and rank removed and the key family kept. */
function neutralView(result: SideResult | undefined, fields: readonly string[]): Json {
	if (!result?.record) return null;
	const view: JsonObject = {};
	for (const name of ["recordKeys", ...fields]) view[name] = result.record[name] ?? null;
	const keyed = normalize(view, [[result.root, "<cell>"], rootReplacement(result)], keyUse());
	const withFamily = JSON.stringify(view).replace(KEY_PATTERN, "?$1=<rank>");
	return { keyed, families: [...new Set(withFamily.match(/\?(?:mtime|omp-context)=<rank>/g) ?? [])].sort() };
}

afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

const CELLS = physicalNativeCells();
const FAMILIES = [...new Set(CELLS.map(cell => cell.family))].sort();
const cellById = new Map(CELLS.map(cell => [cell.id, cell]));

describe("native-kind cells against native Bun", () => {
	it(
		"inventories every physical native cell",
		async () => {
			expect(inventoryDigest(CELLS)).toBe(FROZEN_INVENTORY_DIGEST);
			const counts: Record<string, number> = {};
			for (const cell of CELLS) counts[cell.family] = (counts[cell.family] ?? 0) + 1;
			expect(counts).toEqual({ ...FROZEN_FAMILY_COUNTS });
			const run = await nativeKindRun();
			const unexecuted: string[] = [];
			for (const cell of CELLS) {
				for (const side of SIDES) if (!run[side].get(cell.id)?.record) unexecuted.push(`${side}: ${cell.id}`);
				const kind = exceptionOf(cell.id);
				if ((kind === "kind-open" || kind === "own-entry") && !run.native.get(`${cell.id}${TWIN_SUFFIX}`)?.record) {
					unexecuted.push(`native twin: ${cell.id}`);
				}
			}
			for (const kind of EXCEPTION_KINDS) {
				for (const id of Object.keys(EXCEPTIONS[kind]))
					if (!cellById.has(id)) unexecuted.push(`${kind} names no cell: ${id}`);
			}
			expect(unexecuted, `cells without a record:\n${unexecuted.slice(0, 50).join("\n")}`).toEqual([]);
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
				assertVerdict(cell, await verdict(cell));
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
				assertVerdict(cell, await verdict(cell));
			},
			RUN_TIMEOUT_MS,
		);
	}
});

describe("NK-ORACLE production-hook neutrality against the empty-body twin", () => {
	const twins = (observation: string, empty: string, fields: readonly string[]) => async () => {
		const run = await nativeKindRun();
		const observed = run.loader.get(observation);
		const bare = run.loader.get(empty);
		expect(observed?.record?.bodyCount, `${observation} ran no observed body`).toBe(1);
		expect(bare?.record?.bodyCount, `${empty} is not an empty body`).toBe(0);
		// The observation statement changes no key, key family or returned shape of the loader's record.
		expect(neutralView(observed, fields)).toEqual(neutralView(bare, fields));
	};
	for (const mode of ["E", "R", "entry"] as const) {
		it(
			`the observation and empty subjects get the same keys and shapes in ${mode} mode`,
			twins(`NK-ORACLE/observation-only/js/typeless/${mode}`, `NK-ORACLE/empty/js/typeless/${mode}`, [
				"entry",
				"value",
				"identity",
			]),
			RUN_TIMEOUT_MS,
		);
	}
	for (const order of ["import-first", "require-first"] as const) {
		it(
			`the observation and empty subjects get the same keys and shapes in the ${order} walk order`,
			twins(
				`NK-ORACLE-ADDITIONAL/${order}-observation/js/typeless/entry`,
				`NK-ORACLE-ADDITIONAL/${order}-empty/js/typeless/entry`,
				["first", "second"],
			),
			RUN_TIMEOUT_MS,
		);
	}
});

describe("NC-REVISION persistent extension_parse_cache", () => {
	const DEP = "module.exports = { value: 42 };\n";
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
			'import dep from "./dep.js";\nexport const result = dep.value;\n',
		);
		await Bun.write(
			path.join(extension, "entry-jsx.mjs"),
			'import dep from "./dep.jsx";\nexport const result = dep.value;\n',
		);
		for (const name of ["home", "tmp", "cache"]) await fs.mkdir(path.join(dir, name), { recursive: true });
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

	function rows(cache: CacheFixture): Row[] {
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
		await fs.mkdir(path.dirname(cache.database), { recursive: true });
		const seed = new Database(cache.database, { create: true });
		const seeded: Row = {
			cache_key: revisionNineKey(".js", DEP),
			source_type: "module",
			references: REVISION_NINE_ANALYSIS,
			commonjs_syntax: 0,
		};
		try {
			seed.run(
				"CREATE TABLE extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)",
			);
			seed.run("PRAGMA user_version = 3");
			// A valid revision-9 analysis that calls dep.js an ES module without CommonJS syntax.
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
		expect(rows(cache).find(row => row.cache_key === seeded.cache_key)).toEqual(seeded);
	}, 240_000);

	it("parses again when the current row of a source holds corrupt JSON", async () => {
		const cache = await fixture();
		const cold = await probe(cache, cache.entryJs);
		expect(cold.result).toBe(42);
		expect(cold.parsed).toContain(DEP);
		const suffix = `:.js:${Bun.hash(DEP).toString(16)}`;
		const current = rows(cache).filter(row => row.cache_key.endsWith(suffix));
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
		const keys = rows(cache).map(row => row.cache_key);
		expect(keys.filter(key => key.endsWith(`:.js:${hash}`)).length).toBe(1);
		expect(keys.filter(key => key.endsWith(`:.jsx:${hash}`)).length).toBe(1);
	}, 240_000);
});
