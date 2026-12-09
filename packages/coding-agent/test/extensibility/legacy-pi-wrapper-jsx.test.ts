/**
 * H2 rows for the fixed CommonJS wrapper names (`WRAP-INV`) and for the startup JSX and
 * TypeScript configuration of transformed CommonJS bodies (`JSX-*`, `CHDIR`, `TS-ELIDE`).
 *
 * Each row runs beside a native copy of its fixture on the same Bun build. The native child
 * and the production-loader child of a cell start with the same working directory,
 * configuration files, command-line flags and frozen environment, share the fixture files
 * and nothing else, and each prints one JSON record. In `WRAP-INV` the native child requires
 * the CommonJS subject and the loader child loads an extension whose entry requires it; in
 * the other rows both children acquire the same extension entry, by native `import()` and by
 * `loadLegacyPiModule`. One comparator decides every row: binding values, JSX results,
 * missing-runtime failures, parse rejections, the subjects' own records and
 * `process.execArgv` equal native. No expectation is copied from a prediction.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	type Acquisition,
	type CaseSpec,
	type ChildEnvName,
	type ChildSide,
	type ChildSpec,
	DECLARED_MARKER,
	type Json,
	type JsonObject,
	RECORD_MARKER,
	SINK_KEY,
	type Step,
} from "../fixtures/legacy-pi-wrapper-jsx/child";

const roots: string[] = [];
/** Cells that run at once; a cell runs its native and its first loader child together unless a step writes a file. */
const CELL_POOL = 2;
const CHILD_TIMEOUT_MS = 300_000;
const ROW_TIMEOUT_MS = 900_000;
const CHILD_PATH = path.join(import.meta.dir, "..", "fixtures", "legacy-pi-wrapper-jsx", "child.ts");
const LOADER_PATH = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);
const EXPECTED_BUN: Json = { version: Bun.version, revision: Bun.revision, sameExecutable: true };
/** Flags of every child, before each cell's own startup flags. */
const BASE_FLAGS = ["--no-env-file", "--no-install"] as const;
const SINK = `globalThis[Symbol.for(${JSON.stringify(SINK_KEY)})]`;

type CellInput = {
	id: string;
	/** Fixture files, relative to the fixture root. */
	files: Readonly<Record<string, string>>;
	/** Files in the children's home directory. */
	home?: Readonly<Record<string, string>>;
	/** The startup working directory, relative to the fixture root; the root by default. */
	cwd?: string;
	/** Bun flags before the runner, so they reach `process.execArgv`. */
	flags?: (root: string) => string[];
	cases: (root: string) => { native: CaseSpec[]; loader: CaseSpec[] };
	/** 2: a second loader child with the same environment reads the extension parse cache warm. */
	loaderRuns?: number;
	requiresCache?: boolean;
};

type CellPlan = {
	id: string;
	root: string;
	cwd: string;
	environment: string;
	flags: readonly string[];
	native: readonly CaseSpec[];
	loader: readonly CaseSpec[];
	loaderRuns: number;
	requiresCache: boolean;
	fixtureSha256: string;
	/**
	 * Files that a step writes after startup. Such a cell runs its children one after
	 * another and restores the fixture between them, so each child starts from the same files.
	 */
	written: readonly string[];
	files: Readonly<Record<string, string>>;
};

type ChildOutcome = { side: ChildSide; run: number; record: JsonObject | null; setup: string[] };
type CellResult = { cell: CellPlan; native: ChildOutcome; loaders: ChildOutcome[] };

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

function same(left: Json | undefined, right: Json | undefined): boolean {
	return Bun.deepEquals(left, right, true);
}

function brief(value: Json | undefined): string {
	const text = JSON.stringify(value ?? "absent");
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** The path of the first difference, for messages. */
function firstDifference(left: Json | undefined, right: Json | undefined, where = ""): string {
	if (same(left, right)) return "";
	if (isJsonObject(left) && isJsonObject(right)) {
		for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
			if (!same(left[key], right[key])) return firstDifference(left[key], right[key], `${where}.${key}`);
		}
	}
	if (Array.isArray(left) && Array.isArray(right)) {
		for (let index = 0; index < Math.max(left.length, right.length); index++) {
			if (!same(left[index], right[index])) return firstDifference(left[index], right[index], `${where}[${index}]`);
		}
	}
	return where || "<root>";
}

/** Whether `flags` appear in `argv` in order and together. */
function containsRun(argv: readonly Json[], flags: readonly string[]): boolean {
	for (let start = 0; start + flags.length <= argv.length; start++) {
		if (flags.every((flag, offset) => argv[start + offset] === flag)) return true;
	}
	return false;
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

async function prepareCells(row: string, inputs: readonly CellInput[]): Promise<CellPlan[]> {
	const slug = row.toLowerCase().replace(/[^a-z0-9]+/g, "-");
	const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), `omp-${slug}-`)));
	roots.push(base);
	return Promise.all(
		inputs.map(async (input, index): Promise<CellPlan> => {
			const root = path.join(base, `cell-${index}`);
			const environment = path.join(base, `environment-${index}`);
			await Promise.all(
				Object.entries(input.files).map(([name, content]) => Bun.write(path.join(root, name), content)),
			);
			for (const name of ["home", "tmp", path.join("cache", "omp")]) {
				await fs.promises.mkdir(path.join(environment, name), { recursive: true });
			}
			await Promise.all(
				Object.entries(input.home ?? {}).map(([name, content]) =>
					Bun.write(path.join(environment, "home", name), content),
				),
			);
			const cwd = path.join(root, input.cwd ?? "");
			await fs.promises.mkdir(path.join(cwd, ".runners"), { recursive: true });
			const { native, loader } = input.cases(root);
			const written = native.flatMap(spec => spec.steps.flatMap(step => (step.kind === "write" ? [step.path] : [])));
			return {
				id: input.id,
				root,
				cwd,
				environment,
				flags: input.flags?.(root) ?? [],
				native,
				loader,
				loaderRuns: input.loaderRuns ?? 1,
				requiresCache: input.requiresCache ?? false,
				fixtureSha256: new Bun.CryptoHasher("sha256")
					.update(JSON.stringify(Object.entries(input.files).sort(([a], [b]) => a.localeCompare(b))))
					.digest("hex"),
				written,
				files: input.files,
			};
		}),
	);
}

