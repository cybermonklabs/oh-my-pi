/**
 * Probe of `import.meta.require` on loader-produced metadata, beside native controls.
 *
 * Three metadata sources run, each under the default key family (`?mtime=<rank>`) and the
 * `reload: false` family (`?omp-context=<rank>`): a CommonJS subject reached by an ES import
 * (`cjs-import`), a CommonJS subject reached by a require (`cjs-require`), and an ES subject
 * reached by an ES import (`es-import`). For each, a native child and a production-loader
 * child record two things on the same Bun build:
 * - the shape of the metadata's `require`: rows MOP2-MOP4 and MREM2-MREM7, run by
 *   `runMetadataChild` of `legacy-pi-metadata-child.ts` on the fixtures of those rows;
 * - who owns what that `require` returns, run by `legacy-pi-metadata-require-probe-child.ts`.
 * The probe prints one JSON record after {@link PROBE_MARKER} and writes the same record, with
 * its complete failure list, to the file that `OMP_TEST_REQUIRE_PROBE_OUT` names, when set.
 * It judges no producer: a row passes when its children observed every field it records, and
 * data that is missing is failed setup.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	CONSOLE_BEGIN,
	CONSOLE_END,
	type ChildSide,
	type ChildSpec,
	descriptorOperation,
	type EntryMode,
	type FixtureSpec,
	integrityOperation,
	type Json,
	type JsonObject,
	type KeyFamily,
	type MetadataEnvName,
	type ModuleKind,
	mutationOperations,
	OPERATION,
	PACKAGE_DEPENDENCY,
	RECORD_MARKER,
	valueOperation,
} from "./legacy-pi-metadata-child";
import { EVALUATION_LOG, OWNERSHIP_MARKER, type OwnershipSpec } from "./legacy-pi-metadata-require-probe-child";

const PROBE_MARKER = "<<omp-metadata-require-probe>>";
/** The output file of the probe record; the test preload keeps `OMP_TEST_*` names only. */
const OUTPUT_NAME = "OMP_TEST_REQUIRE_PROBE_OUT";
const CHILD_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 900_000;
/** Cells that run at once; each cell runs its four children together. */
const CELL_POOL = 2;
const FIXTURE_VALUE = "omp-metadata-fixture-value";
const SIDES = ["native", "loader"] as const;
const HELPER_PATH = path.join(import.meta.dir, "legacy-pi-metadata-child.ts");
const OWNERSHIP_PATH = path.join(import.meta.dir, "legacy-pi-metadata-require-probe-child.ts");
const LOADER_PATH = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);

type Source = "cjs-import" | "cjs-require" | "es-import";
type CellSpec = { source: Source; kind: ModuleKind; entryMode: EntryMode; keyFamily: KeyFamily };
const SOURCES: readonly Omit<CellSpec, "keyFamily">[] = [
	{ source: "cjs-import", kind: "cjs", entryMode: "import" },
	{ source: "cjs-require", kind: "cjs", entryMode: "require" },
	{ source: "es-import", kind: "es", entryMode: "import" },
];
const CELLS: readonly CellSpec[] = SOURCES.flatMap(source =>
	(["mtime", "omp-context"] as const).map(keyFamily => ({ ...source, keyFamily })),
);

/** The rows and variants whose values for `require` the probe records, each on a fixture of its own. */
const SHAPE_ROWS: readonly (readonly [row: string, variant: string])[] = [
	["MOP2", "call"],
	["MOP3", "call"],
	["MOP4", "call"],
	["MREM2", "call"],
	["MREM3", "call"],
	["MREM4", "assign:require"],
	["MREM4", "define:require"],
	["MREM4", "delete:require"],
	["MREM5", "state"],
	["MREM5", "preventExtensions"],
	["MREM5", "seal"],
	["MREM5", "freeze"],
	["MREM6", "call"],
	["MREM7", "call"],
];
const MUTATIONS = ["assign", "define", "delete"] as const;
const INTEGRITY_OPERATIONS = ["preventExtensions", "seal", "freeze"] as const;
const STATE_OPERATIONS = [
	["isExtensible", OPERATION.isExtensible],
	["isFrozen", OPERATION.isFrozen],
	["isSealed", OPERATION.isSealed],
] as const;
const OWNERSHIP_FIELDS = ["metaRequire", "graphTarget", "outsideTarget", "resolve", "cache", "main", "name"] as const;

