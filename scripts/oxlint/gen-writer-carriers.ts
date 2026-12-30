#!/usr/bin/env bun
/**
 * Generates `scripts/oxlint/lib/writer-carriers.mjs`, the carrier table of `omp/writer-type-casts`, from the types of
 * packages/coding-agent/src, so the table cannot drift from the code it describes.
 *
 * A carrier is a type of src (an interface, a type alias or a class) whose own declaration names a full type
 * (`FULL_TYPES` of scripts/oxlint/lib/writer-views.mjs) or another carrier: a cast to it gives a writer. A
 * `Pick` or `Omit` of a full type names it only when it keeps one of its writers (`SessionJournalView`, an `Omit` of
 * every `SessionWrite`, is no carrier); of a carrier, only when it keeps a property that carrier declares with a full
 * type. `AgentSession` is left out, as the rule's header says, and with it a carrier only through `AgentSession`. The
 * full properties are the properties a type of src declares with a full type itself.
 *
 * The survey is oxlint with the plugin scripts/oxlint/survey/writer-carriers.mjs over every `.ts`/`.tsx` file of
 * src; the table is its fixpoint.
 *
 * Usage:
 *   bun scripts/oxlint/gen-writer-carriers.ts          # rewrite scripts/oxlint/lib/writer-carriers.mjs
 *   bun scripts/oxlint/gen-writer-carriers.ts --check  # exit 1 when the file is stale
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FULL_TYPES, JOB_ENDINGS, SESSION_WRITES, WRITER_NAMES } from "./lib/writer-views.mjs";

const repoRoot = path.join(import.meta.dir, "../..");
const sourceRoot = path.join(repoRoot, "packages/coding-agent/src");
const outputPath = path.join(repoRoot, "scripts/oxlint/lib/writer-carriers.mjs");
const surveyPlugin = path.join(import.meta.dir, "survey/writer-carriers.mjs");
const oxlint = path.join(repoRoot, "node_modules/oxlint/bin/oxlint");

/** The types the table leaves out, with the carriers only they make (see the rule's header). */
const LEFT_OUT = new Set(["AgentSession"]);

/** Per full type, the writer members its view leaves out. */
const OWN_WRITERS: Record<string, ReadonlySet<string>> = {
	SessionManager: new Set(SESSION_WRITES),
	AsyncJobManagerApi: new Set(JOB_ENDINGS),
	AsyncJobManager: new Set(JOB_ENDINGS),
	IrcBusApi: new Set(["send"]),
	IrcBus: new Set(["send"]),
};

/** One finding of the survey: see the header of scripts/oxlint/survey/writer-carriers.mjs. */
interface Declaration {
	kind: "interface" | "alias" | "class" | "keys";
	name: string;
	refs: string[];
	props: Array<{ name: string; refs: string[] }>;
	keys?: string[] | null;
}

/** A `Pick<T, K>` or `Omit<T, K>` as the survey records it. */
interface PickRef {
	kind: "Pick" | "Omit";
	name: string;
	keys: string[];
}

interface OxlintReport {
	diagnostics: Array<{ message: string }>;
	number_of_files?: number;
}

