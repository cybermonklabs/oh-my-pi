/** Biome's JSON report of a `format` check that processed one file whose content needs no change. */
export const UNCHANGED_REPORT = '{"summary":{"changed":0,"unchanged":1,"matches":0,"errors":0},"diagnostics":[]}\n';

/** Biome's JSON report of a `format` check that processed no file: its configuration or selection left it out. */
export const UNPROCESSED_REPORT = '{"summary":{"changed":0,"unchanged":0,"matches":0,"errors":0},"diagnostics":[]}\n';

/** What the stand-ins' `format --write` ({@link answersFormatWrite}) adds to the file it formats. */
export const WRITE_MARK = "// format --write\n";

/**
 * Stand-in source for an expression: Biome 2.5.15's JSON report, with its line end, of a `format` check that processed
 * the file `fileExpression` names and whose format would change it: one `format` error naming the file.
 */
export const formatErrorReport = (fileExpression: string): string => `JSON.stringify({
	summary: { changed: 0, unchanged: 1, matches: 0, errors: 1 },
	diagnostics: [{
		category: "format",
		severity: "error",
		message: "Formatter would have printed the following content:",
		location: { path: ${fileExpression} },
	}],
}) + "\\n"`;

/**
 * Stand-in source that answers the base's format, `format --write` of a file, and exits before the rest of the
 * stand-in runs: it adds {@link WRITE_MARK} to the file it was given last and exits 0, so a test tells the base's format
 * from a format of standard input.
 */
export const answersFormatWrite = (): string => `if (
	process.argv[2] === "format" &&
	process.argv.includes("--write") &&
	!process.argv.some(arg => arg.startsWith("--stdin-file-path="))
) {
	require("node:fs").appendFileSync(process.argv.at(-1), ${JSON.stringify(WRITE_MARK)});
	process.exit(0);
}
`;

/**
 * Stand-in source that answers the check of which files Biome formats (a `format` with `--reporter=json` of a file,
 * without `--write`, not of standard input) and exits, before the rest of the stand-in runs: as Biome 2.5.15 reports a
 * file whose content its format would change, with a `format` error that names the file it was given last
 * ({@link formatErrorReport}), and exit 1. A Biome format asks it after the version, and formats through standard input
 * only a file the check names so. With `write`, it answers the base's `format --write` too ({@link answersFormatWrite});
 * otherwise that run goes on to the rest of the stand-in.
 */
export const answersBiomeCheck = ({
	write = false,
}: { write?: boolean } = {}): string => `${write ? answersFormatWrite() : ""}if (
	process.argv[2] === "format" &&
	process.argv.includes("--reporter=json") &&
	!process.argv.includes("--write") &&
	!process.argv.some(arg => arg.startsWith("--stdin-file-path="))
) {
	process.stdout.write(${formatErrorReport("process.argv.at(-1)")});
	process.exit(1);
}
`;

/**
 * Stand-in source that answers, as Biome does, and exits before the rest of the stand-in runs: `--version` with
 * `Version: <version>`, and the check of which files Biome formats with a report that the format would change the file
 * ({@link answersBiomeCheck}, with `write` as there). A Biome format asks both first, and formats through standard
 * input only with Biome 2.1.2 or later.
 */
export const answersBiomeProbes = (version = "2.5.15", { write = false }: { write?: boolean } = {}): string =>
	`if (process.argv[2] === "--version") {
	process.stdout.write("Version: ${version}\\n");
	process.exit(0);
}
${answersBiomeCheck({ write })}`;