// The fixture texts of the metadata rows (`legacy-pi-metadata.test.ts`): source MAR1 and the ES subject.
const KIND_PROBE = [
	"const ompKind = {",
	"\tthisType: typeof this,",
	'\tthisIsExports: typeof exports === "object" && this === exports,',
	"\targumentsType: typeof arguments,",
	"\tmoduleType: typeof module,",
	"\texportsType: typeof exports,",
	"};",
].join("\n");
const CJS_SUBJECT = [
	KIND_PROBE,
	"module.exports = {",
	"\tompKind,",
	"\tompSelf: this,",
	"\tompWrapper: arguments,",
	'\tdep: require("./dep.cjs"),',
	`\tpkg: require(${JSON.stringify(PACKAGE_DEPENDENCY)}),`,
	"};",
	"module.exports.meta = import.meta;",
	"",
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

/** A fixture file that appends its name to the evaluation log each time it is evaluated. */
function loggingSource(label: string): string {
	const log = `require("node:path").join(__dirname, ${JSON.stringify(EVALUATION_LOG)})`;
	return [
		`require("node:fs").appendFileSync(${log}, ${JSON.stringify(`${label}\n`)});`,
		`module.exports = { name: ${JSON.stringify(label)} };`,
		"",
	].join("\n");
}

function subjectFile(cell: CellSpec): string {
	return cell.kind === "es" ? "subject.mjs" : "subject.cjs";
}

/** A shape fixture's entry, as the metadata rows write it; an ownership entry also reaches the graph file. */
function entrySource(cell: CellSpec, reachesDependency: boolean): string {
	const subject = JSON.stringify(`./${subjectFile(cell)}`);
	if (cell.entryMode === "require") {
		return reachesDependency
			? `module.exports = { subject: require(${subject}), dep: require("./dep.cjs") };\n`
			: `module.exports = { subject: require(${subject}) };\n`;
	}
	const subjectImport =
		cell.kind === "es" ? `import * as subject from ${subject};` : `import subject from ${subject};`;
	return reachesDependency
		? `${subjectImport}\nimport dep from "./dep.cjs";\nexport { dep, subject };\n`
		: `${subjectImport}\nexport { subject };\n`;
}

type CellPlan = CellSpec & {
	id: string;
	dir: string;
	shape: FixtureSpec[];
	ownership: Record<ChildSide, OwnershipSpec>;
};

const roots: string[] = [];

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
	await Promise.all(Object.entries(files).map(([name, content]) => Bun.write(path.join(root, name), content)));
}

async function planCell(base: string, spec: CellSpec): Promise<CellPlan> {
	const id = `${spec.source}-${spec.keyFamily}`;
	const dir = path.join(base, id);
	const entryFile = spec.entryMode === "import" ? "entry.mjs" : "entry.cjs";
	const subjectSource = spec.kind === "es" ? ES_SUBJECT : CJS_SUBJECT;
	const source = spec.kind === "es" ? "ES" : "MAR1";
	const shape: FixtureSpec[] = [];
	for (const [row, variant] of SHAPE_ROWS) {
		const root = path.join(dir, "fixtures", String(shape.length).padStart(3, "0"));
		const otherPath = path.join(root, "other", "anchor.cjs");
		const fixtureId = `${row}/${variant}/${source}`;
		await writeFiles(root, {
			...SUPPORT_FILES,
			[entryFile]: entrySource(spec, false),
			[subjectFile(spec)]: subjectSource,
		});
		shape.push({
			id: fixtureId,
			row,
			variant,
			source,
			kind: spec.kind,
			metaAccess: "import.meta",
			entryMode: spec.entryMode,
			keyFamily: spec.keyFamily,
			entryPath: path.join(root, entryFile),
			subjectPath: path.join(root, subjectFile(spec)),
			otherPath,
			otherDir: path.dirname(otherPath),
			otherUrl: url.pathToFileURL(otherPath).href,
			consoleToken: `${id}:${fixtureId}`,
			evaluation: "eager",
		});
	}
	const ownership = {} as Record<ChildSide, OwnershipSpec>;
	for (const side of SIDES) {
		// Each side has a root of its own, so that each evaluation log counts one child's evaluations.
		const root = path.join(dir, `ownership-${side}`);
		await writeFiles(root, {
			...SUPPORT_FILES,
			"dep.cjs": loggingSource("dep"),
			"outside.cjs": loggingSource("outside"),
			[entryFile]: entrySource(spec, true),
			[subjectFile(spec)]: subjectSource,
		});
		ownership[side] = {
			side,
			cell: id,
			executable: process.execPath,
			loaderPath: side === "loader" ? LOADER_PATH : null,
			kind: spec.kind,
			entryMode: spec.entryMode,
			keyFamily: spec.keyFamily,
			root,
			entryPath: path.join(root, entryFile),
			subjectPath: path.join(root, subjectFile(spec)),
		};
	}
	await fs.promises.mkdir(path.join(dir, "runners"), { recursive: true });
	return { ...spec, id, dir, shape, ownership };
}

