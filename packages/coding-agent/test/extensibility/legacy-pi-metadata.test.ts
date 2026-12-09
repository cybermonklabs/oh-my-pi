/**
 * Verification v23 `c-native-parity` metadata and wrapper-arity rows.
 *
 * Each row runs beside a native copy of its fixture on the same Bun build. A native child
 * imports each fixture entry with `import()`. A production-loader child loads the same files
 * with `loadLegacyPiModule`, in a default load (`?mtime=<rank>`) and in a `reload: false` load
 * (`?omp-context=<rank>`). The two children share the fixture files and nothing else: each
 * starts with a frozen environment allowlist and prints one JSON record. One comparator
 * decides every row. CommonJS metadata may differ from native only by the four permitted
 * differences of MOP1-MOP4; every other observable, and every ES-module observable, equals
 * native. A fixture without actual metadata is failed setup, never a pass.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	acquisitionApi,
	CONSOLE_BEGIN,
	CONSOLE_END,
	type ChildSide,
	type ChildSpec,
	descriptorOperation,
	type EntryMode,
	type Evaluation,
	type FixtureSpec,
	GROUP_VARIANTS,
	integrityOperation,
	type Json,
	type JsonObject,
	type KeyFamily,
	type MeasuredGroup,
	METADATA_GROUPS,
	METADATA_NAMES,
	type MetaAccess,
	type MetadataEnvName,
	type ModuleKind,
	measuredOperations,
	mutationOperations,
	OPERATION,
	outcome,
	PACKAGE_DEPENDENCY,
	RECORD_MARKER,
	valueOperation,
} from "./legacy-pi-metadata-child";

const roots: string[] = [];
const SIDES = ["native", "loader"] as const;
/** Cells that run at once; each cell runs its native and its loader child together. */
const CELL_POOL = 2;
const CHILD_TIMEOUT_MS = 300_000;
const INVENTORY_TIMEOUT_MS = 900_000;
const CONTROL_TIMEOUT_MS = 300_000;
const FIXTURE_VALUE = "omp-metadata-fixture-value";
/** Text added to a planted observable; no Bun output contains it. */
const PLANT = "\u0000planted";
/** The rank of the conforming loader twin that the negative controls start from. */
const CONTROL_RANK = "1700000000000";
const HELPER_PATH = path.join(import.meta.dir, "legacy-pi-metadata-child.ts");
const LOADER_PATH = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);
const EXPECTED_BUN: Json = { version: Bun.version, revision: Bun.revision, sameExecutable: true };
const PERMISSION_GROUPS = ["MOP1", "MOP2", "MOP3", "MOP4"] as const;
type PermissionGroup = (typeof PERMISSION_GROUPS)[number];
const PROXY_TRAPS: Readonly<Record<string, true>> = {
	apply: true,
	construct: true,
	defineProperty: true,
	deleteProperty: true,
	get: true,
	getOwnPropertyDescriptor: true,
	getPrototypeOf: true,
	has: true,
	isExtensible: true,
	ownKeys: true,
	preventExtensions: true,
	set: true,
	setPrototypeOf: true,
};

type CellSpec = { kind: ModuleKind; entryMode: EntryMode; keyFamily: KeyFamily };
/** CommonJS and ES modules, each entered by an ES import and by a require, under both key forms. */
const MATRIX: readonly CellSpec[] = (["cjs", "es"] as const).flatMap(kind =>
	(["import", "require"] as const).flatMap(entryMode =>
		(["mtime", "omp-context"] as const).map(keyFamily => ({ kind, entryMode, keyFamily })),
	),
);
/** The negative controls plant observables in real native records of these two cells. */
const CONTROL_CELLS: readonly CellSpec[] = [
	{ kind: "cjs", entryMode: "require", keyFamily: "omp-context" },
	{ kind: "es", entryMode: "import", keyFamily: "mtime" },
];

/**
 * MAR1-MAR4 are the four wrapper-arity forms; the other rows are the no-metadata,
 * string/comment-inert, nested, discarded, after-return/throw and typed controls. Native
 * loading of each decides its expected arity.
 */
const ARITY_ROWS = [
	"MAR1",
	"MAR2",
	"MAR3",
	"MAR4",
	"NOMETA",
	"TEXT-INERT",
	"COMMENT-INERT",
	"NESTED",
	"DISCARDED",
	"AFTER-RETURN",
	"AFTER-THROW",
	"TYPED",
	"TYPE-ERASED",
] as const;
type ArityRow = (typeof ARITY_ROWS)[number];
/** CommonJS metadata rows run on MAR1's consumed `import.meta` and on the sixth argument of MAR2-MAR4. */
const CJS_SOURCES = ["MAR1", "MAR2", "MAR3", "MAR4"] as const;
/**
 * The four forms and the no-metadata control also run lazily, after the load, and as a
 * retry after a first evaluation that throws: arity follows the original source on each path.
 */
const LATE_ARITY_ROWS: readonly ArityRow[] = ["MAR1", "MAR2", "MAR3", "MAR4", "NOMETA"];
/** A retry subject throws on its first evaluation in a process, then evaluates its form. */
const RETRY_GUARD = [
	'const ompAttempt = Symbol.for("omp.metadata.attempt:" + __filename);',
	"if (globalThis[ompAttempt] !== true) {",
	"\tglobalThis[ompAttempt] = true;",
	'\tthrow new Error("omp first attempt");',
	"}",
].join("\n");

const FORMS: Readonly<Record<ArityRow, { extension: ".cjs" | ".cts"; body: string }>> = {
	MAR1: { extension: ".cjs", body: "module.exports.meta = import.meta;" },
	MAR2: { extension: ".cjs", body: "import.meta;" },
	MAR3: { extension: ".cjs", body: "module.exports.main = import.meta.main;" },
	MAR4: { extension: ".cjs", body: "if (false) {\n\tmodule.exports.unreachable = import.meta;\n}" },
	NOMETA: { extension: ".cjs", body: 'module.exports.marker = "no metadata";' },
	"TEXT-INERT": {
		extension: ".cjs",
		body: [
			'const ompHolder = { import: { meta: "property" } };',
			'module.exports.text = ["import.meta", `import.meta`, /import\\.meta/.source, ompHolder.import.meta];',
		].join("\n"),
	},
	"COMMENT-INERT": { extension: ".cjs", body: "// import.meta\n/* import.meta */\nmodule.exports.comment = true;" },
	NESTED: {
		extension: ".cjs",
		body: [
			"function ompNested() {",
			"\treturn import.meta;",
			"}",
			"module.exports.nested = ompNested;",
			"module.exports.arrow = () => import.meta;",
		].join("\n"),
	},
	DISCARDED: { extension: ".cjs", body: "void import.meta;" },
	"AFTER-RETURN": { extension: ".cjs", body: "module.exports.returned = true;\nreturn;\nimport.meta;" },
	"AFTER-THROW": {
		extension: ".cjs",
		body: [
			"try {",
			'\tthrow new Error("omp after throw");',
			"\timport.meta;",
			"} catch {",
			"\tmodule.exports.caught = true;",
			"}",
		].join("\n"),
	},
	TYPED: {
		extension: ".cts",
		body: "const ompTyped: ImportMeta = import.meta as ImportMeta;\nmodule.exports.meta = ompTyped;",
	},
	"TYPE-ERASED": { extension: ".cts", body: "import.meta as ImportMeta;\nmodule.exports.erased = true;" },
};

/** Kind evidence from inside the subject; the same text runs in CommonJS and ES subjects. */
const KIND_PROBE = [
	"const ompKind = {",
	"\tthisType: typeof this,",
	'\tthisIsExports: typeof exports === "object" && this === exports,',
	"\targumentsType: typeof arguments,",
	"\tmoduleType: typeof module,",
	"\texportsType: typeof exports,",
	"};",
].join("\n");

const ES_SUBJECT = [
	'import dep from "./dep.cjs";',
	`import pkg from ${JSON.stringify(PACKAGE_DEPENDENCY)};`,
	KIND_PROBE,
	'export const ompWrapper = typeof arguments === "undefined" ? null : arguments;',
	"export const meta = import.meta;",
	"export { dep, ompKind, pkg };",
	"",
].join("\n");

/** The subject exports its wrapper arguments through `arguments`, so collecting them reads no metadata. */
function cjsSubject(form: ArityRow, evaluation: Evaluation): string {
	return [
		...(evaluation === "retry" ? [RETRY_GUARD] : []),
		KIND_PROBE,
		"module.exports = {",
		"\tompKind,",
		"\tompSelf: this,",
		"\tompWrapper: arguments,",
		'\tdep: require("./dep.cjs"),',
		`\tpkg: require(${JSON.stringify(PACKAGE_DEPENDENCY)}),`,
		"};",
		FORMS[form].body,
		"",
	].join("\n");
}

