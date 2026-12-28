/**
 * Stand-in source that answers `--version` as Biome does (`Version: <version>`) and exits, before the rest of the
 * stand-in runs. A Biome format asks it first, and formats through standard input only with Biome 2.1.2 or later.
 */
export const answersBiomeVersion = (version = "2.5.15"): string =>
	`if (process.argv[2] === "--version") {\n\tprocess.stdout.write("Version: ${version}\\n");\n\tprocess.exit(0);\n}\n`;