/** The frozen allowlist of `METADATA_ENV_NAMES`: fixture-owned directories and fixed values. */
function childEnvironment(dir: string): Readonly<Record<MetadataEnvName, string>> {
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

type ChildRun = { record: JsonObject | null; stdout: string; setup: string[] };

/** One child process: a runner that imports one child module, in a frozen environment of its own. */
async function runChild(cell: CellPlan, name: string, runner: string, marker: string): Promise<ChildRun> {
	const environmentPath = path.join(cell.dir, `environment-${name}`);
	await Promise.all(
		["home", "tmp", "cache"].map(dir => fs.promises.mkdir(path.join(environmentPath, dir), { recursive: true })),
	);
	const runnerPath = path.join(cell.dir, "runners", `${name}.mjs`);
	await Bun.write(runnerPath, runner);
	// The spawn timeout only stops a hung child; a stopped child is failed setup.
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runnerPath], {
		cwd: cell.dir,
		env: childEnvironment(environmentPath),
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
	const setup: string[] = [];
	if (child.signalCode === "SIGKILL") setup.push(`timed out after ${CHILD_TIMEOUT_MS} ms`);
	if (exitCode !== 0) {
		setup.push(`exited with ${exitCode}: ${stderr.replaceAll(environmentPath, "<child environment>").trim()}`);
	}
	const markerIndex = stdout.lastIndexOf(marker);
	if (markerIndex < 0) return { record: null, stdout, setup: [...setup, "printed no record"] };
	let record: Json;
	try {
		record = JSON.parse(stdout.slice(markerIndex + marker.length).split("\n", 1)[0] ?? "");
	} catch (error) {
		return { record: null, stdout, setup: [...setup, `printed an unreadable record: ${String(error)}`] };
	}
	if (!isJsonObject(record)) return { record: null, stdout, setup: [...setup, "printed a record of another shape"] };
	if (at(record, "setup", "ok") !== true) setup.push(`setup refused: ${JSON.stringify(record.setup)}`);
	if (at(record, "bun", "sameExecutable") !== true) setup.push("the child ran another executable");
	return { record, stdout, setup };
}

/** The value of an outcome that returned; for one that threw, the name and code of what it threw. */
function settled(value: Json | undefined): Json | undefined {
	if (!isJsonObject(value) || typeof value.ok !== "boolean") return value;
	if (value.ok) return value.value;
	return { threw: at(value, "error", "name") ?? null, code: at(value, "error", "code") ?? null };
}

/** What a call returned: its category and tag, whether it is the subject's static record, or what it threw. */
function returnedFacts(returned: Json | undefined): Json | undefined {
	const value = settled(returned);
	if (!isJsonObject(value) || "threw" in value) return value;
	const facts: JsonObject = {};
	for (const key of ["type", "value", "isStaticDependency", "isStaticPackage"]) {
		if (key in value) facts[key] = value[key];
	}
	if ("tag" in value) facts.tag = settled(value.tag) ?? null;
	return facts;
}

/** Fixture roots and record ranks written alike for every cell and side. */
function normalized(value: Json, cellDir: string): Json {
	if (typeof value === "string") {
		return value
			.replace(new RegExp(`${RegExp.escape(cellDir)}/(?:fixtures/\\d+|ownership-(?:native|loader))`, "g"), "<root>")
			.replace(/\?(mtime|omp-context)=\d+/g, "?$1=<rank>");
	}
	if (Array.isArray(value)) return value.map(item => normalized(item, cellDir));
	if (!isJsonObject(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalized(item, cellDir)]));
}