function entrySource(entryMode: EntryMode, kind: ModuleKind, subjectFile: string, evaluation: Evaluation): string {
	const specifier = JSON.stringify(`./${subjectFile}`);
	if (evaluation !== "eager") {
		return entryMode === "require"
			? `module.exports = { lazy: () => require(${specifier}) };\n`
			: `export const lazy = () => import(${specifier});\n`;
	}
	if (entryMode === "require") return `module.exports = { subject: require(${specifier}) };\n`;
	return kind === "es"
		? `import * as subject from ${specifier};\nexport { subject };\n`
		: `import subject from ${specifier};\nexport { subject };\n`;
}

/** The same package scope and support files for every fixture: `type: module`, so each subject's extension is its explicit marker. */
const SUPPORT_FILES: Readonly<Record<string, string>> = {
	"package.json": `${JSON.stringify({ name: "omp-metadata-fixture", version: "1.0.0", type: "module" })}\n`,
	"dep.cjs": 'module.exports = { name: "dep" };\n',
	"other/anchor.cjs": 'module.exports = { name: "anchor" };\n',
	"other/dep.cjs": 'module.exports = { name: "other dep" };\n',
	[`node_modules/${PACKAGE_DEPENDENCY}/package.json`]: `${JSON.stringify({
		name: PACKAGE_DEPENDENCY,
		version: "1.0.0",
		main: "./index.cjs",
	})}\n`,
	[`node_modules/${PACKAGE_DEPENDENCY}/index.cjs`]: 'module.exports = { name: "package dependency" };\n',
};

type Category = "metadata" | "arity";
type FixturePlan = FixtureSpec & {
	cell: string;
	category: Category;
	root: string;
	files: Readonly<Record<string, string>>;
	sourceHash: string;
	entryHash: string;
};
type CellPlan = CellSpec & { id: string; dir: string; fixtures: FixturePlan[] };
type FixtureFields = {
	category: Category;
	row: string;
	variant: string;
	source: string;
	metaAccess: MetaAccess;
	form: ArityRow | "ES";
	evaluation: Evaluation;
};