/** The survey's declarations over every `.ts`/`.tsx` file of src (not `.d.ts`). */
async function survey(): Promise<Declaration[]> {
	const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: sourceRoot })]
		.filter(file => !file.endsWith(".d.ts"))
		.sort()
		.map(file => path.join(sourceRoot, file));
	if (files.length === 0) throw new Error(`no .ts/.tsx file under ${sourceRoot}: nothing to survey`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-writer-carriers-"));
	try {
		const config = path.join(dir, ".oxlintrc.json");
		await Bun.write(
			config,
			JSON.stringify({
				categories: { correctness: "off" },
				jsPlugins: [surveyPlugin],
				rules: { "survey/carriers": "error" },
			}),
		);
		// The report runs to megabytes: oxlint writes it to a file, since a launcher that exits while a pipe still holds
		// output cuts it at the pipe's size under bun.
		const reportPath = path.join(dir, "report.json");
		const child = Bun.spawn([process.execPath, oxlint, "-c", config, "--format", "json", ...files], {
			cwd: dir,
			stdout: Bun.file(reportPath),
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		const output = await Bun.file(reportPath)
			.text()
			.catch(() => "");
		let report: OxlintReport | undefined;
		try {
			report = JSON.parse(output) as OxlintReport;
		} catch {
			report = undefined;
		}
		// The survey reports every declaration, so a run that read the files exits 1; one that read fewer than all of
		// them, or none, made no table.
		if (exitCode !== 1 || report?.number_of_files !== files.length || report.diagnostics.length === 0) {
			const parsed = report
				? `its report counted ${report.number_of_files} file(s) and ${report.diagnostics.length} declaration(s)`
				: `it wrote no JSON report: ${output.slice(0, 2000)}`;
			throw new Error(
				`oxlint exited ${exitCode} over ${files.length} file(s) of ${sourceRoot}; ${parsed}\n${stderr}`,
			);
		}
		return report.diagnostics.map(diagnostic => JSON.parse(diagnostic.message) as Declaration);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** The carriers and the full properties of `declarations`. */
function carriersOf(declarations: Declaration[]): { carriers: string[]; properties: string[] } {
	/** Per type alias that is a union of keys alone, its keys; null for one declared otherwise. */
	const aliasKeys = new Map<string, Array<string[] | null>>();
	for (const declaration of declarations) {
		if (declaration.kind !== "keys") continue;
		const list = aliasKeys.get(declaration.name) ?? [];
		list.push(declaration.keys ?? null);
		aliasKeys.set(declaration.name, list);
	}
	/** `keys` with each `@Name` of a key alias declared once replaced by its keys. */
	const expand = (keys: string[], depth = 0): string[] =>
		keys.flatMap(key => {
			if (!key.startsWith("@") || depth >= 8) return [key];
			const defs = aliasKeys.get(key.slice(1)) ?? [];
			const only = defs.length === 1 ? defs[0] : null;
			return only ? expand(only, depth + 1) : [key];
		});
	const types = declarations.filter(declaration => declaration.kind !== "keys");
	const carriers = new Set<string>();
	/** Per carrier, the properties it declares with a full type or a carrier. */
	const carriedProperties = new Map<string, Set<string>>();

	/** Whether a reference names a full type or a carrier, a writer of it kept (see the header). */
	const holds = (ref: string): boolean => {
		if (!ref.startsWith("{")) return FULL_TYPES.has(ref) || carriers.has(ref);
		const pick = JSON.parse(ref) as PickRef;
		const keys = expand(pick.keys);
		const byName = keys.some(key => key.startsWith("@"));
		const literals = new Set(keys.filter(key => !key.startsWith("@")));
		if (FULL_TYPES.has(pick.name)) {
			if (pick.kind === "Pick") return byName || [...literals].some(key => WRITER_NAMES.has(key));
			return byName || [...OWN_WRITERS[pick.name]].some(key => !literals.has(key));
		}
		if (carriers.has(pick.name)) {
			const carried = carriedProperties.get(pick.name) ?? new Set<string>();
			if (pick.kind === "Pick") return byName || [...literals].some(key => carried.has(key));
			return [...carried].some(key => !literals.has(key));
		}
		return false;
	};

	for (let changed = true; changed;) {
		changed = false;
		for (const declaration of types) {
			if (FULL_TYPES.has(declaration.name) || LEFT_OUT.has(declaration.name)) continue;
			const carried = carriedProperties.get(declaration.name) ?? new Set<string>();
			for (const property of declaration.props) {
				if (carried.has(property.name) || !property.refs.some(holds)) continue;
				carried.add(property.name);
				changed = true;
			}
			carriedProperties.set(declaration.name, carried);
			if (!carriers.has(declaration.name) && declaration.refs.some(holds)) {
				carriers.add(declaration.name);
				changed = true;
			}
		}
	}

	/** Whether a reference names a full type itself, a writer of it kept. */
	const namesFull = (ref: string): boolean =>
		ref.startsWith("{") ? FULL_TYPES.has((JSON.parse(ref) as PickRef).name) && holds(ref) : FULL_TYPES.has(ref);
	const properties = new Set<string>();
	for (const declaration of types) {
		for (const property of declaration.props) if (property.refs.some(namesFull)) properties.add(property.name);
	}
	const sorted = (names: Iterable<string>) => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return { carriers: sorted(carriers), properties: sorted(properties) };
}

function render(table: { carriers: string[]; properties: string[] }): string {
	const list = (names: string[]) => names.map(name => `\t${JSON.stringify(name)},`).join("\n");
	return [
		"// Generated by scripts/oxlint/gen-writer-carriers.ts from the types of packages/coding-agent/src. Do not edit by",
		"// hand: run `bun run gen:writer-carriers` after changing a type that names a full type or a carrier, and commit",
		"// the result. `bun scripts/oxlint/gen-writer-carriers.ts --check` fails while this file is stale.",
		"",
		"/**",
		" * The types of packages/coding-agent/src (interfaces, type aliases and classes) whose own declaration names a full",
		" * type or another carrier: a cast to one gives a writer as well (omp/writer-type-casts). AgentSession is left out:",
		" * its `asyncJobManager` getter gives the job endings by design, so a cast to it gives no writer the type does not",
		" * already give, and a carrier only through AgentSession is left out with it.",
		" */",
		"export const FULL_CARRIERS = new Set([",
		list(table.carriers),
		"]);",
		"",
		"/** The properties a type of src declares with a full type: an indexed access by one reaches a writer. */",
		"export const FULL_PROPERTIES = new Set([",
		list(table.properties),
		"]);",
		"",
	].join("\n");
}

if (Object.keys(OWN_WRITERS).sort().join() !== [...FULL_TYPES].sort().join()) {
	throw new Error("OWN_WRITERS must name each of FULL_TYPES (scripts/oxlint/lib/writer-views.mjs)");
}
const expected = render(carriersOf(await survey()));
const current = await Bun.file(outputPath)
	.text()
	.catch(() => "");

if (process.argv.includes("--check")) {
	if (current !== expected) {
		console.error(
			"scripts/oxlint/lib/writer-carriers.mjs is stale relative to packages/coding-agent/src.\n" +
				"Run `bun run gen:writer-carriers` and commit the result.",
		);
		process.exit(1);
	}
	console.log("scripts/oxlint/lib/writer-carriers.mjs is in sync with packages/coding-agent/src.");
} else if (current === expected) {
	console.log("scripts/oxlint/lib/writer-carriers.mjs already up to date.");
} else {
	await Bun.write(outputPath, expected);
	console.log("Wrote scripts/oxlint/lib/writer-carriers.mjs.");
}