/** The text that `console.log(meta)` printed between the console markers of `token`. */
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

/**
 * The values for `require` of one side's shape record, by field name. A field that the
 * record does not hold is named in `missing`.
 */
function shapeSummary(cell: CellPlan, run: ChildRun, missing: string[]): JsonObject {
	const summary: JsonObject = {};
	const fixtures = new Map(
		arrayOf(run.record?.fixtures).map((fixture): [Json | undefined, Json] => [at(fixture, "id"), fixture]),
	);
	const operations = (row: string, variant: string): Map<string, Json> => {
		const plan = cell.shape.find(fixture => fixture.row === row && fixture.variant === variant);
		const fixture = plan ? fixtures.get(plan.id) : undefined;
		if (!plan || !fixture) {
			missing.push(`no record of fixture ${row}/${variant}`);
			return new Map();
		}
		if (at(fixture, "load", "ok") !== true) {
			missing.push(`${plan.id}: the load failed: ${JSON.stringify(at(fixture, "load"))}`);
		}
		if (at(fixture, "metadata", "present") !== true) {
			missing.push(`${plan.id}: no metadata: ${JSON.stringify(at(fixture, "metadata"))}`);
		}
		return new Map(
			arrayOf(at(fixture, "operations")).map((entry): [string, Json] => [
				String(at(entry, "operation")),
				at(entry, "result") ?? null,
			]),
		);
	};
	const put = (name: string, value: Json | undefined): void => {
		if (value === undefined) missing.push(`no value for ${name}`);
		summary[name] = value === undefined ? null : normalized(value, cell.dir);
	};

	for (const group of ["MOP2", "MOP3", "MOP4"] as const) {
		put(group, settled(operations(group, "call").get(OPERATION[group])));
	}

	const keys = operations("MREM2", "call");
	put("ownKeys", settled(keys.get(OPERATION.ownKeys)));
	put("objectKeys", settled(keys.get(OPERATION.keys)));
	put("forIn", settled(keys.get(OPERATION.forIn)));

	const descriptors = operations("MREM3", "call");
	const requireDescriptor = settled(descriptors.get(descriptorOperation("require")));
	put("in", settled(at(requireDescriptor, "in")));
	put("own", settled(at(requireDescriptor, "own")));
	put("inherited", settled(at(requireDescriptor, "inherited")));
	put("chain", settled(at(settled(descriptors.get(OPERATION.discovery)), "chain")));
	put("MREM3.order", descriptors.size > 0 ? [...descriptors.keys()] : undefined);

	for (const action of MUTATIONS) {
		const variant = `${action}:require`;
		const [before, act, after] = mutationOperations(variant);
		const row = operations("MREM4", variant);
		for (const [moment, label] of [
			["before", before],
			["after", after],
		] as const) {
			const snapshot = settled(row.get(label));
			const read = settled(at(snapshot, "read"));
			put(`MREM4.${action}.${moment}.own`, settled(at(snapshot, "own")));
			put(`MREM4.${action}.${moment}.ownKeys`, settled(at(snapshot, "ownKeys")));
			put(`MREM4.${action}.${moment}.readName`, settled(at(read, "name")));
			put(`MREM4.${action}.${moment}.readIsAssignedFixture`, at(read, "isAssignedFixture"));
			put(`MREM4.${action}.${moment}.firstCallReturned`, returnedFacts(at(read, "calls", 0, "returned")));
		}
		put(`MREM4.${action}.act`, settled(row.get(act)));
	}

	const state = operations("MREM5", "state");
	for (const [field, label] of STATE_OPERATIONS) put(`MREM5.state.${field}`, settled(state.get(label)));
	for (const operation of INTEGRITY_OPERATIONS) {
		const row = operations("MREM5", operation);
		put(`MREM5.${operation}.applied`, settled(row.get(integrityOperation(operation))));
		for (const [moment, label] of [
			["after", OPERATION.integrityAfter],
			["final", OPERATION.integrityFinal],
		] as const) {
			const snapshot = settled(row.get(label));
			for (const field of ["isExtensible", "isFrozen", "isSealed", "ownKeys"]) {
				put(`MREM5.${operation}.${moment}.${field}`, settled(at(snapshot, field)));
			}
		}
	}

	const values = operations("MREM6", "call");
	const requireValue = values.get(valueOperation("require"));
	const read = settled(at(requireValue, "read"));
	const members = settled(at(read, "members"));
	const calls = at(read, "calls");
	put("MREM6.present", settled(at(requireValue, "present")));
	put("MREM6.type", at(read, "type"));
	put("MREM6.name", settled(at(read, "name")));
	put("MREM6.length", settled(at(read, "length")));
	put("MREM6.stableIdentity", settled(at(read, "stableIdentity")));
	put("MREM6.ownKeys", settled(at(read, "ownKeys")));
	put(
		"MREM6.members",
		Array.isArray(members)
			? members.map(member => ({
					key: at(member, "key") ?? null,
					descriptor: at(member, "descriptor") ?? null,
					returned: returnedFacts(at(member, "returned")) ?? null,
				}))
			: undefined,
	);
	put(
		"MREM6.calls",
		Array.isArray(calls)
			? calls.map(call => ({
					call: at(call, "call") ?? null,
					returned: returnedFacts(at(call, "returned")) ?? null,
				}))
			: undefined,
	);
	put("MREM6.order", values.size > 0 ? [...values.keys()] : undefined);

	const inspection = operations("MREM7", "call");
	const token = at(inspection.get(OPERATION.console), "token");
	put("MREM7.console", typeof token === "string" ? (consoleCapture(run.stdout, token) ?? undefined) : undefined);
	put("MREM7.format", settled(inspection.get(OPERATION.format)));
	put("MREM7.bunDepth", settled(inspection.get(OPERATION.bunDepth)));
	put("MREM7.utilDepth", settled(inspection.get(OPERATION.utilDepth)));
	return summary;
}