function sha256(content: string): string {
	return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

/** A fresh fixture root of its own for each row, variant and source. */
function planFixture(cell: CellPlan, index: number, fields: FixtureFields): FixturePlan {
	const root = path.join(cell.dir, "fixtures", String(index).padStart(3, "0"));
	const subjectFile = fields.form === "ES" ? "subject.mjs" : `subject${FORMS[fields.form].extension}`;
	const entryFile = cell.entryMode === "import" ? "entry.mjs" : "entry.cjs";
	const subject = fields.form === "ES" ? ES_SUBJECT : cjsSubject(fields.form, fields.evaluation);
	const entry = entrySource(cell.entryMode, cell.kind, subjectFile, fields.evaluation);
	const id =
		fields.category === "arity"
			? `${fields.row}/${fields.evaluation}`
			: `${fields.row}/${fields.variant}/${fields.source}`;
	const otherPath = path.join(root, "other", "anchor.cjs");
	return {
		id,
		row: fields.row,
		variant: fields.variant,
		source: fields.source,
		kind: cell.kind,
		metaAccess: fields.metaAccess,
		entryMode: cell.entryMode,
		keyFamily: cell.keyFamily,
		entryPath: path.join(root, entryFile),
		subjectPath: path.join(root, subjectFile),
		otherPath,
		otherDir: path.dirname(otherPath),
		otherUrl: url.pathToFileURL(otherPath).href,
		consoleToken: `${cell.id}:${id}`,
		evaluation: fields.evaluation,
		cell: cell.id,
		category: fields.category,
		root,
		files: { ...SUPPORT_FILES, [entryFile]: entry, [subjectFile]: subject },
		sourceHash: sha256(subject),
		entryHash: sha256(entry),
	};
}

function planCell(cell: CellPlan): FixturePlan[] {
	const fixtures: FixturePlan[] = [];
	const add = (fields: FixtureFields): void => {
		fixtures.push(planFixture(cell, fixtures.length, fields));
	};
	if (cell.kind === "cjs") {
		for (const row of ARITY_ROWS) {
			for (const evaluation of LATE_ARITY_ROWS.includes(row)
				? (["eager", "lazy", "retry"] as const)
				: (["eager"] as const)) {
				add({
					category: "arity",
					row,
					variant: evaluation,
					source: row,
					metaAccess: "none",
					form: row,
					evaluation,
				});
			}
		}
	}
	const sources = cell.kind === "cjs" ? CJS_SOURCES : (["ES"] as const);
	for (const source of sources) {
		for (const group of METADATA_GROUPS) {
			for (const variant of GROUP_VARIANTS[group]) {
				add({
					category: "metadata",
					row: group,
					variant,
					source,
					metaAccess: source === "ES" || source === "MAR1" ? "import.meta" : "arguments[5]",
					form: source,
					evaluation: "eager",
				});
			}
		}
	}
	return fixtures;
}

function fixtureSpec(plan: FixturePlan): FixtureSpec {
	return {
		id: plan.id,
		row: plan.row,
		variant: plan.variant,
		source: plan.source,
		kind: plan.kind,
		metaAccess: plan.metaAccess,
		entryMode: plan.entryMode,
		keyFamily: plan.keyFamily,
		entryPath: plan.entryPath,
		subjectPath: plan.subjectPath,
		otherPath: plan.otherPath,
		otherDir: plan.otherDir,
		otherUrl: plan.otherUrl,
		consoleToken: plan.consoleToken,
		evaluation: plan.evaluation,
	};
}

async function prepareCells(specs: readonly CellSpec[], withFixtures = true): Promise<CellPlan[]> {
	const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-metadata-")));
	roots.push(base);
	const cells: CellPlan[] = [];
	for (const spec of specs) {
		const id = `${spec.kind}-${spec.entryMode}-${spec.keyFamily}`;
		const cell: CellPlan = { ...spec, id, dir: path.join(base, id), fixtures: [] };
		if (withFixtures) cell.fixtures = planCell(cell);
		for (const fixture of cell.fixtures) {
			await Promise.all(
				Object.entries(fixture.files).map(([name, content]) => Bun.write(path.join(fixture.root, name), content)),
			);
		}
		await fs.promises.mkdir(path.join(cell.dir, "runners"), { recursive: true });
		cells.push(cell);
	}
	return cells;
}

function environmentDir(cell: CellPlan, side: ChildSide): string {
	return path.join(cell.dir, `environment-${side}`);
}

/** The frozen allowlist: fixture-owned directories and fixed values. Nothing comes from this process's environment. */
function childEnvironment(cell: CellPlan, side: ChildSide): Readonly<Record<MetadataEnvName, string>> {
	const dir = environmentDir(cell, side);
	return Object.freeze({
		HOME: path.join(dir, "home"),
		TMPDIR: path.join(dir, "tmp"),
		XDG_CACHE_HOME: path.join(dir, "cache"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		NO_COLOR: "1",
		TZ: "UTC",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
		OMP_METADATA_FIXTURE_VALUE: FIXTURE_VALUE,
	});
}

/** The runner imports the helper only; the loader child imports the loader after its environment check. */
function runnerSource(spec: ChildSpec): string {
	return [
		`import { runMetadataChild } from ${JSON.stringify(HELPER_PATH)};`,
		`await runMetadataChild(${JSON.stringify(spec)});`,
		"",
	].join("\n");
}

type ChildOutcome = {
	side: ChildSide;
	record: JsonObject | null;
	setup: string[];
	stdoutSha256: string;
	bytes: number;
};

function isJsonObject(value: Json | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function at(value: Json | undefined, ...keys: readonly (string | number)[]): Json | undefined {
	let current = value;
	for (const key of keys) {
		if (typeof key === "number") current = Array.isArray(current) ? current[key] : undefined;
		else current = isJsonObject(current) ? current[key] : undefined;
	}
	return current;
}

function arrayOf(value: Json | undefined): Json[] {
	return Array.isArray(value) ? value : [];
}

function text(value: Json | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function strings(value: Json | undefined): string[] | null {
	if (!Array.isArray(value)) return null;
	const list: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return null;
		list.push(item);
	}
	return list;
}

function same(left: Json | undefined, right: Json | undefined): boolean {
	return Bun.deepEquals(left, right, true);
}

function brief(value: Json | undefined): string {
	const shown = value === undefined ? "absent" : JSON.stringify(value);
	return shown.length > 240 ? `${shown.slice(0, 240)}…` : shown;
}

/** The path of the first difference, for messages. */
function firstDifference(left: Json | undefined, right: Json | undefined, where = ""): string {
	if (Array.isArray(left) && Array.isArray(right)) {
		for (let index = 0; index < Math.max(left.length, right.length); index++) {
			if (!same(left[index], right[index])) return firstDifference(left[index], right[index], `${where}[${index}]`);
		}
	} else if (isJsonObject(left) && isJsonObject(right)) {
		for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
			if (!same(left[key], right[key])) return firstDifference(left[key], right[key], `${where}.${key}`);
		}
	}
	return where;
}

function setAt(root: Json, keys: readonly (string | number)[], value: Json): void {
	const parent = at(root, ...keys.slice(0, -1));
	const last = keys[keys.length - 1];
	if (typeof last === "number" && Array.isArray(parent)) parent[last] = value;
	else if (typeof last === "string" && isJsonObject(parent)) parent[last] = value;
	else throw new Error(`failed setup: no observable at ${keys.join(".")}`);
}

function consoleCapture(stdout: string, token: string): string | null {
	const begin = `${CONSOLE_BEGIN}${token}\n`;
	const start = stdout.indexOf(begin);
	if (start < 0) return null;
	const from = start + begin.length;
	const end = stdout.indexOf(`${CONSOLE_END}${token}\n`, from);
	if (end < 0) return null;
	const printed = stdout.slice(from, end);
	return printed.endsWith("\n") ? printed.slice(0, -1) : printed;
}

/** Puts the text that `console.log(meta)` printed into the record's console operation. */
function attachConsoleCaptures(record: JsonObject, stdout: string): string[] {
	const missing: string[] = [];
	for (const fixture of arrayOf(record.fixtures)) {
		for (const entry of arrayOf(at(fixture, "operations"))) {
			if (at(entry, "operation") !== OPERATION.console) continue;
			const result = at(entry, "result");
			const token = text(at(result, "token"));
			const capture = token === undefined ? null : consoleCapture(stdout, token);
			if (capture === null || !isJsonObject(result)) {
				missing.push(`no console capture for ${token ?? "an unnamed fixture"}`);
				continue;
			}
			result.output = capture;
		}
	}
	return missing;
}

/** Names only: the child reports which names were outside the allowlist, never a value. */
function recordSetupReasons(record: JsonObject): string[] {
	const setup = record.setup;
	if (at(setup, "ok") === true) return [];
	const unexpected = strings(at(setup, "unexpected")) ?? [];
	const missing = strings(at(setup, "missing")) ?? [];
	const names =
		unexpected.length > 0 || missing.length > 0
			? `: names outside the frozen allowlist: ${unexpected.join(", ") || "none"}; allowlisted names missing: ${missing.join(", ") || "none"}`
			: "";
	return [`${text(at(setup, "reason")) ?? "setup"} refused${names}`];
}

function recordOutcome(side: ChildSide, record: JsonObject): ChildOutcome {
	return { side, record, setup: recordSetupReasons(record), stdoutSha256: "", bytes: 0 };
}

function parseChild(
	side: ChildSide,
	stdout: string,
	stderr: string,
	exitCode: number,
	timedOut: boolean,
	environmentPath: string,
): ChildOutcome {
	const setup: string[] = [];
	const digest = { stdoutSha256: sha256(stdout), bytes: Buffer.byteLength(stdout) };
	if (timedOut) setup.push(`timed out after ${CHILD_TIMEOUT_MS} ms`);
	if (exitCode !== 0) {
		setup.push(
			`exited with ${exitCode}: ${stderr.replaceAll(environmentPath, "<child environment>").trim().slice(-2000)}`,
		);
	}
	if (stdout.includes(environmentPath)) setup.push("a child environment directory reached the child output");
	const marker = stdout.lastIndexOf(RECORD_MARKER);
	if (marker < 0) return { side, record: null, setup: [...setup, "printed no record"], ...digest };
	let record: Json;
	try {
		record = JSON.parse(stdout.slice(marker + RECORD_MARKER.length).split("\n", 1)[0] ?? "");
	} catch (error) {
		return { side, record: null, setup: [...setup, `printed an unreadable record: ${String(error)}`], ...digest };
	}
	if (!isJsonObject(record) || !Array.isArray(record.fixtures)) {
		return { side, record: null, setup: [...setup, "printed a record of another shape"], ...digest };
	}
	setup.push(...recordSetupReasons(record), ...attachConsoleCaptures(record, stdout));
	return { side, record, setup, ...digest };
}

let runnerCount = 0;

/** One child process: the runner, the frozen environment and the shared fixture files. */
async function runChild(
	cell: CellPlan,
	side: ChildSide,
	fixtures: readonly FixturePlan[] = cell.fixtures,
	env: Readonly<Record<string, string>> = childEnvironment(cell, side),
): Promise<ChildOutcome> {
	const environmentPath = environmentDir(cell, side);
	await Promise.all(
		["home", "tmp", "cache"].map(name => fs.promises.mkdir(path.join(environmentPath, name), { recursive: true })),
	);
	const spec: ChildSpec = {
		side,
		cell: cell.id,
		executable: process.execPath,
		loaderPath: side === "loader" ? LOADER_PATH : null,
		fixtures: fixtures.map(fixtureSpec),
	};
	const runner = path.join(cell.dir, "runners", `${side}-${++runnerCount}.mjs`);
	await Bun.write(runner, runnerSource(spec));
	// The spawn timeout only stops a hung child; a stopped child is failed setup.
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runner], {
		cwd: cell.dir,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: CHILD_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return parseChild(side, stdout, stderr, exitCode, child.signalCode === "SIGKILL", environmentPath);
}

type Difference = { where: string; native: Json; loader: Json };
type PermittedDifference = {
	row: string;
	source: string;
	kind: ModuleKind;
	mode: EntryMode;
	keyFamily: KeyFamily;
	operation: string;
	native: Json;
	loader: Json;
	trapNames: string[] | null;
};
type FixtureComparison = {
	fixture: string;
	setup: string[];
	differences: Difference[];
	permitted: PermittedDifference[];
};
type KeyContext = { family: KeyFamily; rank: string; files: readonly { path: string; url: string }[] };

function addDifference(result: FixtureComparison, where: string, native: Json | undefined, loader: Json | undefined) {
	result.differences.push({ where, native: native ?? "absent", loader: loader ?? "absent" });
}

/**
 * Kind from the subject's own evidence; a copied label is not evidence. Top-level `this`
 * decides no kind: native Bun gives `typeof this === "object"` at the top level of an ES
 * module, and gives a CommonJS file that contains `import.meta` a top-level `this` other
 * than `exports`, because such a file has ES module syntax. So CommonJS is the three wrapper
 * bindings present, and ES is all three absent with `this` not `exports`. `thisType` and
 * `thisIsExports` stay in the evidence that native and loader records must share, so a loader
 * whose top-level `this` differs from native is still a reported difference.
 */
function deriveKind(evidence: Json | undefined): ModuleKind | "unknown" {
	if (
		at(evidence, "argumentsType") === "object" &&
		at(evidence, "moduleType") === "object" &&
		at(evidence, "exportsType") === "object"
	) {
		return "cjs";
	}
	if (
		at(evidence, "thisIsExports") === false &&
		at(evidence, "argumentsType") === "undefined" &&
		at(evidence, "moduleType") === "undefined" &&
		at(evidence, "exportsType") === "undefined"
	) {
		return "es";
	}
	return "unknown";
}

/** A derived kind, with the evidence when no kind derives from it. */
function kindText(kind: ModuleKind | "unknown", evidence: Json | undefined): string {
	return kind === "unknown" ? `unknown (evidence ${brief(evidence)})` : kind;
}

/** Whether a child reached the subject: its entry loaded and its last lazy reach, if any, settled. */
function reachedSubject(record: JsonObject): boolean {
	const reaches = arrayOf(record.reaches);
	return at(record.load, "ok") === true && (reaches.length === 0 || at(reaches[reaches.length - 1], "ok") === true);
}

function keyRank(key: string, file: string, family: KeyFamily): string | null {
	const prefix = `${file}?${family}=`;
	if (!key.startsWith(prefix)) return null;
	const rank = key.slice(prefix.length);
	return /^\d+$/.test(rank) ? rank : null;
}

function metaUrlOf(operations: Map<string, Json>): string | undefined {
	return text(at(operations.get(valueOperation("url")), "read", "value", "value"));
}

/** The rank of the load: from the record keys of the subject or the entry, else from `import.meta.url`. */
function loaderRank(plan: FixturePlan, loader: JsonObject): string | null {
	for (const [keys, file] of [
		[loader.recordKeys, plan.subjectPath],
		[loader.entryKeys, plan.entryPath],
	] as const) {
		for (const key of strings(keys) ?? []) {
			const rank = keyRank(key, file, plan.keyFamily);
			if (rank !== null) return rank;
		}
	}
	const metaUrl = metaUrlOf(operationMap(loader.operations));
	if (metaUrl === undefined) return null;
	try {
		const rank = new URL(metaUrl).searchParams.get(plan.keyFamily);
		return rank !== null && /^\d+$/.test(rank) ? rank : null;
	} catch {
		return null;
	}
}

function keyContext(plan: FixturePlan, loader: JsonObject): KeyContext | null {
	const rank = loaderRank(plan, loader);
	if (rank === null) return null;
	return {
		family: plan.keyFamily,
		rank,
		files: [plan.subjectPath, plan.entryPath].map(file => ({ path: file, url: url.pathToFileURL(file).href })),
	};
}

/**
 * R1's context-key transformation and nothing else: the exact `?<family>=<rank>` key of this
 * fixture's subject or entry. In values, only a file URL loses it, and never inside a call's
 * returned value; in error messages, a path loses it too. No other query is removed.
 */
function unkey(value: Json | undefined, keys: KeyContext | null, mode: "messages" | "values"): Json | undefined {
	if (keys === null || value === undefined) return value;
	const context = keys;
	const suffix = `?${context.family}=${context.rank}`;
	const walk = (node: Json, message: boolean, returned: boolean): Json => {
		if (typeof node === "string") {
			if (!message && (returned || mode === "messages")) return node;
			let result = node;
			for (const file of context.files) {
				result = result.replaceAll(`${file.url}${suffix}`, file.url);
				if (message) result = result.replaceAll(`${file.path}${suffix}`, file.path);
			}
			return result;
		}
		if (Array.isArray(node)) return node.map(item => walk(item, false, returned));
		if (!isJsonObject(node)) return node;
		const errorFacts = "thrownType" in node;
		const result: JsonObject = {};
		for (const [key, item] of Object.entries(node)) {
			result[key] = walk(item, errorFacts && key === "message", returned || key === "returned");
		}
		return result;
	};
	return walk(value, false, false);
}

/** The native key is the plain path; the loader key is that path with this load's key family and rank. */
function compareRecordKeys(
	plan: FixturePlan,
	native: JsonObject,
	loader: JsonObject,
	keys: KeyContext | null,
	result: FixtureComparison,
): void {
	for (const [field, file] of [
		["recordKeys", plan.subjectPath],
		["entryKeys", plan.entryPath],
	] as const) {
		const nativeKeys = strings(native[field]);
		if (
			nativeKeys === null ||
			nativeKeys.some(key => key !== file) ||
			(plan.category === "metadata" && nativeKeys.length !== 1)
		) {
			result.setup.push(`the native twin's ${field} is not the plain path: ${brief(native[field])}`);
			continue;
		}
		const expected = keys === null ? null : nativeKeys.map(key => `${key}?${keys.family}=${keys.rank}`);
		if (expected === null || !same(loader[field], expected)) {
			addDifference(result, field, expected ?? `${file}?${plan.keyFamily}=<rank>`, loader[field]);
		}
	}
}

function operationMap(list: Json | undefined): Map<string, Json> {
	const map = new Map<string, Json>();
	arrayOf(list).forEach((entry, index) => {
		const name = text(at(entry, "operation")) ?? `#${index} without an operation name`;
		const key = map.has(name) ? `${name} #${index}` : name;
		const wellFormed = isJsonObject(entry) && same(Object.keys(entry), ["operation", "result"]);
		map.set(key, wellFormed ? entry.result : { malformedEntry: entry });
	});
	return map;
}

/**
 * "May omit the native ImportMeta label": the native output with one `[ImportMeta] ` or
 * `ImportMeta ` token removed from its header, the text before the first `{`.
 */
function importMetaLabelOmissions(display: string): string[] {
	const headerEnd = display.indexOf("{");
	const header = headerEnd < 0 ? display : display.slice(0, headerEnd);
	const omissions: string[] = [];
	for (const label of ["[ImportMeta] ", "ImportMeta "]) {
		const index = header.indexOf(label);
		if (index >= 0) omissions.push(display.slice(0, index) + display.slice(index + label.length));
	}
	return omissions;
}

function splitTopLevel(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < body.length; index++) {
		const character = body[index];
		if (character === "[" || character === "{" || character === "(") depth++;
		else if (character === "]" || character === "}" || character === ")") depth--;
		else if (character === "," && depth === 0 && body[index + 1] === " ") {
			parts.push(body.slice(start, index));
			start = index + 2;
		}
	}
	parts.push(body.slice(start));
	return parts;
}

/**
 * The trap names of a `showProxy` display of a Proxy whose target is empty and whose handler
 * holds only Proxy traps; null for any other display.
 */
function proxyTrapNames(display: string): string[] | null {
	const compact = display.replace(/\s+/g, " ").trim();
	if (!compact.startsWith("Proxy [ ") || !compact.endsWith(" ]")) return null;
	const inner = compact.slice("Proxy [ ".length, -" ]".length);
	const target = ["[Object: null prototype] {}, ", "{}, "].find(prefix => inner.startsWith(prefix));
	if (target === undefined) return null;
	let handler = inner.slice(target.length);
	const label = /^(?:\[Object: null prototype\] |[A-Za-z_$][\w$]* )/.exec(handler);
	if (label) handler = handler.slice(label[0].length);
	if (handler === "{}") return [];
	if (!handler.startsWith("{ ") || !handler.endsWith(" }")) return null;
	const names: string[] = [];
	for (const member of splitTopLevel(handler.slice(2, -2))) {
		const match = /^([A-Za-z]+): \[(?:Async)?Function(?:: [^\]]+| \(anonymous\))?\]$/.exec(member);
		if (!match || !Object.hasOwn(PROXY_TRAPS, match[1])) return null;
		names.push(match[1]);
	}
	return names;
}

