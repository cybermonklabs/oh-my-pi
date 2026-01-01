/**
 * Rule tests for the repository's oxlint plugin `omp` (scripts/oxlint): real oxlint, the repository's own
 * (node_modules/oxlint, run by this test's runtime), over a fixture tree, with a config that enables only the
 * rules under test and names the tree's root in `settings.omp.root`, so a rule that keys on a file's repository
 * path (scripts/oxlint/repo-path.mjs) reads the tree's mirror of it.
 */
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { asTsPrivate } from "./ts-private";

export const REPOSITORY = path.resolve(import.meta.dir, "../../../..");
export const OMP_PLUGIN = path.join(REPOSITORY, "scripts/oxlint/omp-plugin.mjs");
export const FIXTURES = path.join(REPOSITORY, "scripts/oxlint/fixtures");
const OXLINT = path.join(REPOSITORY, "node_modules/oxlint/bin/oxlint");

export interface OxlintFinding {
	/** `<plugin>/<rule>`, e.g. `omp/model-route-census`. */
	rule: string;
	/** The file's path from the tree's root, `/`-separated. */
	file: string;
	line: number;
	message: string;
}

interface OxlintJson {
	diagnostics: Array<{
		code?: string;
		message: string;
		filename: string;
		labels?: Array<{ span: { line: number } }>;
	}>;
	number_of_files?: number;
}

/**
 * oxlint over every `.ts`/`.tsx` file under `root`, with only `rules` enabled and `plugin` (the repository's
 * `omp` plugin unless given) loaded. Findings come sorted by file and line. Throws, with oxlint's output, when
 * the tree holds no file, when oxlint exits other than 0 or 1 or prints no JSON report, or when its report
 * counts other than every file given: so an empty result always means each file was linted and nothing reported.
 */
export async function runOxlint(options: {
	root: string;
	rules: Record<string, unknown>;
	plugin?: string;
}): Promise<OxlintFinding[]> {
	const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: options.root })].sort();
	if (files.length === 0) throw new Error(`no .ts/.tsx file under ${options.root}: nothing to lint`);
	using dir = TempDir.createSync("@omp-oxlint-");
	const config = dir.join(".oxlintrc.json");
	await Bun.write(
		config,
		JSON.stringify({
			categories: { correctness: "off" },
			jsPlugins: [options.plugin ?? OMP_PLUGIN],
			settings: { omp: { root: options.root } },
			rules: options.rules,
		}),
	);
	const absolute = files.map(file => path.join(options.root, file));
	const result = await $`${process.execPath} ${OXLINT} -c ${config} --format json ${absolute}`
		.cwd(dir.path())
		.nothrow()
		.quiet();
	const output = `${result.stdout.toString()}${result.stderr.toString()}`;
	let report: OxlintJson | undefined;
	try {
		report = JSON.parse(result.stdout.toString()) as OxlintJson;
	} catch {
		report = undefined;
	}
	if ((result.exitCode !== 0 && result.exitCode !== 1) || report?.number_of_files !== files.length) {
		throw new Error(`oxlint exited ${result.exitCode} over ${files.length} file(s) of ${options.root}:\n${output}`);
	}
	return report.diagnostics
		.map(diagnostic => ({
			rule: (diagnostic.code ?? "").replace(/^(.+)\((.+)\)$/, "$1/$2"),
			file: path.relative(options.root, path.resolve(dir.path(), diagnostic.filename)).split(path.sep).join("/"),
			line: diagnostic.labels?.[0]?.span.line ?? 0,
			message: diagnostic.message,
		}))
		.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/**
 * The findings of `omp/<rule>` alone over `scripts/oxlint/fixtures/<rule>/<tree>`, the rule run with `options`.
 */
export function lintFixture(rule: string, tree: string, options: unknown[] = []): Promise<OxlintFinding[]> {
	return runOxlint({
		root: path.join(FIXTURES, rule, tree),
		rules: { [`omp/${rule}`]: ["error", ...options] },
	});
}

/**
 * The findings of `omp/<rule>` alone over a copy of `scripts/oxlint/fixtures/<rule>/<tree>` whose classes write their
 * `#name` members as TypeScript's `private name` ({@link asTsPrivate}), line for line, and how many members the copy
 * rewrote: so a test compares these findings with the tree's own, as both spellings name the same members.
 */
export async function lintFixtureAsTsPrivate(
	rule: string,
	tree: string,
	options: unknown[] = [],
): Promise<{ findings: OxlintFinding[]; rewritten: number }> {
	const source = path.join(FIXTURES, rule, tree);
	using dir = TempDir.createSync("@omp-oxlint-private-");
	let rewritten = 0;
	for (const file of new Bun.Glob("**/*").scanSync({ cwd: source })) {
		const text = await Bun.file(path.join(source, file)).text();
		const copy = /\.tsx?$/.test(file) ? asTsPrivate(text) : { text, names: [] };
		rewritten += copy.names.length;
		await Bun.write(dir.join(file), copy.text);
	}
	const findings = await runOxlint({ root: dir.path(), rules: { [`omp/${rule}`]: ["error", ...options] } });
	return { findings, rewritten };
}