/** The ownership record of one side; each field of it that the child did not observe is named in `missing`. */
function ownershipSummary(cell: CellPlan, run: ChildRun, missing: string[]): Json {
	const ownership = at(run.record ?? undefined, "ownership");
	if (!isJsonObject(ownership)) {
		missing.push("no ownership record");
		return null;
	}
	if (at(ownership, "load", "ok") !== true) missing.push(`the load failed: ${JSON.stringify(ownership.load)}`);
	if (at(ownership, "metadata", "present") !== true) {
		missing.push(`no metadata: ${JSON.stringify(ownership.metadata)}`);
	}
	for (const field of OWNERSHIP_FIELDS) {
		if (ownership[field] === undefined) missing.push(`no value for ownership ${field}`);
	}
	return normalized(ownership, cell.dir);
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

async function fileDigest(file: string): Promise<string> {
	try {
		return new Bun.CryptoHasher("sha256").update(await Bun.file(file).bytes()).digest("hex");
	} catch (error) {
		return `unreadable: ${String(error)}`;
	}
}

async function executableDigest(): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(process.execPath).stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

/** A runner that imports one export of a child module and calls it with `spec`, and nothing else. */
function runnerSource(modulePath: string, entry: string, spec: ChildSpec | OwnershipSpec): string {
	return `import { ${entry} } from ${JSON.stringify(modulePath)};\nawait ${entry}(${JSON.stringify(spec)});\n`;
}

type CellResult = { cell: string; record: JsonObject; failures: string[] };

async function probeCell(cell: CellPlan): Promise<CellResult> {
	const shapeRuns = SIDES.map(side => {
		const spec: ChildSpec = {
			side,
			cell: cell.id,
			executable: process.execPath,
			loaderPath: side === "loader" ? LOADER_PATH : null,
			fixtures: cell.shape,
		};
		return runChild(cell, `shape-${side}`, runnerSource(HELPER_PATH, "runMetadataChild", spec), RECORD_MARKER);
	});
	const ownershipRuns = SIDES.map(side => {
		const runner = runnerSource(OWNERSHIP_PATH, "runOwnershipChild", cell.ownership[side]);
		return runChild(cell, `ownership-${side}`, runner, OWNERSHIP_MARKER);
	});
	const [shapeNative, shapeLoader, ownershipNative, ownershipLoader] = await Promise.all([
		...shapeRuns,
		...ownershipRuns,
	]);
	const failures: string[] = [];
	const part = (label: string, run: ChildRun, summarize: (missing: string[]) => Json): Json => {
		const missing = [...run.setup];
		const summary = run.record ? summarize(missing) : null;
		failures.push(...missing.map(line => `${cell.id} ${label}: ${line}`));
		return summary;
	};
	const record: JsonObject = {
		cell: cell.id,
		source: cell.source,
		kind: cell.kind,
		entryMode: cell.entryMode,
		keyFamily: cell.keyFamily,
		shape: {
			native: part("shape native", shapeNative, missing => shapeSummary(cell, shapeNative, missing)),
			loader: part("shape loader", shapeLoader, missing => shapeSummary(cell, shapeLoader, missing)),
		},
		ownership: {
			native: part("ownership native", ownershipNative, missing => ownershipSummary(cell, ownershipNative, missing)),
			loader: part("ownership loader", ownershipLoader, missing => ownershipSummary(cell, ownershipLoader, missing)),
		},
		childRecords: {
			shapeNative: shapeNative.record,
			shapeLoader: shapeLoader.record,
			ownershipNative: ownershipNative.record,
			ownershipLoader: ownershipLoader.record,
		},
	};
	return { cell: cell.id, record, failures };
}

let probePromise: Promise<Map<string, string[]>> | undefined;

/** Runs every cell once, then prints the record and writes it to the output file before any row asserts. */
function runProbe(): Promise<Map<string, string[]>> {
	probePromise ??= (async () => {
		const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-require-probe-")));
		roots.push(base);
		const cells: CellPlan[] = [];
		for (const spec of CELLS) cells.push(await planCell(base, spec));
		// A cell that throws is a failed row of the record, so that the record is written for every cell.
		const results = await inPool(
			cells.map(
				cell => () =>
					probeCell(cell).catch((error: unknown): CellResult => ({
						cell: cell.id,
						record: { cell: cell.id, error: String(error) },
						failures: [`${cell.id}: the probe threw: ${error instanceof Error ? error.stack : String(error)}`],
					})),
			),
			CELL_POOL,
		);
		const failures = results.flatMap(result => result.failures);
		const serialized = JSON.stringify({
			probe: "import.meta.require shape and ownership",
			bun: { version: Bun.version, revision: Bun.revision },
			executableSha256: await executableDigest(),
			files: {
				probe: await fileDigest(import.meta.path),
				ownershipChild: await fileDigest(OWNERSHIP_PATH),
				metadataChild: await fileDigest(HELPER_PATH),
				loader: await fileDigest(LOADER_PATH),
			},
			cells: results.map(result => result.record),
			failureCount: failures.length,
			failures,
		});
		console.log(`${PROBE_MARKER}${serialized}`);
		const target = process.env[OUTPUT_NAME];
		if (target) await Bun.write(target, `${serialized}\n`);
		return new Map(results.map((result): [string, string[]] => [result.cell, result.failures]));
	})();
	return probePromise;
}

afterAll(async () => {
	await Promise.all(roots.map(root => removeWithRetries(root)));
});

describe("import.meta.require shape and ownership probe", () => {
	for (const cell of CELLS) {
		const id = `${cell.source}-${cell.keyFamily}`;
		it(
			`observes every field of ${id} on the native and the loader side`,
			async () => {
				const lines = (await runProbe()).get(id) ?? [`no result for ${id}`];
				expect(lines, `${lines.length} failed setup line(s)\n${lines.join("\n")}`).toEqual([]);
			},
			PROBE_TIMEOUT_MS,
		);
	}
});