function isPermissionGroup(row: string): row is PermissionGroup {
	return (PERMISSION_GROUPS as readonly string[]).includes(row);
}

/**
 * The four closed CommonJS permissions of Verification v23. Each applies only to a returned
 * value: no error difference, extra field or other text is permitted.
 */
function measuredPermission(group: PermissionGroup, native: Json, loader: Json): { trapNames: string[] | null } | null {
	if (at(native, "ok") !== true || at(loader, "ok") !== true) return null;
	if (!isJsonObject(loader) || !same(Object.keys(loader), ["ok", "value"])) return null;
	const nativeValue = at(native, "value");
	const loaderValue = at(loader, "value");
	switch (group) {
		case "MOP1":
			return nativeValue === false && loaderValue === true ? { trapNames: null } : null;
		case "MOP2":
			return nativeValue === "ImportMeta {}" && loaderValue === "[Object: null prototype] {}"
				? { trapNames: null }
				: null;
		case "MOP3":
			return typeof nativeValue === "string" &&
				typeof loaderValue === "string" &&
				importMetaLabelOmissions(nativeValue).includes(loaderValue)
				? { trapNames: null }
				: null;
		case "MOP4": {
			if (typeof nativeValue !== "string" || typeof loaderValue !== "string") return null;
			if (nativeValue.startsWith("Proxy [")) return null;
			const trapNames = proxyTrapNames(loaderValue);
			return trapNames === null ? null : { trapNames };
		}
	}
}

/** URL rule: key family, rank and query fields asserted apart, then the physical native path. */
function compareMetaUrl(
	plan: FixturePlan,
	nativeOperations: Map<string, Json>,
	loaderOperations: Map<string, Json>,
	keys: KeyContext | null,
	result: FixtureComparison,
): void {
	const nativeUrl = metaUrlOf(nativeOperations);
	let nativePath: string | null = null;
	try {
		nativePath = nativeUrl === undefined ? null : url.fileURLToPath(nativeUrl);
	} catch {
		nativePath = null;
	}
	if (nativeUrl === undefined || nativePath !== plan.subjectPath) {
		result.setup.push(`the native twin's import.meta.url does not name its subject: ${brief(nativeUrl)}`);
		return;
	}
	const loaderUrl = metaUrlOf(loaderOperations);
	if (loaderUrl === undefined) {
		addDifference(result, "import.meta.url", nativeUrl, loaderOperations.get(valueOperation("url")));
		return;
	}
	let parsed: URL;
	try {
		parsed = new URL(loaderUrl);
	} catch {
		addDifference(result, "import.meta.url is not a URL", nativeUrl, loaderUrl);
		return;
	}
	const fields = [...parsed.searchParams.keys()];
	if (!same(fields, [plan.keyFamily])) addDifference(result, "import.meta.url query fields", [plan.keyFamily], fields);
	const rank = parsed.searchParams.get(plan.keyFamily);
	if (keys === null || rank !== keys.rank) {
		addDifference(result, "import.meta.url rank", keys?.rank ?? "the rank of the record key", rank);
	}
	if (parsed.hash !== "") addDifference(result, "import.meta.url fragment", "", parsed.hash);
	const physical = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	if (physical !== nativeUrl) addDifference(result, "import.meta.url physical path", nativeUrl, physical);
	if (loaderUrl !== `${nativeUrl}?${plan.keyFamily}=${rank ?? ""}`) {
		addDifference(result, "import.meta.url spelling", `${nativeUrl}?${plan.keyFamily}=<rank>`, loaderUrl);
	}
}

