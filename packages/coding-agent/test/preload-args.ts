/**
 * How `test/preload.ts` reads the command line of a run. A run it starts again drops `--cwd` and `--env-file`: Bun has
 * already changed to the `--cwd` directory, which the new run keeps, and has already loaded the env files into
 * `process.env`, which the new run gets without the cleared names, so the new run loads no `.env` file either. Only
 * those options are dropped: an argument that is the value of another option stays, however it looks, and so does
 * every argument after `--`. The same reading tells a `--parallel` worker by its `--test-worker` option.
 *
 * The option tables are those of `bun test` in Bun 1.4 and 1.5 (TEST_ONLY_PARAMS, RUNTIME_PARAMS_, TRANSPILER_PARAMS_
 * and BASE_PARAMS_ in src/runtime/cli/Arguments.rs; the first declaration of a name wins, so `-u` is
 * `--update-snapshots`). `test/preload-args.test.ts` checks them against the running Bun.
 */

/** Options that take the next argument as their value when no `=` gives it. */
export const VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--aot-checked",
	"--aot-decode-crash-report",
	"--aot-graph-fd",
	"--conditions",
	"--console-depth",
	"--coverage-dir",
	"--coverage-reporter",
	"--cpu-prof-dir",
	"--cpu-prof-interval",
	"--cpu-prof-name",
	"--cron-period",
	"--cron-title",
	"--cwd",
	"--define",
	"--disable-warning",
	"--dns-result-order",
	"--drop",
	"--env-file",
	"--environment",
	"--eval",
	"--extension-order",
	"--feature",
	"--fetch-preconnect",
	"--files-from",
	"--grep",
	"--heap-prof-dir",
	"--heap-prof-interval",
	"--heap-prof-name",
	"--import",
	"--install",
	"--jsx-factory",
	"--jsx-fragment",
	"--jsx-import-source",
	"--jsx-runtime",
	"--loader",
	"--main-fields",
	"--max-concurrency",
	"--max-http-header-size",
	"--network-family-autoselection-attempt-timeout",
	"--origin",
	"--parallel-delay",
	"--path-ignore-patterns",
	"--port",
	"--preload",
	"--print",
	"--redirect-warnings",
	"--reporter",
	"--reporter-junit-suites",
	"--reporter-outfile",
	"--require",
	"--rerun-each",
	"--retry",
	"--seed",
	"--shard",
	"--stack-trace-limit",
	"--test-name-pattern",
	"--timeout",
	"--timings",
	"--title",
	"--tls-keylog",
	"--trace-event-categories",
	"--trace-event-file-pattern",
	"--tsconfig-override",
	"--unhandled-rejections",
	"--user-agent",
	"--watch-kill-signal",
]);

/** Short options that take the rest of their argument, or else the next argument, as their value. */
export const VALUE_SHORT_OPTIONS: ReadonlySet<string> = new Set(["d", "e", "l", "p", "r", "t"]);

/** Options whose value is optional: it is given only after `=`, so the next argument is never theirs. */
export const OPTIONAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--bail",
	"--changed",
	"--config",
	"--disallow-code-generation-from-strings",
	"--globals",
	"--inspect",
	"--inspect-brk",
	"--inspect-wait",
	"--isolate",
	"--parallel",
]);

/** Short options whose value is optional: it is the rest of their argument, if any. */
export const OPTIONAL_VALUE_SHORT_OPTIONS: ReadonlySet<string> = new Set(["c"]);

const DROPPED = new Set(["--cwd", "--env-file"]);

/** Whether a short-option argument such as `-t` or `-ut` takes the next argument as the value of its last option. */
function shortTakesNext(arg: string): boolean {
	for (let i = 1; i < arg.length; i++) {
		if (VALUE_SHORT_OPTIONS.has(arg[i])) return i === arg.length - 1;
		if (OPTIONAL_VALUE_SHORT_OPTIONS.has(arg[i])) return false;
	}
	return false;
}

/** `args` as Bun reads them, an entry at a time: an option (`name`) with the argument that is its value, or an operand. */
function* readArgs(args: readonly string[]): Generator<{ name?: string; tokens: string[] }> {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			yield { tokens: args.slice(i) };
			return;
		}
		let name: string | undefined;
		let takesNext = false;
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			name = equals === -1 ? arg : arg.slice(0, equals);
			takesNext = equals === -1 && VALUE_OPTIONS.has(name);
		} else if (arg.startsWith("-") && arg.length > 1) {
			name = arg;
			takesNext = shortTakesNext(arg);
		}
		yield { name, tokens: takesNext && i + 1 < args.length ? [arg, args[++i]] : [arg] };
	}
}

/** `args` (the command line after the executable) as the run started again gets them. */
export function restartArgs(args: readonly string[]): string[] {
	const kept = ["--no-env-file"];
	for (const { name, tokens } of readArgs(args)) {
		if (name === undefined || !DROPPED.has(name)) kept.push(...tokens);
	}
	return kept;
}

/** Whether `args` start a `--parallel` worker, which a coordinator starts with `--test-worker`. */
export function isTestWorker(args: readonly string[]): boolean {
	for (const { name } of readArgs(args)) {
		if (name === "--test-worker") return true;
	}
	return false;
}
