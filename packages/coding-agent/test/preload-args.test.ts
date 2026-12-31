/**
 * How the test preload reads a run's command line: the arguments it starts a run again with (the run's own command line
 * without `--cwd` and `--env-file`, which Bun has already applied, and with `--no-env-file`), and whether the run is a
 * `--parallel` worker. Only real options count, never a value that looks like one, so the reader must know which
 * options take the next argument as their value.
 */
import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	isTestWorker,
	OPTIONAL_VALUE_OPTIONS,
	OPTIONAL_VALUE_SHORT_OPTIONS,
	restartArgs,
	VALUE_OPTIONS,
	VALUE_SHORT_OPTIONS,
} from "./preload-args";

describe("restartArgs", () => {
	it.each([
		[
			["test", "./p.ts"],
			["test", "./p.ts"],
		],
		[
			["test", "--cwd", "d", "./p.ts"],
			["test", "./p.ts"],
		],
		[
			["--cwd=d", "test", "./p.ts"],
			["test", "./p.ts"],
		],
		[
			["test", "--env-file", "a.env", "--env-file=b.env", "./p.ts"],
			["test", "./p.ts"],
		],
		[
			["test", "--timeout", "100", "--cwd=d"],
			["test", "--timeout", "100"],
		],
		// Option values that look like the dropped options.
		[
			["test", "-t", "--cwd=x"],
			["test", "-t", "--cwd=x"],
		],
		[
			["test", "-t", "--env-file", "./p.ts"],
			["test", "-t", "--env-file", "./p.ts"],
		],
		[
			["test", "--test-name-pattern", "--cwd", "d"],
			["test", "--test-name-pattern", "--cwd", "d"],
		],
		[
			["test", "--grep", "--env-file=x"],
			["test", "--grep", "--env-file=x"],
		],
		[
			["test", "--test-name-pattern=--cwd=x"],
			["test", "--test-name-pattern=--cwd=x"],
		],
		[
			["test", "--preload", "--env-file=x.ts"],
			["test", "--preload", "--env-file=x.ts"],
		],
		[
			["test", "-r", "--cwd"],
			["test", "-r", "--cwd"],
		],
		[
			["test", "-ut", "--cwd=x"],
			["test", "-ut", "--cwd=x"],
		],
		// A value given in the same argument leaves the next one an option.
		[
			["test", "-tfoo", "--cwd", "d"],
			["test", "-tfoo"],
		],
		[
			["test", "-t=foo", "--cwd", "d"],
			["test", "-t=foo"],
		],
		// An optional value is given only after `=`.
		[
			["test", "--bail", "--cwd", "d"],
			["test", "--bail"],
		],
		[
			["test", "--inspect", "--env-file=x"],
			["test", "--inspect"],
		],
		[
			["test", "-c", "--cwd", "d"],
			["test", "-c"],
		],
		// Everything after `--` is a test file filter.
		[
			["test", "--", "--cwd", "d"],
			["test", "--", "--cwd", "d"],
		],
	])("%p starts again as %p", (args, expected) => {
		expect(restartArgs(args)).toEqual(["--no-env-file", ...expected]);
	});

	// Options a `bun --help` lists that `bun test` does not take.
	const NOT_TEST_OPTIONS = new Set(["--aot-program-file", "--elide-lines", "--filter", "--shell"]);

	/** Whether this Bun's `bun test` takes the argument after `option` as its value: if not, a `--help` there prints help. */
	async function takesNextArgument(option: string, cwd: string): Promise<boolean> {
		const child = Bun.spawn([process.execPath, "test", option, "--help"], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const [stdout] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		await child.exited;
		return !stdout.startsWith("Usage: bun test");
	}

	it("takes the value of every option this Bun lists as this Bun does", async () => {
		const help = await Promise.all(
			[["--help"], ["test", "--help"]].map(args =>
				new Response(Bun.spawn([process.execPath, ...args]).stdout).text(),
			),
		);
		const listed = [...help.join("\n").matchAll(/^\s+(?:-([A-Za-z]),\s+)?(--[A-Za-z0-9][A-Za-z0-9-]*)=<[^>]+>/gm)];
		expect(listed.length).toBeGreaterThan(40);
		const options = [
			...new Set(
				listed.flatMap(([, short, long]) => {
					if (NOT_TEST_OPTIONS.has(long)) return [];
					return short ? [long, `-${short}`] : [long];
				}),
			),
		];
		// In a directory with no test, so an option that takes `--help` as its value runs nothing.
		using dir = TempDir.createSync("omp-preload-args-");
		const bun: Record<string, { required: boolean; optional: boolean }> = {};
		for (let i = 0; i < options.length; i += 4) {
			const batch = options.slice(i, i + 4);
			const answers = await Promise.all(batch.map(option => takesNextArgument(option, dir.path())));
			batch.forEach((option, j) => {
				bun[option] = { required: answers[j], optional: !answers[j] };
			});
		}
		const tables = Object.fromEntries(
			options.map(option => {
				const [required, optional] = option.startsWith("--")
					? [VALUE_OPTIONS.has(option), OPTIONAL_VALUE_OPTIONS.has(option)]
					: [VALUE_SHORT_OPTIONS.has(option.slice(1)), OPTIONAL_VALUE_SHORT_OPTIONS.has(option.slice(1))];
				return [option, { required, optional }];
			}),
		);
		expect(tables).toEqual(bun);
		expect([...VALUE_OPTIONS].filter(option => OPTIONAL_VALUE_OPTIONS.has(option))).toEqual([]);
		expect([...VALUE_SHORT_OPTIONS].filter(option => OPTIONAL_VALUE_SHORT_OPTIONS.has(option))).toEqual([]);
	}, 60_000);
});

describe("isTestWorker", () => {
	it.each([
		[["test", "--test-worker", "--isolate", "--timeout=5000"], true],
		[["--no-env-file", "test", "--test-worker"], true],
		[["test", "./p.ts"], false],
		[["test", "-t", "--test-worker"], false],
		[["test", "--preload", "--test-worker"], false],
		[["test", "--", "--test-worker"], false],
	])("%p is a worker: %p", (args, expected) => {
		expect(isTestWorker(args)).toBe(expected);
	});
});