function compareOperations(
	plan: FixturePlan,
	native: JsonObject,
	loader: JsonObject,
	keys: KeyContext | null,
	result: FixtureComparison,
): void {
	const nativeOperations = operationMap(native.operations);
	const loaderOperations = operationMap(loader.operations);
	const normalized = operationMap(unkey(loader.operations, keys, "values"));
	const names = [...nativeOperations.keys(), ...[...normalized.keys()].filter(name => !nativeOperations.has(name))];
	for (const name of names) {
		const nativeResult = nativeOperations.get(name);
		const loaderResult = normalized.get(name);
		if (nativeResult === undefined || loaderResult === undefined) {
			addDifference(result, `operation ${name}`, nativeResult, loaderOperations.get(name));
			continue;
		}
		if (same(nativeResult, loaderResult)) continue;
		const permission =
			plan.kind === "cjs" && isPermissionGroup(plan.row)
				? measuredPermission(plan.row, nativeResult, loaderResult)
				: null;
		if (permission) {
			result.permitted.push({
				row: plan.row,
				source: plan.source,
				kind: plan.kind,
				mode: plan.entryMode,
				keyFamily: plan.keyFamily,
				operation: name,
				native: nativeResult,
				loader: loaderOperations.get(name) ?? null,
				trapNames: permission.trapNames,
			});
			continue;
		}
		addDifference(
			result,
			`${name}${firstDifference(nativeResult, loaderResult)}`,
			nativeResult,
			loaderOperations.get(name),
		);
	}
	const shared = (from: Map<string, Json>, other: Map<string, Json>) =>
		[...from.keys()].filter(name => other.has(name));
	if (!same(shared(nativeOperations, normalized), shared(normalized, nativeOperations))) {
		addDifference(result, "operation order", [...nativeOperations.keys()], [...normalized.keys()]);
	}
	if (plan.row === "MREM6") compareMetaUrl(plan, nativeOperations, loaderOperations, keys, result);
}

/** The comparator: failed setup, differences, and the permitted CommonJS differences it observed. */
function compareFixture(
	plan: FixturePlan,
	native: JsonObject | undefined,
	loader: JsonObject | undefined,
): FixtureComparison {
	const result: FixtureComparison = { fixture: `${plan.cell}/${plan.id}`, setup: [], differences: [], permitted: [] };
	if (!native || !loader) {
		result.setup.push(`the ${native ? "loader" : "native"} child has no record of this fixture`);
		return result;
	}
	const labels: JsonObject = {
		id: plan.id,
		row: plan.row,
		variant: plan.variant,
		source: plan.source,
		kind: plan.kind,
		entryMode: plan.entryMode,
		keyFamily: plan.keyFamily,
		metaSource: plan.metaAccess,
		evaluation: plan.evaluation,
	};
	for (const [side, record] of [
		["native", native],
		["loader", loader],
	] as const) {
		if (record.sourceHash !== plan.sourceHash || record.entryHash !== plan.entryHash) {
			result.setup.push(`the ${side} child read other fixture bytes`);
		}
		for (const [key, value] of Object.entries(labels)) {
			if (record[key] !== value) result.setup.push(`the ${side} record labels ${key} as ${brief(record[key])}`);
		}
		if (!same(record.acquisition, { api: acquisitionApi(side, plan.keyFamily), reach: plan.entryMode })) {
			result.setup.push(`the ${side} child used another entry API: ${brief(record.acquisition)}`);
		}
	}
	if (result.setup.length > 0) return result;

	const nativeLoaded = reachedSubject(native);
	const loaderLoaded = reachedSubject(loader);
	if (plan.category === "metadata") {
		if (!nativeLoaded) {
			result.setup.push(`the native twin did not load: ${brief(at(native.load, "error"))}`);
			return result;
		}
		if (!loaderLoaded) {
			result.setup.push(`no loader-produced metadata: the load failed: ${brief(at(loader.load, "error"))}`);
			return result;
		}
	}
	const keys = keyContext(plan, loader);
	if (plan.category === "arity") {
		const loaderLoad = unkey(loader.load, keys, "messages");
		if (!same(native.load, loaderLoad)) addDifference(result, "load outcome", native.load, loader.load);
		const loaderReaches = unkey(loader.reaches, keys, "messages");
		if (!same(native.reaches, loaderReaches)) addDifference(result, "lazy reaches", native.reaches, loader.reaches);
	}
	compareRecordKeys(plan, native, loader, keys, result);
	const nativeKind = deriveKind(native.kindEvidence);
	if (nativeLoaded && nativeKind !== plan.kind) {
		result.setup.push(`the native twin ran as ${kindText(nativeKind, native.kindEvidence)}, not ${plan.kind}`);
		return result;
	}
	const loaderKind = deriveKind(loader.kindEvidence);
	if (nativeLoaded && loaderLoaded && loaderKind !== nativeKind) {
		addDifference(result, "module kind", nativeKind, kindText(loaderKind, loader.kindEvidence));
	}
	if (!same(native.kindEvidence, loader.kindEvidence)) {
		addDifference(
			result,
			`kind evidence${firstDifference(native.kindEvidence, loader.kindEvidence)}`,
			native.kindEvidence,
			loader.kindEvidence,
		);
	}
	for (const section of ["wrapper", "formFacts"] as const) {
		const loaderSection = unkey(loader[section], keys, "messages");
		if (!same(native[section], loaderSection)) {
			addDifference(
				result,
				`${section}${firstDifference(native[section], loaderSection)}`,
				native[section],
				loader[section],
			);
		}
	}
	if (plan.category === "arity") return result;

	if (at(native.metadata, "present") !== true) {
		result.setup.push(`the native twin produced no metadata (${brief(at(native.metadata, "type"))})`);
		return result;
	}
	if (at(loader.metadata, "present") !== true) {
		result.setup.push(`no loader-produced metadata (${brief(at(loader.metadata, "type"))})`);
		return result;
	}
	if (!same(at(native.metadata, "type"), at(loader.metadata, "type"))) {
		addDifference(result, "metadata type", at(native.metadata, "type"), at(loader.metadata, "type"));
	}
	compareOperations(plan, native, loader, keys, result);
	return result;
}

function fixtureMap(record: JsonObject | null): Map<string, JsonObject> {
	const map = new Map<string, JsonObject>();
	for (const fixture of arrayOf(record?.fixtures)) {
		const id = text(at(fixture, "id"));
		if (id !== undefined && isJsonObject(fixture)) map.set(id, fixture);
	}
	return map;
}

/** A child that failed setup makes every fixture of its cell failed setup. */
function compareCell(cell: CellPlan, native: ChildOutcome, loader: ChildOutcome): FixtureComparison[] {
	const setup = [
		...native.setup.map(reason => `native child: ${reason}`),
		...loader.setup.map(reason => `loader child: ${reason}`),
	];
	for (const child of [native, loader]) {
		if (!child.record) continue;
		if (child.record.side !== child.side) setup.push(`the ${child.side} child's record names another side`);
		if (!same(child.record.bun, EXPECTED_BUN)) {
			setup.push(`the ${child.side} child ran another Bun build: ${brief(child.record.bun)}`);
		}
	}
	const natives = fixtureMap(native.record);
	const loaders = fixtureMap(loader.record);
	return cell.fixtures.map(plan =>
		setup.length > 0
			? { fixture: `${cell.id}/${plan.id}`, setup, differences: [], permitted: [] }
			: compareFixture(plan, natives.get(plan.id), loaders.get(plan.id)),
	);
}

/** The operations each fixture must have run; MREM3 and MREM6 run more for every discovered key. */
function plannedOperations(plan: FixturePlan): string[] {
	switch (plan.row) {
		case "MOP1":
		case "MOP2":
		case "MOP3":
		case "MOP4":
		case "MOP5":
		case "MOP6":
		case "MOP7":
			return [OPERATION[plan.row]];
		case "MREM1":
			return [OPERATION.prototype, OPERATION.chain];
		case "MREM2":
			return [OPERATION.ownKeys, OPERATION.keys, OPERATION.forIn];
		case "MREM3":
			return [OPERATION.discovery, ...METADATA_NAMES.map(name => descriptorOperation(name))];
		case "MREM4":
			return mutationOperations(plan.variant);
		case "MREM5":
			return plan.variant === "state"
				? [OPERATION.isExtensible, OPERATION.isFrozen, OPERATION.isSealed]
				: [
						OPERATION.integrityBefore,
						integrityOperation(plan.variant),
						OPERATION.integrityAfter,
						OPERATION.assignNew,
						OPERATION.defineNew,
						OPERATION.assignUrl,
						OPERATION.deleteUrl,
						OPERATION.integrityFinal,
					];
		case "MREM6":
			return [OPERATION.discovery, ...METADATA_NAMES.map(name => valueOperation(name))];
		case "MREM7":
			return [OPERATION.console, OPERATION.format, OPERATION.bunDepth, OPERATION.utilDepth];
		default:
			return [`an operation of unknown row ${plan.row}`];
	}
}