/** The frozen allowlist: fixture-owned directories and fixed values. Nothing comes from this process's environment. */
function childEnvironment(environment: string): Readonly<Record<ChildEnvName, string>> {
	return Object.freeze({
		HOME: path.join(environment, "home"),
		TMPDIR: path.join(environment, "tmp"),
		XDG_CACHE_HOME: path.join(environment, "cache"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		NO_COLOR: "1",
		TZ: "UTC",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
	});
}

/** The runner imports the helper only; the loader child imports the loader after its environment check. */
function runnerSource(spec: ChildSpec): string {
	return [
		`import { runWrapperJsxChild } from ${JSON.stringify(CHILD_PATH)};`,
		`await runWrapperJsxChild(${JSON.stringify(spec)});`,
		"",
	].join("\n");
}

function parseChild(
	side: ChildSide,
	run: number,
	stdout: string,
	stderr: string,
	exitCode: number,
	timedOut: boolean,
): ChildOutcome {
	const setup: string[] = [];
	if (timedOut) setup.push(`timed out after ${CHILD_TIMEOUT_MS} ms`);
	if (exitCode !== 0) setup.push(`exited with ${exitCode}: ${stderr.trim().slice(-2000)}`);
	const marker = stdout.lastIndexOf(RECORD_MARKER);
	if (marker < 0) return { side, run, record: null, setup: [...setup, "printed no record"] };
	let record: Json;
	try {
		record = JSON.parse(stdout.slice(marker + RECORD_MARKER.length).split("\n", 1)[0] ?? "");
	} catch (error) {
		return { side, run, record: null, setup: [...setup, `printed an unreadable record: ${String(error)}`] };
	}
	if (!isJsonObject(record) || !Array.isArray(record.cases)) {
		return { side, run, record: null, setup: [...setup, "printed a record of another shape"] };
	}
	if (at(record, "setup", "ok") !== true) setup.push(`child setup ${brief(at(record, "setup"))}`);
	return { side, run, record, setup };
}

let runnerCount = 0;

/** One child process: the runner, the cell's frozen environment, working directory and flags. */
async function runChild(cell: CellPlan, side: ChildSide, run: number): Promise<ChildOutcome> {
	const spec: ChildSpec = {
		side,
		cell: cell.id,
		executable: process.execPath,
		loaderPath: side === "loader" ? LOADER_PATH : null,
		cases: [...(side === "native" ? cell.native : cell.loader)],
	};
	const runner = path.join(cell.cwd, ".runners", `${side}-${++runnerCount}.mjs`);
	await Bun.write(runner, runnerSource(spec));
	// The spawn timeout only stops a hung child; a stopped child is failed setup.
	const child = Bun.spawn([process.execPath, ...BASE_FLAGS, ...cell.flags, runner], {
		cwd: cell.cwd,
		env: childEnvironment(cell.environment),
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
	return parseChild(side, run, stdout, stderr, exitCode, child.signalCode === "SIGKILL");
}

async function runCells(cells: readonly CellPlan[]): Promise<CellResult[]> {
	return inPool(
		cells.map(cell => async (): Promise<CellResult> => {
			let native: ChildOutcome;
			let first: ChildOutcome;
			if (cell.written.length > 0) {
				native = await runChild(cell, "native", 1);
				await Promise.all(cell.written.map(file => fs.promises.rm(file, { force: true })));
				await Promise.all(
					Object.entries(cell.files).map(([name, content]) => Bun.write(path.join(cell.root, name), content)),
				);
				first = await runChild(cell, "loader", 1);
			} else {
				[native, first] = await Promise.all([runChild(cell, "native", 1), runChild(cell, "loader", 1)]);
			}
			const loaders = [first];
			// A later loader child reuses the first one's environment, so it reads that child's parse cache.
			for (let run = 2; run <= cell.loaderRuns; run++) loaders.push(await runChild(cell, "loader", run));
			return { cell, native, loaders };
		}),
		CELL_POOL,
	);
}

/**
 * What a comparison reads of an outcome: the returned value, or the failure category. A
 * parse rejection is one category whether Bun's parser (`BuildMessage`) or the engine
 * (`SyntaxError`) reported it; any other failure compares its class, code and the words of
 * its message that the case names. Paths and message text are never compared.
 */
function comparable(outcome: Json | undefined): Json {
	if (!isJsonObject(outcome)) return outcome ?? "absent";
	if (outcome.ok === true) return { ok: true, value: outcome.value ?? null };
	const error = isJsonObject(outcome.error) ? outcome.error : {};
	if (error.syntax === true) return { ok: false, syntax: true };
	return {
		ok: false,
		syntax: false,
		thrownType: error.thrownType ?? null,
		name: error.name ?? null,
		constructorName: error.constructorName ?? null,
		code: error.code ?? null,
		mentions: error.mentions ?? null,
	};
}

function caseMap(record: JsonObject): Map<string, JsonObject> {
	const cases = new Map<string, JsonObject>();
	for (const item of arrayOf(record.cases)) {
		const id = at(item, "id");
		if (isJsonObject(item) && typeof id === "string") cases.set(id, item);
	}
	return cases;
}

function acquisitionMap(record: JsonObject): Map<string, Json> {
	const acquisitions = new Map<string, Json>();
	for (const item of arrayOf(record.acquisitions)) {
		const label = at(item, "label");
		if (typeof label === "string") acquisitions.set(label, at(item, "outcome") ?? null);
	}
	return acquisitions;
}

function compareCase(where: string, spec: CaseSpec, native: JsonObject, loader: JsonObject): string[] {
	const failures: string[] = [];
	const steps = [native, loader].map(record => arrayOf(record.steps).map(comparable));
	if (!same(steps[0], steps[1]))
		failures.push(`${where}: steps differ: native ${brief(steps[0])} loader ${brief(steps[1])}`);
	const nativeAcquisitions = acquisitionMap(native);
	const loaderAcquisitions = acquisitionMap(loader);
	for (const { label } of spec.acquisitions) {
		const nativeOutcome = nativeAcquisitions.get(label);
		const loaderOutcome = loaderAcquisitions.get(label);
		if (nativeOutcome === undefined || loaderOutcome === undefined) {
			failures.push(
				`${where}/${label}: the ${nativeOutcome === undefined ? "native" : "loader"} child did not acquire it`,
			);
			continue;
		}
		const left = comparable(nativeOutcome);
		const right = comparable(loaderOutcome);
		if (!same(left, right)) {
			failures.push(
				`${where}/${label}: native ${brief(nativeOutcome)} loader ${brief(loaderOutcome)} (first difference at ${firstDifference(left, right)})`,
			);
		}
	}
	if (!same(native.sink, loader.sink)) {
		failures.push(
			`${where}: the subject's own records differ: native ${brief(native.sink)} loader ${brief(loader.sink)}`,
		);
	}
	return failures;
}

/** Failed setup, a different Bun or startup, and every acquisition or subject record that differs from native. */
function compareChildren(cell: CellPlan, native: ChildOutcome, loader: ChildOutcome): string[] {
	const where = cell.loaderRuns > 1 ? `${cell.id} (loader run ${loader.run})` : cell.id;
	const failures: string[] = [];
	for (const child of [native, loader]) {
		for (const reason of child.setup) failures.push(`${where}: the ${child.side} child failed setup: ${reason}`);
	}
	if (!native.record || !loader.record) return failures;
	for (const child of [native, loader]) {
		if (!same(at(child.record ?? {}, "bun"), EXPECTED_BUN)) {
			failures.push(`${where}: the ${child.side} child ran another Bun: ${brief(at(child.record ?? {}, "bun"))}`);
		}
	}
	const nativeStartup = at(native.record, "startup");
	if (!same(nativeStartup, at(loader.record, "startup"))) {
		failures.push(
			`${where}: startup working directory or process.execArgv differ: native ${brief(nativeStartup)} loader ${brief(at(loader.record, "startup"))}`,
		);
	}
	// The startup configuration module reads these flags from process.execArgv.
	if (cell.flags.length > 0 && !containsRun(arrayOf(at(nativeStartup, "execArgv")), cell.flags)) {
		failures.push(
			`${where}: native process.execArgv does not carry the startup flags ${JSON.stringify(cell.flags)}: ${brief(at(nativeStartup, "execArgv"))}`,
		);
	}
	if (!same(at(native.record, "finalCwd"), at(loader.record, "finalCwd"))) {
		failures.push(
			`${where}: final working directories differ: native ${brief(at(native.record, "finalCwd"))} loader ${brief(at(loader.record, "finalCwd"))}`,
		);
	}
	if (cell.requiresCache && at(loader.record, "cacheAvailable") !== true) {
		failures.push(`${where}: the loader child had no extension parse cache, so its cold or warm path is unproven`);
	}
	const nativeCases = caseMap(native.record);
	const loaderCases = caseMap(loader.record);
	for (const spec of cell.native) {
		const nativeCase = nativeCases.get(spec.id);
		const loaderCase = loaderCases.get(spec.id);
		if (!nativeCase || !loaderCase) {
			failures.push(`${where}/${spec.id}: the ${nativeCase ? "loader" : "native"} child did not execute the case`);
			continue;
		}
		failures.push(...compareCase(`${where}/${spec.id}`, spec, nativeCase, loaderCase));
	}
	return failures;
}

function logRow(row: string, results: readonly CellResult[]): void {
	console.info(
		JSON.stringify({
			case: row,
			bun: { version: Bun.version, revision: Bun.revision },
			cells: results.map(({ cell, native, loaders }) => ({
				id: cell.id,
				fixtureSha256: cell.fixtureSha256,
				flags: cell.flags.map(flag => flag.replaceAll(cell.root, "<root>")),
				cases: cell.native.length,
				acquisitions: cell.native.reduce((count, spec) => count + spec.acquisitions.length, 0),
				children: [native, ...loaders].map(child => ({ side: child.side, run: child.run, setup: child.setup })),
			})),
		}),
	);
}

function rowFailures(results: readonly CellResult[]): string[] {
	return results.flatMap(({ cell, native, loaders }) =>
		loaders.flatMap(loader => compareChildren(cell, native, loader)),
	);
}

/**
 * The evidence record of a row: when `OMP_TEST_WRAPPER_FAILURES_OUT` names a directory, the row's
 * complete failure list, uncapped, is appended as one JSON line to `<dir>/failures.jsonl`.
 * The printed list stays capped; a report counts from this complete list.
 */
async function recordFailures(row: string, failures: readonly string[]): Promise<void> {
	const dir = process.env.OMP_TEST_WRAPPER_FAILURES_OUT;
	if (!dir) return;
	await fs.promises.mkdir(dir, { recursive: true });
	await fs.promises.appendFile(
		path.join(dir, "failures.jsonl"),
		`${JSON.stringify({ row, count: failures.length, failures })}\n`,
	);
}

async function expectNativeParity(row: string, inputs: readonly CellInput[]): Promise<void> {
	const results = await runCells(await prepareCells(row, inputs));
	logRow(row, results);
	const failures = rowFailures(results);
	await recordFailures(row, failures);
	expect(failures.slice(0, 200), `${failures.length} differences from the native twins`).toEqual([]);
}

// === WRAP-INV ===

const WRAPPER_NAMES = ["exports", "require", "module", "__filename", "__dirname", "$Bun_import_meta"] as const;
type WrapperName = (typeof WRAPPER_NAMES)[number];
const DECLARATION_FORMS = ["var", "let", "const", "function", "class", "import"] as const;
type DeclarationForm = (typeof DECLARATION_FORMS)[number];

/**
 * Each declaration form with and without an initializer. A function's initializer is a
 * parameter default and a class's a static field initializer. An import has no `=`
 * initializer: its default binding takes a value from the target and stands for the
 * initialized form, its namespace binding for the other. Function and class text holds
 * {@link DECLARED_MARKER}, so the comparator recognises a declared value.
 */
const DECLARATIONS: Readonly<
	Record<DeclarationForm, { initialized: (name: string) => string; bare: (name: string) => string }>
> = {
	var: { initialized: name => `var ${name} = 17;`, bare: name => `var ${name};` },
	let: { initialized: name => `let ${name} = 17;`, bare: name => `let ${name};` },
	const: { initialized: name => `const ${name} = 17;`, bare: name => `const ${name};` },
	function: {
		initialized: name => `function ${name}(${DECLARED_MARKER} = 17) {\n\treturn ${DECLARED_MARKER};\n}`,
		bare: name => `function ${name}(${DECLARED_MARKER}) {\n\treturn ${DECLARED_MARKER};\n}`,
	},
	class: {
		initialized: name => `class ${name} {\n\tstatic ${DECLARED_MARKER} = 17;\n}`,
		bare: name => `class ${name} {\n\t${DECLARED_MARKER}() {}\n}`,
	},
	import: {
		initialized: name => `import ${name} from "./value.cjs";`,
		bare: name => `import * as ${name} from "./value.cjs";`,
	},
};

type WrapCase = { id: string; name: WrapperName; source: string };

/**
 * The exact product for one wrapper name. The subject records the declared binding's type
 * and value; a `$Bun_import_meta` subject also consumes `import.meta`, since that name is a
 * wrapper parameter only when the source holds `import.meta`.
 */
function wrapProduct(name: WrapperName): WrapCase[] {
	const cases: WrapCase[] = [];
	for (const form of DECLARATION_FORMS) {
		for (const esSyntax of [false, true]) {
			for (const initialized of [true, false]) {
				const id = `WRAP-INV/${name}/${form}/${esSyntax ? "es-syntax" : "no-es-syntax"}/${initialized ? "initializer" : "no-initializer"}`;
				const meta = name === "$Bun_import_meta" ? ", meta: import.meta" : "";
				const lines = [
					...(esSyntax ? ["export const ompEsSyntax = 1;"] : []),
					DECLARATIONS[form][initialized ? "initialized" : "bare"](name),
					`${SINK}.push({ cell: ${JSON.stringify(id)}, type: typeof ${name}, value: ${name}${meta} });`,
					"",
				];
				cases.push({ id, name, source: lines.join("\n") });
			}
		}
	}
	return cases;
}

/** `$Bun_import_meta` collision and capture, and its boundary when the source holds no `import.meta`. */
const WRAP_COLLISIONS: readonly WrapCase[] = [
	{
		id: "WRAP-INV/$Bun_import_meta/collision/var-capture",
		name: "$Bun_import_meta",
		source: "var $Bun_import_meta = 17;\nmodule.exports = import.meta;\n",
	},
	{
		id: "WRAP-INV/$Bun_import_meta/collision/lexical-let",
		name: "$Bun_import_meta",
		source: "let $Bun_import_meta;\nmodule.exports = import.meta;\n",
	},
	{
		id: "WRAP-INV/$Bun_import_meta/collision/without-import-meta",
		name: "$Bun_import_meta",
		source: "let $Bun_import_meta = 17;\nmodule.exports = { value: $Bun_import_meta };\n",
	},
	{
		id: "WRAP-INV/$Bun_import_meta/collision/main",
		name: "$Bun_import_meta",
		source: "var $Bun_import_meta = 17;\nmodule.exports = { main: import.meta.main, meta: import.meta };\n",
	},
];

/** One cell per wrapper name and one for the collisions; each case has a directory of its own. */
function wrapInputs(): CellInput[] {
	const groups: { id: string; cases: readonly WrapCase[] }[] = [
		...WRAPPER_NAMES.map(name => ({ id: `WRAP-INV/${name}`, cases: wrapProduct(name) })),
		{ id: "WRAP-INV/collisions", cases: WRAP_COLLISIONS },
	];
	return groups.map((group): CellInput => {
		const files: Record<string, string> = {
			"package.json": `${JSON.stringify({ name: "omp-wrap-inv", version: "1.0.0" })}\n`,
		};
		group.cases.forEach((item, index) => {
			files[`case-${index}/subject.cjs`] = item.source;
			files[`case-${index}/value.cjs`] = "module.exports = { ompValue: 17 };\n";
			files[`case-${index}/entry.ts`] = 'export const subject = require("./subject.cjs");\n';
		});
		return {
			id: group.id,
			files,
			cases: root => {
				const native: CaseSpec[] = [];
				const loader: CaseSpec[] = [];
				group.cases.forEach((item, index) => {
					const dir = path.join(root, `case-${index}`);
					const tokens = [item.name];
					native.push({
						id: item.id,
						tokens,
						steps: [],
						acquisitions: [{ label: "require", kind: "require", path: path.join(dir, "subject.cjs") }],
					});
					loader.push({
						id: item.id,
						tokens,
						steps: [],
						acquisitions: [
							{ label: "require", kind: "entry", path: path.join(dir, "entry.ts"), reach: "subject" },
						],
					});
				});
				return { native, loader };
			},
		};
	});
}

let wrapRunPromise: Promise<CellResult[]> | undefined;
/** The WRAP-INV children run once per process; the inventory and its comparator control read the same records. */
function wrapRun(): Promise<CellResult[]> {
	wrapRunPromise ??= (async () => runCells(await prepareCells("WRAP-INV", wrapInputs())))();
	return wrapRunPromise;
}

/** A copy of a real native record with one planted difference in one case, or null when the case is absent. */
function plantCase(record: JsonObject, id: string, plant: "outcome" | "sink"): JsonObject | null {
	const twin = structuredClone(record);
	const target = arrayOf(twin.cases).find(item => at(item, "id") === id);
	if (!isJsonObject(target)) return null;
	if (plant === "sink") {
		target.sink = [...arrayOf(target.sink), { planted: { type: "null" } }];
		return twin;
	}
	const acquisition = arrayOf(target.acquisitions)[0];
	if (!isJsonObject(acquisition)) return null;
	acquisition.outcome =
		at(acquisition, "outcome", "ok") === true
			? {
					ok: false,
					error: {
						syntax: true,
						thrownType: "object",
						name: "SyntaxError",
						constructorName: "SyntaxError",
						code: null,
						mentions: [],
						message: "planted",
					},
				}
			: { ok: true, value: { type: "undefined" } };
	return twin;
}

// === JSX-*, CHDIR, TS-ELIDE ===

/** Classic factories that a subject defines, so each selection yields a distinct, named result. */
const JSX_FACTORIES = [
	"Tsc",
	"Jsc",
	"Wrong",
	"Nested",
	"Base",
	"Middle",
	"Local",
	"Packaged",
	"First",
	"Second",
	"Bunfig",
	"User",
	"Cli",
	"Last",
	"Start",
	"Edited",
	"Moved",
	"Ext",
	"Val",
] as const;
const JSX_PRELUDE = [
	'const ompMake = name => (type, props, ...children) => ({ factory: name, type: typeof type === "string" ? type : String(type), props: props ?? null, children });',
	'const React = { createElement: ompMake("React.createElement"), Fragment: "React.Fragment" };',
	'const Dom = { h: ompMake("Dom.h"), F: "Dom.F" };',
	...JSX_FACTORIES.map(
		name =>
			`const ${name} = ompMake(${JSON.stringify(name)});\nconst ${name}Fragment = ${JSON.stringify(`${name}Fragment`)};`,
	),
].join("\n");
const JSX_VALUE = '<section id="42"><b>text</b></section>';
const JSX_FRAGMENT = "<><i /></>";
/** Words whose presence in a failure message is compared: the runtime packages and their entry files. */
const JSX_TOKENS = ["omp-jsx", "omp-absent", "react", "jsx-runtime", "jsx-dev-runtime"] as const;
const STANDARD_SUBJECTS = ["subject.jsx", "subject.tsx"] as const;
/** CommonJS bodies under every extension, and ES controls under the two JSX extensions. */
const EXT_SUBJECTS = [
	"subject.jsx",
	"subject.tsx",
	"subject.js",
	"subject.cjs",
	"subject.ts",
	"subject.cts",
	"es.jsx",
	"es.tsx",
] as const;

/** An automatic JSX runtime entry file that records which function and file built each element. */
function runtimeSource(label: string, functions: readonly string[]): string {
	return [
		"function ompRuntime(fn) {",
		`\treturn (type, props, key) => ({ runtime: ${JSON.stringify(label)}, fn, type: typeof type === "string" ? type : String(type), props: props ?? null, key: key === undefined ? null : key });`,
		"}",
		`module.exports = { Fragment: ${JSON.stringify(`${label}.Fragment`)}, ${functions.map(fn => `${fn}: ompRuntime(${JSON.stringify(fn)})`).join(", ")} };`,
		"",
	].join("\n");
}

function runtimePackage(name: string): Record<string, string> {
	return {
		[`node_modules/${name}/package.json`]: `${JSON.stringify({ name, version: "1.0.0" })}\n`,
		[`node_modules/${name}/jsx-runtime.js`]: runtimeSource(`${name}/jsx-runtime`, ["jsx", "jsxs"]),
		[`node_modules/${name}/jsx-dev-runtime.js`]: runtimeSource(`${name}/jsx-dev-runtime`, ["jsxDEV"]),
	};
}

const JSX_COMMON_FILES: Readonly<Record<string, string>> = {
	"package.json": `${JSON.stringify({ name: "omp-jsx-cell", version: "1.0.0" })}\n`,
	...runtimePackage("omp-jsx"),
};

function tsconfigText(
	compilerOptions: Readonly<Record<string, unknown>>,
	extra: Readonly<Record<string, unknown>> = {},
): string {
	return `${JSON.stringify({ ...extra, compilerOptions }, null, "\t")}\n`;
}

/** A classic JSX selection whose factory and fragment name the configuration that chose them. */
function classic(factory: string): Record<string, string> {
	return { jsx: "react", jsxFactory: factory, jsxFragmentFactory: `${factory}Fragment` };
}

function bunfigText(entries: Readonly<Record<string, string>>): string {
	return `${Object.entries(entries)
		.map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
		.join("\n")}\n`;
}

function classicBunfig(factory: string): string {
	return bunfigText({ jsx: "react", jsxFactory: factory, jsxFragment: `${factory}Fragment` });
}

const AUTOMATIC = { jsx: "react-jsx", jsxImportSource: "omp-jsx" } as const;
/** A cwd configuration that a correct selection must not take, and the nested one that it may. */
const NESTED_CONFIGS: Readonly<Record<string, string>> = {
	"tsconfig.json": tsconfigText(classic("Wrong")),
	"src/tsconfig.json": tsconfigText(classic("Nested")),
};

type JsxCellInput = {
	id: string;
	files?: Readonly<Record<string, string>>;
	/** Subject files, relative to the fixture root. */
	subjects?: readonly string[];
	/** Sources that replace the standard JSX subject of a file. */
	sources?: Readonly<Record<string, string>>;
	home?: Readonly<Record<string, string>>;
	cwd?: string;
	flags?: (root: string) => string[];
	steps?: (root: string) => Step[];
	/** Also reach each subject from an entry that requires it after the load. */
	lazy?: boolean;
	loaderRuns?: number;
	requiresCache?: boolean;
};

/**
 * Each subject sits beside an eager entry (`subject`) and, when lazy, a lazy entry (`lazy`).
 * A standard subject is a CommonJS JSX body, or an ES one for a file named `es.*`.
 */
function jsxCell(row: string, input: JsxCellInput): CellInput {
	const subjects = input.subjects ?? STANDARD_SUBJECTS;
	const files: Record<string, string> = { ...JSX_COMMON_FILES, ...input.files };
	const entries = (subject: string, reach: "eager" | "lazy"): string =>
		path.join(path.dirname(subject), `entry-${reach}.${path.basename(subject)}.ts`);
	for (const subject of subjects) {
		const specifier = JSON.stringify(`./${path.basename(subject)}`);
		const standard = path.basename(subject).startsWith("es.")
			? `${JSX_PRELUDE}\nexport const value = ${JSX_VALUE};\nexport const fragment = ${JSX_FRAGMENT};\n`
			: `${JSX_PRELUDE}\nmodule.exports = { value: ${JSX_VALUE}, fragment: ${JSX_FRAGMENT} };\n`;
		files[subject] = input.sources?.[subject] ?? standard;
		files[entries(subject, "eager")] = `export const subject = require(${specifier});\n`;
		if (input.lazy) files[entries(subject, "lazy")] = `export const lazy = () => require(${specifier});\n`;
	}
	const id = `${row}/${input.id}`;
	return {
		id,
		files,
		home: input.home,
		cwd: input.cwd,
		flags: input.flags,
		loaderRuns: input.loaderRuns,
		requiresCache: input.requiresCache,
		cases: root => {
			const acquisitions = subjects.flatMap((subject): Acquisition[] => {
				const eager: Acquisition = {
					label: `${subject} eager`,
					kind: "entry",
					path: path.join(root, entries(subject, "eager")),
					reach: "subject",
				};
				if (!input.lazy) return [eager];
				return [
					eager,
					{
						label: `${subject} lazy`,
						kind: "entry",
						path: path.join(root, entries(subject, "lazy")),
						reach: "lazy",
					},
				];
			});
			const spec: CaseSpec = { id, tokens: [...JSX_TOKENS], steps: input.steps?.(root) ?? [], acquisitions };
			return { native: [spec], loader: [spec] };
		},
	};
}

const JSX_SEL: readonly JsxCellInput[] = [
	{ id: "tsconfig", files: { "tsconfig.json": tsconfigText(classic("Tsc")) } },
	{ id: "jsconfig", files: { "jsconfig.json": tsconfigText(classic("Jsc")) } },
	{
		id: "tsconfig-and-jsconfig",
		files: { "tsconfig.json": tsconfigText(classic("Tsc")), "jsconfig.json": tsconfigText(classic("Jsc")) },
	},
	{ id: "nested-config", files: NESTED_CONFIGS, subjects: ["src/subject.jsx", "src/subject.tsx"] },
	{
		id: "config-above-cwd",
		cwd: "app",
		files: { "tsconfig.json": tsconfigText(classic("Wrong")) },
		subjects: ["app/subject.jsx", "app/subject.tsx"],
	},
	{
		id: "override-space",
		files: NESTED_CONFIGS,
		flags: root => ["--tsconfig-override", path.join(root, "src", "tsconfig.json")],
	},
	{
		id: "override-equals",
		files: NESTED_CONFIGS,
		flags: root => [`--tsconfig-override=${path.join(root, "src", "tsconfig.json")}`],
	},
	{ id: "override-directory", files: NESTED_CONFIGS, flags: root => ["--tsconfig-override", path.join(root, "src")] },
	{ id: "override-relative", files: NESTED_CONFIGS, flags: () => ["--tsconfig-override", "src/tsconfig.json"] },
	{
		id: "override-missing",
		files: NESTED_CONFIGS,
		flags: root => ["--tsconfig-override", path.join(root, "absent.json")],
	},
	{
		id: "override-last-wins",
		files: NESTED_CONFIGS,
		flags: root => [
			"--tsconfig-override",
			path.join(root, "tsconfig.json"),
			"--tsconfig-override",
			path.join(root, "src", "tsconfig.json"),
		],
	},
	{
		id: "extends",
		files: {
			"tsconfig.json": tsconfigText({ jsxFragmentFactory: "LocalFragment" }, { extends: "./configs/base.json" }),
			"configs/base.json": tsconfigText(classic("Base")),
		},
	},
	{
		id: "extends-chain",
		files: {
			"tsconfig.json": tsconfigText({}, { extends: "./configs/middle.json" }),
			"configs/middle.json": tsconfigText({ jsxFactory: "Middle" }, { extends: "./base.json" }),
			"configs/base.json": tsconfigText(classic("Base")),
		},
	},
	{ id: "extends-missing", files: { "tsconfig.json": tsconfigText(classic("Local"), { extends: "./absent.json" }) } },
	{
		id: "extends-package",
		files: {
			"tsconfig.json": tsconfigText({}, { extends: "omp-tsconfig/base.json" }),
			"node_modules/omp-tsconfig/package.json": `${JSON.stringify({ name: "omp-tsconfig", version: "1.0.0" })}\n`,
			"node_modules/omp-tsconfig/base.json": tsconfigText(classic("Packaged")),
		},
	},
	{
		id: "extends-malformed-base",
		files: {
			"tsconfig.json": tsconfigText(classic("Local"), { extends: "./configs/base.json" }),
			"configs/base.json": "{\n",
		},
	},
	{ id: "malformed", files: { "tsconfig.json": "{\n" } },
	{
		id: "jsonc",
		files: {
			"tsconfig.json": [
				"{",
				"\t// startup configuration",
				'\t"compilerOptions": {',
				'\t\t"jsx": "react", /* classic */',
				'\t\t"jsxFactory": "Tsc",',
				'\t\t"jsxFragmentFactory": "TscFragment",',
				"\t},",
				"}",
				"",
			].join("\n"),
		},
	},
];

const JSX_EXT: readonly JsxCellInput[] = [
	{ id: "classic", files: { "tsconfig.json": tsconfigText(classic("Ext")) }, subjects: EXT_SUBJECTS },
	{ id: "automatic", files: { "tsconfig.json": tsconfigText(AUTOMATIC) }, subjects: EXT_SUBJECTS },
];

const JSX_VAL: readonly JsxCellInput[] = [
	{ id: "unknown-mode", files: { "tsconfig.json": tsconfigText({ ...classic("Val"), jsx: "bogus" }) } },
	{ id: "preserve", files: { "tsconfig.json": tsconfigText({ ...classic("Val"), jsx: "preserve" }) } },
	{ id: "classic-name", files: { "tsconfig.json": tsconfigText({ ...classic("Val"), jsx: "classic" }) } },
	{ id: "automatic-name", files: { "tsconfig.json": tsconfigText({ ...AUTOMATIC, jsx: "automatic" }) } },
	{ id: "react-jsxdev", files: { "tsconfig.json": tsconfigText({ ...AUTOMATIC, jsx: "react-jsxdev" }) } },
	{
		id: "invalid-factory",
		files: {
			"tsconfig.json": tsconfigText({ jsx: "react", jsxFactory: "not valid", jsxFragmentFactory: "Val Fragment" }),
		},
	},
	{
		id: "dotted-factory",
		files: { "tsconfig.json": tsconfigText({ jsx: "react", jsxFactory: "Dom.h", jsxFragmentFactory: "Dom.F" }) },
	},
	{ id: "non-string-factory", files: { "tsconfig.json": tsconfigText({ jsx: "react", jsxFactory: 42 }) } },
];

const JSX_DUPKEY: readonly JsxCellInput[] = [
	{
		id: "factory",
		files: {
			"tsconfig.json":
				'{"compilerOptions":{"jsx":"react","jsxFactory":"First","jsxFragmentFactory":"FirstFragment","jsxFactory":"Second","jsxFragmentFactory":"SecondFragment"}}\n',
		},
	},
	{
		id: "compiler-options",
		files: {
			"tsconfig.json":
				'{"compilerOptions":{"jsx":"react","jsxFactory":"First","jsxFragmentFactory":"FirstFragment"},"compilerOptions":{"jsx":"react","jsxFactory":"Second","jsxFragmentFactory":"SecondFragment"}}\n',
		},
	},
	{
		id: "jsx-mode",
		files: {
			"tsconfig.json":
				'{"compilerOptions":{"jsx":"react","jsx":"react-jsx","jsxImportSource":"omp-jsx","jsxFactory":"First","jsxFragmentFactory":"FirstFragment"}}\n',
		},
	},
	{
		id: "extends",
		files: {
			"tsconfig.json": '{"extends":"./configs/first.json","extends":"./configs/second.json"}\n',
			"configs/first.json": tsconfigText(classic("First")),
			"configs/second.json": tsconfigText(classic("Second")),
		},
	},
];

const JSX_BUNFIG: readonly JsxCellInput[] = [
	{ id: "cwd", files: { "bunfig.toml": classicBunfig("Bunfig") } },
	{
		id: "over-tsconfig",
		files: { "bunfig.toml": classicBunfig("Bunfig"), "tsconfig.json": tsconfigText(classic("Tsc")) },
	},
	{
		id: "automatic",
		files: {
			"bunfig.toml": bunfigText({ jsx: "react-jsx", jsxImportSource: "omp-jsx" }),
			"tsconfig.json": tsconfigText(classic("Tsc")),
		},
	},
	{ id: "jsxdev", files: { "bunfig.toml": bunfigText({ jsx: "react-jsxDEV", jsxImportSource: "omp-jsx" }) } },
	{
		id: "config-space",
		files: { "bunfig.toml": classicBunfig("Wrong"), "configs/bunfig.toml": classicBunfig("Bunfig") },
		// Bun 1.4.5 refuses `-c <path>` as two words: it reads the path as the script ("Cannot run <path>").
		flags: root => ["--config", path.join(root, "configs", "bunfig.toml")],
	},
	{
		id: "config-equals",
		files: { "bunfig.toml": classicBunfig("Wrong"), "configs/bunfig.toml": classicBunfig("Bunfig") },
		flags: root => [`--config=${path.join(root, "configs", "bunfig.toml")}`],
	},
	{
		id: "config-short-equals",
		files: { "bunfig.toml": classicBunfig("Wrong"), "configs/bunfig.toml": classicBunfig("Bunfig") },
		flags: root => [`-c=${path.join(root, "configs", "bunfig.toml")}`],
	},
	{ id: "user", home: { ".bunfig.toml": classicBunfig("User") } },
	{
		id: "user-and-cwd",
		home: { ".bunfig.toml": classicBunfig("User") },
		files: { "bunfig.toml": classicBunfig("Bunfig") },
	},
];

const JSX_CLI: readonly JsxCellInput[] = [
	{
		id: "factory-space",
		flags: () => ["--jsx-runtime", "classic", "--jsx-factory", "Cli", "--jsx-fragment", "CliFragment"],
	},
	{ id: "factory-equals", flags: () => ["--jsx-runtime=classic", "--jsx-factory=Cli", "--jsx-fragment=CliFragment"] },
	{ id: "factory-without-runtime", flags: () => ["--jsx-factory", "Cli", "--jsx-fragment", "CliFragment"] },
	{
		id: "over-bunfig-and-tsconfig",
		files: { "bunfig.toml": classicBunfig("Bunfig"), "tsconfig.json": tsconfigText(classic("Tsc")) },
		flags: () => ["--jsx-factory", "Cli", "--jsx-fragment", "CliFragment"],
	},
	{ id: "import-source", flags: () => ["--jsx-runtime", "automatic", "--jsx-import-source", "omp-jsx"] },
	{
		id: "last-wins",
		flags: () => [
			"--jsx-runtime",
			"classic",
			"--jsx-factory",
			"First",
			"--jsx-factory",
			"Last",
			"--jsx-fragment",
			"LastFragment",
		],
	},
	{
		id: "with-tsconfig-override",
		files: NESTED_CONFIGS,
		flags: root => ["--tsconfig-override", path.join(root, "src", "tsconfig.json"), "--jsx-factory", "Cli"],
	},
	{ id: "missing-runtime", flags: () => ["--jsx-runtime", "automatic", "--jsx-import-source", "omp-absent"] },
];

const JSX_EAGER: readonly JsxCellInput[] = [
	{
		id: "tsconfig-edit",
		files: { "tsconfig.json": tsconfigText(classic("Start")) },
		steps: root => [
			{ kind: "write", path: path.join(root, "tsconfig.json"), content: tsconfigText(classic("Edited")) },
		],
	},
	{
		id: "bunfig-edit",
		files: { "bunfig.toml": classicBunfig("Start") },
		steps: root => [{ kind: "write", path: path.join(root, "bunfig.toml"), content: classicBunfig("Edited") }],
	},
	{
		id: "created-tsconfig",
		steps: root => [
			{ kind: "write", path: path.join(root, "tsconfig.json"), content: tsconfigText(classic("Edited")) },
		],
	},
	{
		id: "override-target-edit",
		files: { "configs/tsconfig.json": tsconfigText(classic("Start")) },
		flags: root => ["--tsconfig-override", path.join(root, "configs", "tsconfig.json")],
		steps: root => [
			{ kind: "write", path: path.join(root, "configs", "tsconfig.json"), content: tsconfigText(classic("Edited")) },
		],
	},
];

const CHDIR: readonly JsxCellInput[] = [
	{
		id: "cwd-config",
		files: {
			"tsconfig.json": tsconfigText(classic("Start")),
			"other/tsconfig.json": tsconfigText(classic("Moved")),
			"other/bunfig.toml": classicBunfig("Moved"),
		},
		steps: root => [{ kind: "chdir", path: path.join(root, "other") }],
	},
	{
		id: "relative-override",
		files: {
			"configs/tsconfig.json": tsconfigText(classic("Start")),
			"other/configs/tsconfig.json": tsconfigText(classic("Moved")),
		},
		flags: () => ["--tsconfig-override", "configs/tsconfig.json"],
		steps: root => [{ kind: "chdir", path: path.join(root, "other") }],
	},
	{
		id: "relative-config",
		files: {
			"configs/bunfig.toml": classicBunfig("Start"),
			"other/configs/bunfig.toml": classicBunfig("Moved"),
		},
		// Bun 1.4.5 refuses `-c <path>` as two words: it reads the path as the script ("Cannot run <path>").
		flags: () => ["--config=configs/bunfig.toml"],
		steps: root => [{ kind: "chdir", path: path.join(root, "other") }],
	},
];

/** Type-only use of an import whose target records its own evaluation; one target per subject. */
function elisionCell(id: string, files: Readonly<Record<string, string>>): JsxCellInput {
	const subjects = ["elide.ts", "elide.cts", "elide.tsx"];
	const sources: Record<string, string> = {};
	const support: Record<string, string> = { ...files };
	for (const subject of subjects) {
		const extension = path.extname(subject).slice(1);
		sources[subject] = [
			`import { OmpType } from "./types-${extension}.ts";`,
			"const typed: OmpType = 42;",
			"module.exports = { value: typed };",
			"",
		].join("\n");
		support[`types-${extension}.ts`] = [
			`${SINK}.push({ cell: ${JSON.stringify(`TS-ELIDE/${id}`)}, event: "types evaluated", from: ${JSON.stringify(subject)} });`,
			"export type OmpType = number;",
			"export const ompRuntime = 1;",
			"",
		].join("\n");
	}
	return { id, subjects, sources, files: support };
}

const TS_ELIDE: readonly JsxCellInput[] = [
	elisionCell("default", {}),
	elisionCell("verbatim-false", { "tsconfig.json": tsconfigText({ verbatimModuleSyntax: false }) }),
	elisionCell("verbatim-true", { "tsconfig.json": tsconfigText({ verbatimModuleSyntax: true }) }),
];

const STRICT_SOURCE = [
	'"use strict";',
	`module.exports = { value: ${JSX_VALUE}, strict: (function () {\n\treturn this === undefined;\n})() };`,
	"",
].join("\n");

const JSX_AUTO: readonly JsxCellInput[] = [
	{ id: "react-jsx", files: { "tsconfig.json": tsconfigText(AUTOMATIC) } },
	{ id: "react-jsxdev", files: { "tsconfig.json": tsconfigText({ ...AUTOMATIC, jsx: "react-jsxdev" }) } },
	{ id: "missing-runtime", files: { "tsconfig.json": tsconfigText({ ...AUTOMATIC, jsxImportSource: "omp-absent" }) } },
	{ id: "default-without-react" },
	{ id: "default-with-react", files: runtimePackage("react") },
	{
		id: "strict-directive",
		files: { "tsconfig.json": tsconfigText(AUTOMATIC) },
		subjects: ["strict.jsx", "strict.tsx"],
		sources: { "strict.jsx": STRICT_SOURCE, "strict.tsx": STRICT_SOURCE },
	},
];

/**
 * Original source that binds and uses the generated temporary names, spells them with
 * escapes, and reads one as a free name in a nested scope while another nested scope binds
 * it. A generated temporary that takes one of these names duplicates a declaration or
 * captures the user's reference.
 */
const TEMPORARY_SOURCES: Readonly<Record<string, string>> = {
	bound: [
		'const __ompJsxRuntime0 = "user zero";',
		'let __ompJsxRuntime1 = "user one";',
		'__ompJsxRuntime1 += " used";',
		`module.exports = { value: ${JSX_VALUE}, zero: __ompJsxRuntime0, one: __ompJsxRuntime1 };`,
		"",
	].join("\n"),
	escaped: [
		'const \\u005f_ompJsxRuntime0 = "escaped zero";',
		'const __ompJsxRuntime\\u0031 = "escaped one";',
		`module.exports = { value: ${JSX_VALUE}, zero: __ompJsxRuntime0, one: __ompJsxRuntime1 };`,
		"",
	].join("\n"),
	nested: [
		"module.exports = {",
		`\tvalue: ${JSX_VALUE},`,
		"\tfree: (() => typeof __ompJsxRuntime0)(),",
		'\tinner: (function () {\n\t\tconst __ompJsxRuntime1 = "inner one";\n\t\treturn __ompJsxRuntime1;\n\t})(),',
		"};",
		"",
	].join("\n"),
};

function temporaryCell(): JsxCellInput {
	const sources: Record<string, string> = {};
	for (const [name, source] of Object.entries(TEMPORARY_SOURCES)) {
		for (const extension of ["jsx", "tsx"]) sources[`temporary-${name}.${extension}`] = source;
	}
	return {
		id: "user-temporaries",
		files: { "tsconfig.json": tsconfigText(AUTOMATIC) },
		subjects: Object.keys(sources),
		sources,
		lazy: true,
		loaderRuns: 2,
		requiresCache: true,
	};
}

afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

describe("H2 wrapper names and startup JSX configuration", () => {
	it(
		"WRAP-INV inventories each fixed wrapper name, declaration form, ES syntax and initializer, and the $Bun_import_meta collisions, against native require",
		async () => {
			const results = await wrapRun();
			logRow("WRAP-INV", results);
			const failures = rowFailures(results);
			await recordFailures("WRAP-INV", failures);
			expect(failures.slice(0, 200), `${failures.length} differences from the native twins`).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"WRAP-INV fails the comparator on a planted difference in each real native record",
		async () => {
			const escaped: string[] = [];
			const unplanted: string[] = [];
			let planted = 0;
			for (const { cell, native } of await wrapRun()) {
				if (!native.record || native.setup.length > 0) {
					unplanted.push(`${cell.id}: no real native record (${native.setup.join("; ")})`);
					continue;
				}
				for (const spec of cell.native) {
					for (const plant of ["outcome", "sink"] as const) {
						const twin = plantCase(native.record, spec.id, plant);
						if (!twin) {
							unplanted.push(`${spec.id}/${plant}`);
							continue;
						}
						planted++;
						const failures = compareChildren(cell, native, { side: "loader", run: 1, record: twin, setup: [] });
						if (!failures.some(line => line.includes(spec.id))) escaped.push(`${spec.id}/${plant}`);
					}
				}
			}
			await recordFailures("WRAP-INV comparator check", [
				...unplanted.map(line => `unplanted: ${line}`),
				...escaped.map(line => `escaped of ${planted} planted: ${line}`),
			]);
			expect(unplanted, "every native case has a record to plant in").toEqual([]);
			expect(escaped.slice(0, 100), `${escaped.length} of ${planted} planted differences passed`).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);

	const rows: readonly [string, string, readonly JsxCellInput[]][] = [
		["JSX-SEL", "selects the startup tsconfig.json or jsconfig.json, its override and its extends chain", JSX_SEL],
		["JSX-EXT", "transforms each subject extension and kind", JSX_EXT],
		["JSX-VAL", "validates jsx modes and factory names", JSX_VAL],
		["JSX-DUPKEY", "keeps the precedence of duplicate configuration keys", JSX_DUPKEY],
		["JSX-BUNFIG", "applies cwd, explicit and user bunfig.toml JSX keys with their precedence", JSX_BUNFIG],
		["JSX-CLI", "applies --jsx-* flags with their precedence and keeps them in process.execArgv", JSX_CLI],
		["JSX-EAGER", "keeps the startup selection after a configuration edit", JSX_EAGER],
		["CHDIR", "keeps the startup selection after process.chdir", CHDIR],
		["TS-ELIDE", "elides an import used only as a type", TS_ELIDE],
		["JSX-AUTO", "lowers automatic-runtime imports, keeps a strict directive and fails a missing runtime", JSX_AUTO],
		[
			"JSX-AUTO-TEMP",
			"keeps user __ompJsxRuntime bindings, escapes and free names in cold, warm-cache, eager and lazy paths",
			[temporaryCell()],
		],
	];
	for (const [row, title, inputs] of rows) {
		it(
			`${row} ${title} as native does`,
			async () => {
				await expectNativeParity(
					row,
					inputs.map(input => jsxCell(row, input)),
				);
			},
			ROW_TIMEOUT_MS,
		);
	}
});