/** Members that a child did not execute: a missing fixture, wrapper or planned operation. */
function unexecutedMembers(cell: CellPlan, native: ChildOutcome, loader: ChildOutcome): string[] {
	const missing: string[] = [];
	for (const child of [native, loader]) {
		const fixtures = fixtureMap(child.record);
		for (const plan of cell.fixtures) {
			const record = fixtures.get(plan.id);
			const member = `${child.side} ${cell.id}/${plan.id}`;
			if (!record) {
				missing.push(member);
				continue;
			}
			if (plan.category === "arity") {
				if (reachedSubject(record) && at(record, "wrapper") === null) missing.push(`${member} wrapper`);
				continue;
			}
			const names = new Set(arrayOf(record.operations).map(entry => text(at(entry, "operation"))));
			for (const name of plannedOperations(plan)) if (!names.has(name)) missing.push(`${member} ${name}`);
		}
	}
	return missing;
}

function failureLines(comparisons: readonly FixtureComparison[], unexecuted: readonly string[]): string[] {
	const setups = new Map<string, string[]>();
	const differences: string[] = [];
	for (const comparison of comparisons) {
		for (const reason of comparison.setup) {
			const fixtures = setups.get(reason) ?? [];
			fixtures.push(comparison.fixture);
			setups.set(reason, fixtures);
		}
		for (const difference of comparison.differences) {
			differences.push(
				`differs ${comparison.fixture} ${difference.where}: native ${brief(difference.native)}; loader ${brief(difference.loader)}`,
			);
		}
	}
	const setupLines = [...setups].map(
		([reason, fixtures]) =>
			`failed setup in ${fixtures.length} fixture(s) (${fixtures.slice(0, 3).join(", ")}${fixtures.length > 3 ? ", …" : ""}): ${reason}`,
	);
	return [...setupLines, ...differences, ...unexecuted.map(member => `not executed ${member}`)];
}

function failureText(lines: readonly string[]): string {
	const shown = lines.slice(0, 300).join("\n");
	return `${lines.length} failure line(s)\n${shown}${lines.length > 300 ? `\n… ${lines.length - 300} more` : ""}`;
}

/** The observed-differences record. It only writes a file; it disables no assertion. */
async function writeDifferencesRecord(permitted: readonly PermittedDifference[]): Promise<void> {
	const target = process.env.OMP_TEST_METADATA_DIFFERENCES_OUT;
	if (!target) return;
	const record = { bun: { version: Bun.version, revision: Bun.revision }, differences: permitted };
	await Bun.write(target, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * The complete failure record: every failure line, every member not executed and each
 * fixture's comparison, with nothing capped. It only writes a file; it disables no assertion.
 */
async function writeFailuresRecord(
	failures: readonly string[],
	unexecuted: readonly string[],
	comparisons: readonly FixtureComparison[],
): Promise<void> {
	const target = process.env.OMP_TEST_METADATA_FAILURES_OUT;
	if (!target) return;
	const record = {
		bun: { version: Bun.version, revision: Bun.revision },
		failureLines: failures,
		notExecuted: unexecuted,
		comparisons,
	};
	await Bun.write(target, `${JSON.stringify(record, null, 2)}\n`);
}

let executableDigestPromise: Promise<string> | undefined;
function executableDigest(): Promise<string> {
	executableDigestPromise ??= (async () => {
		const hasher = new Bun.CryptoHasher("sha256");
		for await (const chunk of Bun.file(process.execPath).stream()) hasher.update(chunk);
		return hasher.digest("hex");
	})();
	return executableDigestPromise;
}

async function inPool<T>(tasks: readonly (() => Promise<T>)[], size: number): Promise<T[]> {
	const results: T[] = [];
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < tasks.length) {
			const index = next++;
			results[index] = await tasks[index]();
		}
	};
	await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
	return results;
}

/** A conforming loader record built from a real native record: R1's keys added, nothing else changed. */
function conformingTwin(cell: CellPlan, native: JsonObject, rank: string): JsonObject {
	const twin = structuredClone(native);
	twin.side = "loader";
	const plans = new Map(cell.fixtures.map(plan => [plan.id, plan]));
	for (const fixture of arrayOf(twin.fixtures)) {
		const plan = plans.get(text(at(fixture, "id")) ?? "");
		if (!plan || !isJsonObject(fixture)) continue;
		const suffix = `?${plan.keyFamily}=${rank}`;
		const subjectUrl = url.pathToFileURL(plan.subjectPath).href;
		fixture.acquisition = { api: acquisitionApi("loader", plan.keyFamily), reach: plan.entryMode };
		fixture.recordKeys = (strings(fixture.recordKeys) ?? []).map(key => `${key}${suffix}`);
		fixture.entryKeys = (strings(fixture.entryKeys) ?? []).map(key => `${key}${suffix}`);
		fixture.operations = keyUrlValues(fixture.operations ?? [], subjectUrl, `${subjectUrl}${suffix}`, false);
	}
	return twin;
}

function keyUrlValues(value: Json, plain: string, keyed: string, returned: boolean): Json {
	if (value === plain) return returned ? value : keyed;
	if (Array.isArray(value)) return value.map(item => keyUrlValues(item, plain, keyed, returned));
	if (!isJsonObject(value)) return value;
	const result: JsonObject = {};
	for (const [key, item] of Object.entries(value)) {
		result[key] = keyUrlValues(item, plain, keyed, returned || key === "returned");
	}
	return result;
}

type ControlCell = { cell: CellPlan; native: JsonObject; twin: JsonObject };
let controlCellsPromise: Promise<ControlCell[]> | undefined;

/** Real native records of the control cells, each with a conforming twin that the comparator accepts. */
function controlCells(): Promise<ControlCell[]> {
	controlCellsPromise ??= (async () => {
		const cells = await prepareCells(CONTROL_CELLS);
		return Promise.all(
			cells.map(async cell => {
				const run = await runChild(cell, "native");
				if (!run.record || run.setup.length > 0) {
					throw new Error(`failed setup: the ${cell.id} native control child: ${run.setup.join("; ")}`);
				}
				const twin = conformingTwin(cell, run.record, CONTROL_RANK);
				const rejected = compareCell(cell, run, recordOutcome("loader", twin)).filter(
					comparison =>
						comparison.setup.length > 0 || comparison.differences.length > 0 || comparison.permitted.length > 0,
				);
				if (rejected.length > 0) {
					throw new Error(
						`failed setup: the conforming ${cell.id} twin does not pass:\n${failureLines(rejected, []).slice(0, 20).join("\n")}`,
					);
				}
				return { cell, native: run.record, twin };
			}),
		);
	})();
	return controlCellsPromise;
}

function controlFixtures(control: ControlCell, plan: FixturePlan): { native: JsonObject; twin: JsonObject } {
	const native = fixtureMap(control.native).get(plan.id);
	const twin = fixtureMap(control.twin).get(plan.id);
	if (!native || !twin) throw new Error(`failed setup: no control record of ${control.cell.id}/${plan.id}`);
	return { native, twin };
}

type Plant = { label: string; path: (string | number)[]; value: Json };

function plantedValues(node: Json): Json[] {
	if (typeof node === "string") return [`${node}${PLANT}`];
	if (typeof node === "number") return [node + 1];
	if (typeof node === "boolean") return [!node];
	if (node === null) return [PLANT];
	if (Array.isArray(node)) {
		const values: Json[] = [[...node, PLANT]];
		if (node.length > 0) values.push(node.slice(0, -1));
		const reversed = [...node].reverse();
		if (!same(reversed, node)) values.push(reversed);
		return values;
	}
	const values: Json[] = [{ ...node, ompPlanted: true }];
	for (const key of Object.keys(node)) {
		const rest = { ...node };
		delete rest[key];
		values.push(rest);
	}
	return values;
}

/**
 * One planted value per observable of a conforming twin: each leaf changed, each list
 * extended, shortened and reordered, each object given an extra field and each field
 * removed. The CommonJS MOP1 false-to-true flip is the permitted difference, not a plant.
 */
function plantedObservables(plan: FixturePlan, native: JsonObject, twin: JsonObject): Plant[] {
	const sections =
		plan.category === "arity"
			? ["load", "reaches", "kindEvidence", "recordKeys", "entryKeys", "wrapper", "formFacts"]
			: ["kindEvidence", "recordKeys", "entryKeys", "wrapper", "formFacts", "operations"];
	const plants: Plant[] = [];
	const visit = (node: Json, where: (string | number)[]): void => {
		for (const value of plantedValues(node))
			plants.push({ label: `${where.join(".")} := ${brief(value)}`, path: where, value });
		if (Array.isArray(node)) node.forEach((item, index) => visit(item, [...where, index]));
		else if (isJsonObject(node)) for (const [key, item] of Object.entries(node)) visit(item, [...where, key]);
	};
	for (const section of sections) visit(twin[section] ?? null, [section]);
	if (plan.category === "metadata") visit(at(twin, "metadata", "type") ?? null, ["metadata", "type"]);
	const permittedFlip =
		plan.kind === "cjs" && plan.row === "MOP1" && at(native, "operations", 0, "result", "value") === false;
	return plants.filter(
		plant => !(permittedFlip && plant.value === true && same(plant.path, ["operations", 0, "result", "value"])),
	);
}

/** A copy of the twin with one planted value; only the planted section is cloned. */
function withPlant(fixture: JsonObject, plant: Plant): JsonObject {
	const copy: JsonObject = { ...fixture };
	const [section, index] = plant.path;
	if (typeof section !== "string") throw new Error(`failed setup: no section in ${plant.label}`);
	if (plant.path.length === 1) {
		copy[section] = plant.value;
		return copy;
	}
	if (section === "operations" && typeof index === "number" && Array.isArray(fixture.operations)) {
		const operations = [...fixture.operations];
		operations[index] = structuredClone(operations[index] ?? null);
		copy.operations = operations;
	} else {
		copy[section] = structuredClone(fixture[section] ?? null);
	}
	setAt(copy, plant.path, plant.value);
	return copy;
}

/** A valid negative control fails the comparison; failed setup is not one. */
function isRejectedControl(result: FixtureComparison): boolean {
	return result.setup.length === 0 && result.differences.length > 0;
}

function verdictText(result: FixtureComparison): string {
	if (result.setup.length > 0) return `failed setup (${result.setup.join("; ")})`;
	if (result.differences.length > 0) return `differs at ${result.differences[0].where}`;
	return result.permitted.length > 0 ? "accepted as a permitted difference" : "accepted";
}

function resultOf(group: MeasuredGroup, value: object): Json {
	return measuredOperations(group, value)[0].result;
}

afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

describe("H2 metadata operations and wrapper arity", () => {
	it(
		"inventories every metadata operation and wrapper-arity form",
		async () => {
			const cells = await prepareCells(MATRIX);
			const runs = await inPool(
				cells.map(cell => async () => {
					const [native, loader] = await Promise.all(SIDES.map(side => runChild(cell, side)));
					return { cell, native, loader };
				}),
				CELL_POOL,
			);
			const comparisons: FixtureComparison[] = [];
			const unexecuted: string[] = [];
			const executableSha256 = await executableDigest();
			for (const { cell, native, loader } of runs) {
				comparisons.push(...compareCell(cell, native, loader));
				unexecuted.push(...unexecutedMembers(cell, native, loader));
				console.info(
					JSON.stringify({
						case: "H2 metadata operations and wrapper arity",
						cell: cell.id,
						bun: { version: Bun.version, revision: Bun.revision },
						executableSha256,
						fixtureSetSha256: sha256(JSON.stringify(cell.fixtures.map(fixture => [fixture.id, fixture.files]))),
						fixtures: {
							metadata: cell.fixtures.filter(fixture => fixture.category === "metadata").length,
							arity: cell.fixtures.filter(fixture => fixture.category === "arity").length,
						},
						children: [native, loader].map(child => ({
							side: child.side,
							stdoutSha256: child.stdoutSha256,
							bytes: child.bytes,
							setup: child.setup,
						})),
					}),
				);
			}
			await writeDifferencesRecord(comparisons.flatMap(comparison => comparison.permitted));
			const failures = failureLines(comparisons, unexecuted);
			await writeFailuresRecord(failures, unexecuted, comparisons);
			expect(failures.length, failureText(failures)).toBe(0);
		},
		INVENTORY_TIMEOUT_MS,
	);

	it(
		"fails the comparator on each planted observable of a real native record",
		async () => {
			const escaped: string[] = [];
			const unplanted: string[] = [];
			let planted = 0;
			for (const control of await controlCells()) {
				for (const plan of control.cell.fixtures) {
					const { native, twin } = controlFixtures(control, plan);
					const plants = plantedObservables(plan, native, twin);
					if (plants.length === 0) unplanted.push(`${control.cell.id}/${plan.id}`);
					for (const plant of plants) {
						planted++;
						const result = compareFixture(plan, native, withPlant(twin, plant));
						if (!isRejectedControl(result)) {
							escaped.push(`${control.cell.id}/${plan.id} ${plant.label}: ${verdictText(result)}`);
						}
					}
				}
			}
			expect(unplanted, "every row and arity form has planted observables").toEqual([]);
			expect(escaped.slice(0, 100), `${escaped.length} of ${planted} planted observables passed`).toEqual([]);
		},
		CONTROL_TIMEOUT_MS,
	);

	it(
		"bounds the four CommonJS metadata permissions and grants none to ES modules",
		async () => {
			const handler: ProxyHandler<object> = {
				get(target, key, receiver) {
					return Reflect.get(target, key, receiver);
				},
				has(target, key) {
					return Reflect.has(target, key);
				},
				ownKeys(target) {
					return Reflect.ownKeys(target);
				},
				getOwnPropertyDescriptor(target, key) {
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
			};
			const emptyProxy = new Proxy(Object.create(null) as object, handler);
			const filledProxy = new Proxy({ ompPlanted: 1 }, handler);
			const memberProxy = new Proxy(Object.create(null) as object, Object.assign({ ompPlanted: 1 }, handler));
			const keyedObject: object = Object.assign(Object.create(null) as object, { ompPlanted: 1 });
			const thrown = outcome(() => {
				throw new TypeError("planted metadata failure");
			});
			const failures: string[] = [];
			for (const control of await controlCells()) {
				const commonJs = control.cell.kind === "cjs";
				for (const group of PERMISSION_GROUPS) {
					const plan = control.cell.fixtures.find(
						fixture => fixture.row === group && fixture.source === (commonJs ? "MAR1" : "ES"),
					);
					if (!plan) throw new Error(`failed setup: no ${group} control fixture in ${control.cell.id}`);
					const { native, twin } = controlFixtures(control, plan);
					const nativeResult = at(native, "operations", 0, "result") ?? null;
					const nativeValue = at(nativeResult, "value");
					const nativeText = typeof nativeValue === "string" ? nativeValue : "";
					// Each case: the loader result, and whether the closed permission covers it.
					const cases: { label: string; loader: Json; inBound: boolean }[] = [
						{ label: "a thrown error", loader: thrown, inBound: false },
					];
					if (group === "MOP1") {
						cases.push(
							{ label: "a Proxy's true", loader: resultOf("MOP1", emptyProxy), inBound: nativeValue === false },
							{ label: "the string true", loader: { ok: true, value: "true" }, inBound: false },
							{ label: "a number", loader: { ok: true, value: 1 }, inBound: false },
						);
					}
					if (group === "MOP2") {
						const nullPrototype = resultOf("MOP2", Object.create(null) as object);
						cases.push(
							{
								label: "a null-prototype display",
								loader: nullPrototype,
								inBound:
									nativeValue === "ImportMeta {}" &&
									at(nullPrototype, "value") === "[Object: null prototype] {}",
							},
							{
								label: "a null-prototype display with a key",
								loader: resultOf("MOP2", keyedObject),
								inBound: false,
							},
							{
								label: "the native display with added text",
								loader: { ok: true, value: `${nativeText}${PLANT}` },
								inBound: false,
							},
						);
					}
					if (group === "MOP3") {
						for (const omission of importMetaLabelOmissions(nativeText)) {
							cases.push(
								{ label: "the label omitted", loader: { ok: true, value: omission }, inBound: true },
								{
									label: "the label omitted with added text",
									loader: { ok: true, value: `${omission}${PLANT}` },
									inBound: false,
								},
							);
						}
						cases.push(
							{
								label: "a null-prototype display with a key",
								loader: resultOf("MOP3", keyedObject),
								inBound: false,
							},
							{
								label: "the native display with added text",
								loader: { ok: true, value: `${nativeText}${PLANT}` },
								inBound: false,
							},
						);
					}
					if (group === "MOP4") {
						cases.push(
							{
								label: "a Proxy display of an empty target and trap handler",
								loader: resultOf("MOP4", emptyProxy),
								inBound: typeof nativeValue === "string" && !nativeValue.startsWith("Proxy ["),
							},
							{
								label: "a Proxy display of a non-empty target",
								loader: resultOf("MOP4", filledProxy),
								inBound: false,
							},
							{
								label: "a Proxy display of a handler with a non-trap member",
								loader: resultOf("MOP4", memberProxy),
								inBound: false,
							},
							{
								label: "the native display with added text",
								loader: { ok: true, value: `${nativeText}${PLANT}` },
								inBound: false,
							},
						);
					}
					for (const { label, loader, inBound } of cases) {
						const planted = withPlant(twin, { label, path: ["operations", 0, "result"], value: loader });
						const result = compareFixture(plan, native, planted);
						const equal = same(loader, nativeResult);
						const accepted = result.setup.length === 0 && result.differences.length === 0;
						const where = `${control.cell.id}/${plan.id} ${label}`;
						if (accepted !== (equal || (commonJs && inBound))) failures.push(`${where}: ${verdictText(result)}`);
						if (accepted && !equal && !(result.permitted.length === 1 && result.permitted[0].row === group)) {
							failures.push(`${where}: accepted without its permitted-difference record`);
						}
						if (result.setup.length > 0) failures.push(`${where}: ${verdictText(result)}`);
					}
				}
			}
			expect(failures).toEqual([]);
		},
		CONTROL_TIMEOUT_MS,
	);

	it(
		"fails a missing sixth argument, a wrong module kind, extra keys and a swallowed clone error",
		async () => {
			const controls = await controlCells();
			const failures: string[] = [];
			const counts = { sixth: 0, kind: 0, keys: 0, clone: 0 };
			const check = (
				label: string,
				plan: FixturePlan,
				native: JsonObject,
				planted: JsonObject,
				count: keyof typeof counts,
			): void => {
				counts[count]++;
				const result = compareFixture(plan, native, planted);
				if (!isRejectedControl(result)) failures.push(`${plan.cell}/${plan.id} ${label}: ${verdictText(result)}`);
			};
			const evidence = (kind: ModuleKind): Json => {
				const control = controls.find(candidate => candidate.cell.kind === kind);
				const plan = control?.cell.fixtures.find(fixture => fixture.category === "metadata");
				if (!control || !plan) throw new Error(`failed setup: no ${kind} control fixture`);
				return structuredClone(at(controlFixtures(control, plan).native, "kindEvidence") ?? null);
			};
			const otherEvidence = { cjs: evidence("es"), es: evidence("cjs") };
			const cloned = resultOf("MOP7", {});
			const refused = resultOf("MOP7", () => undefined);
			for (const control of controls) {
				for (const plan of control.cell.fixtures) {
					const { native, twin } = controlFixtures(control, plan);
					if (at(native, "wrapper", "has5") === true) {
						const planted = structuredClone(twin);
						const wrapper = at(planted, "wrapper");
						if (!isJsonObject(wrapper)) throw new Error(`failed setup: no wrapper in ${plan.id}`);
						const length = typeof wrapper.length === "number" ? wrapper.length : 6;
						const argumentTypes = [...arrayOf(wrapper.argumentTypes)];
						argumentTypes[5] = "undefined";
						Object.assign(wrapper, {
							length: Math.min(length, 5),
							has5: false,
							ownsIndex5: false,
							type5: "undefined",
							argumentTypes,
						});
						check("missing sixth argument", plan, native, planted, "sixth");
					}
					if (plan.row === "MOP1" || plan.category === "arity") {
						const planted = structuredClone(twin);
						planted.kindEvidence = structuredClone(otherEvidence[plan.kind]);
						check("wrong module kind", plan, native, planted, "kind");
					}
					if (plan.row === "MREM2") {
						for (const name of [OPERATION.ownKeys, OPERATION.keys, OPERATION.forIn]) {
							const planted = structuredClone(twin);
							const entry = arrayOf(planted.operations).find(candidate => at(candidate, "operation") === name);
							const keys = at(entry, "result", "value");
							if (!Array.isArray(keys)) continue;
							keys.push("ompPlanted");
							check(`extra key in ${name}`, plan, native, planted, "keys");
						}
					}
					if (plan.row === "MREM3" || plan.row === "MREM6") {
						const planted = structuredClone(twin);
						const operations = arrayOf(planted.operations);
						const last = operations[operations.length - 1];
						const name = plan.row === "MREM3" ? descriptorOperation("ompPlanted") : valueOperation("ompPlanted");
						if (Array.isArray(planted.operations) && last !== undefined) {
							planted.operations.push({ operation: name, result: structuredClone(at(last, "result") ?? null) });
							check(`extra key ${name}`, plan, native, planted, "keys");
						}
					}
					if (plan.row === "MOP7") {
						if (at(native, "operations", 0, "result", "ok") === false) {
							check(
								"swallowed clone error",
								plan,
								native,
								withPlant(twin, { label: "clone", path: ["operations", 0, "result"], value: cloned }),
								"clone",
							);
						}
						const refusing = withPlant(native, {
							label: "refused",
							path: ["operations", 0, "result"],
							value: refused,
						});
						check(
							"swallowed clone error of a refused clone",
							plan,
							refusing,
							withPlant(twin, { label: "swallowed", path: ["operations", 0, "result"], value: cloned }),
							"clone",
						);
						const codeless = structuredClone(refused);
						const error = at(codeless, "error");
						if (isJsonObject(error)) {
							error.hasCode = !error.hasCode;
							error.code = error.hasCode ? { type: "number", value: 25 } : null;
							check(
								"clone error with another code presence",
								plan,
								refusing,
								withPlant(twin, { label: "code", path: ["operations", 0, "result"], value: codeless }),
								"clone",
							);
						}
					}
				}
			}
			expect(failures).toEqual([]);
			expect(
				Object.values(counts).every(count => count > 0),
				JSON.stringify(counts),
			).toBe(true);
		},
		CONTROL_TIMEOUT_MS,
	);

	it(
		"reports missing loader metadata as failed setup, never as a pass or a negative control",
		async () => {
			const failures: string[] = [];
			for (const control of await controlCells()) {
				const plan = control.cell.fixtures.find(fixture => fixture.row === "MOP1");
				if (!plan) throw new Error(`failed setup: no MOP1 control fixture in ${control.cell.id}`);
				const { native, twin } = controlFixtures(control, plan);
				const cases: [string, JsonObject][] = [
					[
						"metadata that is not an object",
						{ ...structuredClone(twin), metadata: { present: false, type: "undefined" }, operations: [] },
					],
					[
						"a failed load",
						{
							...structuredClone(twin),
							load: outcome(() => {
								throw new SyntaxError("planted load failure");
							}),
							kindEvidence: null,
							wrapper: null,
							formFacts: null,
							metadata: { present: false, type: "not loaded" },
							operations: [],
						},
					],
				];
				for (const [label, fixture] of cases) {
					const result = compareFixture(plan, native, fixture);
					if (result.setup.length === 0) failures.push(`${control.cell.id} ${label}: ${verdictText(result)}`);
					if (isRejectedControl(result))
						failures.push(`${control.cell.id} ${label}: counted as a negative control`);
				}
				const refused: JsonObject = {
					...structuredClone(control.twin),
					setup: { ok: false, reason: "environment-names", unexpected: ["OMP_METADATA_UNEXPECTED"], missing: [] },
					fixtures: [],
				};
				const verdicts = compareCell(
					control.cell,
					recordOutcome("native", control.native),
					recordOutcome("loader", refused),
				);
				if (verdicts.some(verdict => verdict.setup.length === 0 || isRejectedControl(verdict))) {
					failures.push(`${control.cell.id}: a refused loader child left a fixture outside failed setup`);
				}
			}
			expect(failures).toEqual([]);
		},
		CONTROL_TIMEOUT_MS,
	);

	it("fails setup when a child environment name is outside the allowlist", async () => {
		const [cell] = await prepareCells([{ kind: "es", entryMode: "import", keyFamily: "mtime" }], false);
		const exact = await runChild(cell, "native");
		const { TZ: _dropped, ...kept } = childEnvironment(cell, "native");
		const altered = await runChild(
			cell,
			"native",
			[],
			Object.freeze({ ...kept, OMP_METADATA_UNEXPECTED: "fixture" }),
		);
		expect(exact.setup).toEqual([]);
		expect(at(altered.record ?? null, "setup")).toEqual({
			ok: false,
			reason: "environment-names",
			unexpected: ["OMP_METADATA_UNEXPECTED"],
			missing: ["TZ"],
		});
		expect(altered.setup).toHaveLength(1);
	}, 60_000);
});
