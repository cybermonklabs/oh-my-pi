import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	combineDiagnosticsOutputs,
	combineProjectDescriptions,
	detectProjectTypes,
	interpretEmptyDiagnosticsResult,
	runWorkspaceDiagnostics,
	type WorkspaceCheckLimits,
} from "../src/lsp/workspace-diagnostics";
import { ToolAbortError } from "../src/tools/tool-errors";
import { CTRL_C_DURING_SHUTDOWN } from "./helpers/exit-paths";
import { writeFakeExecutable } from "./helpers/fake-executable";
import { MARK_ENV, markedPids, markRuns, type RunMarks, survivorsAfter } from "./helpers/run-marks";

const command = ["tsc", "--noEmit"];

type BunSpawnOptions = Bun.SpawnOptions.SpawnOptions<
	Bun.SpawnOptions.Writable,
	Bun.SpawnOptions.Readable,
	Bun.SpawnOptions.Readable
>;

test.each([
	[17, null, "the checker exited with code 17 without reporting anything, so the workspace was not verified"],
	[137, "SIGKILL", "the checker was killed by SIGKILL without reporting anything, so the workspace was not verified"],
	[0, null, "No issues found"],
] as const)("interprets a silent checker exiting %d with signal %s", (code, signal, message) => {
	const expected = code === 0 ? message : `Failed to run tsc --noEmit: ${message}`;
	expect(interpretEmptyDiagnosticsResult(code, signal, command)).toBe(expected);
});

test.each([
	[
		"polyglot root (#8385)",
		["Cargo.toml", "tsconfig.json", "go.mod", "pyproject.toml"],
		["rust", "typescript", "go", "python"],
	],
	["single toolchain", ["tsconfig.json"], ["typescript"]],
	["overlapping Go markers", ["go.work", "go.mod"], ["go"]],
	["overlapping Python markers", ["pyproject.toml", "pyrightconfig.json"], ["python"]],
	["no markers", [], ["unknown"]],
] as const)("detects toolchains in %s", async (_name, markers, types) => {
	await using root = await TempDir.create("omp-workspace-diagnostics-");
	for (const marker of markers) await Bun.write(root.join(marker), "");
	const detected = await detectProjectTypes(root.path());
	expect(detected.map(entry => entry.type)).toEqual([...types]);
	for (const entry of detected) {
		if (entry.type === "unknown") expect(entry.command).toBeUndefined();
		else if (entry.type === "typescript") continue;
		else if (entry.type === "go" && markers[0] === "go.work")
			expect(entry.description).toBe("Go workspace (go build)");
		else expect(entry.command?.length ?? 0).toBeGreaterThan(0);
	}
});

async function writeExecutable(file: string, output: string): Promise<void> {
	await Bun.write(file, `#!/bin/sh\necho "${output}"\nexit 2\n`);
	await fs.chmod(file, 0o755);
}

// #23729: `npx tsc` without a local `typescript` downloads the registry package `tsc`.
test.skipIf(process.platform === "win32").each([
	["project-local tsc wins over PATH", { local: true, global: true }, "local tsc ran"],
	["tsc on PATH without a local install", { local: false, global: true }, "global tsc ran"],
	["no tsc anywhere", { local: false, global: false }, "TypeScript check skipped"],
] as const)("runs the TypeScript checker for %s", async (_name, setup, expected) => {
	await using root = await TempDir.create("omp-workspace-diagnostics-tsc-");
	await Bun.write(root.join("tsconfig.json"), "{}");
	await Bun.write(root.join("package.json"), "{}");
	const binDir = root.join("bin");
	await fs.mkdir(binDir);
	// A package runner on PATH must never be used as the checker.
	await writeExecutable(path.join(binDir, "npx"), "npx ran");
	if (setup.local) await writeExecutable(root.join("node_modules/.bin/tsc"), "local tsc ran");
	if (setup.global) await writeExecutable(path.join(binDir, "tsc"), "global tsc ran");

	const originalPath = process.env.PATH;
	process.env.PATH = binDir;
	try {
		const { output } = await runWorkspaceDiagnostics(root.path());
		expect(output).toContain(expected);
		expect(output).not.toContain("npx ran");
	} finally {
		process.env.PATH = originalPath;
	}
});

test("attributes diagnostics to each checker when the root is polyglot", () => {
	const rust = { type: "rust", description: "Rust (cargo check)", output: "No issues found" } as const;
	const ts = {
		type: "typescript",
		description: "TypeScript (tsc --noEmit)",
		output: "src/a.ts(1,1): error TS2304",
	} as const;
	expect(combineProjectDescriptions([rust, ts])).toBe("Rust (cargo check) + TypeScript (tsc --noEmit)");
	expect(combineDiagnosticsOutputs([rust])).toBe("No issues found");
	expect(combineDiagnosticsOutputs([rust, ts])).toBe(
		"=== Rust (cargo check) ===\nNo issues found\n\n=== TypeScript (tsc --noEmit) ===\nsrc/a.ts(1,1): error TS2304",
	);
});

// Each check here runs with a budget of 600 s unless the test is about the time limit, so only the mechanism under
// test can end it inside the test's window. These tests read liveness from `/proc` (`helpers/run-marks.ts`), so they
// run on Linux; the macOS sequence is the group mode that `packages/utils/test/bounded-run.test.ts` runs on Linux.
describe.skipIf(process.platform !== "linux")("workspace checks through the bounded runner", () => {
	const LONG_BUDGET_MS = 600_000;
	const MiB = 1024 * 1024;
	const DIAGNOSTIC = "src/a.ts(1,1): error TS2304: Cannot find name 'x'.";
	let marked: RunMarks;
	let root: TempDir;

	beforeEach(async () => {
		marked = markRuns();
		root = await TempDir.create("omp-workspace-diagnostics-bounded-");
		await Bun.write(root.join("tsconfig.json"), "{}");
		await Bun.write(root.join("package.json"), "{}");
		await fs.mkdir(root.join("node_modules/.bin"), { recursive: true });
	});
	afterEach(async () => {
		marked.release();
		await root.remove();
	});

	/** Make the workspace's `tsc` the shell script `body`. */
	async function shellTsc(body: string): Promise<void> {
		const tsc = root.join("node_modules/.bin/tsc");
		await Bun.write(tsc, `#!/bin/sh\n${body}\n`);
		await fs.chmod(tsc, 0o755);
	}

	/** Make the workspace's `tsc` a Bun script with `source`. */
	function bunTsc(source: string): void {
		writeFakeExecutable(root.join("node_modules/.bin"), "tsc", source);
	}

	type Outcome =
		| { status: "fulfilled"; output: string }
		| { status: "rejected"; reason: unknown }
		| { status: "pending" };

	// The checkers are real processes on the OS clock, so fake timers cannot drive them: each wait polls for its
	// condition and only bounds how long it waits.
	/** How a check stands `ms` after this call: settled, or still pending. */
	function settleWithin(check: Promise<{ output: string }>, ms: number): Promise<Outcome> {
		return Promise.race([
			check.then(
				({ output }): Outcome => ({ status: "fulfilled", output }),
				(reason): Outcome => ({ status: "rejected", reason }),
			),
			Bun.sleep(ms).then((): Outcome => ({ status: "pending" })),
		]);
	}

	async function waitForFile(file: string, ms = 15_000): Promise<void> {
		const deadline = Date.now() + ms;
		while (!fsSync.existsSync(file)) {
			if (Date.now() >= deadline) throw new Error(`${file} did not appear within ${ms} ms`);
			await Bun.sleep(5);
		}
	}

	const check = (signal?: AbortSignal, budgetMs?: number, limits?: WorkspaceCheckLimits) =>
		runWorkspaceDiagnostics(root.path(), signal, budgetMs, limits);

	/** The report of a `tsc` run (the workspace's own, by its resolved path) that failed with `detail`. */
	const failedWith = (detail: string) => `Failed to run ${root.join("node_modules/.bin/tsc")} --noEmit: ${detail}`;

	// C1. Planted fault: `runChecker` does not pass the memory cap.
	test("the memory cap ends a checker tree that outgrows it, and the check reports it was not verified", async () => {
		bunTsc(`const held = [];
const grow = setInterval(() => {
	if (held.length >= 64) return clearInterval(grow);
	held.push(Buffer.alloc(8 * 1024 * 1024, 1));
}, 20);
setInterval(() => {}, 60_000);
`);
		const outcome = await settleWithin(check(undefined, LONG_BUDGET_MS, { maxRssBytes: 128 * MiB }), 15_000);

		expect(outcome).toEqual({
			status: "fulfilled",
			output: failedWith(
				"the checker reached its memory cap (128 MiB) and was stopped, so the workspace was not verified",
			),
		});
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C2. Planted fault: no time limit passed to the runner.
	test("the time limit ends a checker whose caller never cancels", async () => {
		await shellTsc("trap '' TERM\nexec sleep 600");
		const outcome = await settleWithin(check(undefined, undefined, { timeoutMs: 1_000 }), 5_000);

		expect(outcome).toEqual({
			status: "fulfilled",
			output: failedWith(
				"the checker reached its time limit (1 s) and was stopped, so the workspace was not verified",
			),
		});
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C3 (round-9 finding 4). Planted fault: the completion stop removed.
	test("a checker that exits leaving a worker in its group and one in a session of its own reports, and leaves nothing", async () => {
		const exited = root.join("exited");
		await shellTsc(`(trap '' TERM; exec sleep 600) >/dev/null 2>&1 &
setsid sh -c 'trap "" TERM; exec sleep 600' >/dev/null 2>&1 &
echo "${DIAGNOSTIC}"
: > '${exited}'
exit 2`);
		const checking = check(undefined, LONG_BUDGET_MS);
		await waitForFile(exited);
		const outcome = await settleWithin(checking, 5_000);

		expect(outcome).toEqual({ status: "fulfilled", output: DIAGNOSTIC });
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C4. Planted fault: the cap check removed from the runner's output collector.
	test("the output cap ends a checker that writes more than it and shows the first 50 lines", async () => {
		bunTsc(`const line = i => "src/a.ts(" + i + ",1): error TS2304: Cannot find name 'x'.\\n";
let i = 0;
const write = () => {
	while (i < 2_000_000) {
		if (!process.stdout.write(line(++i))) return process.stdout.once("drain", write);
	}
};
write();
setInterval(() => {}, 60_000);
`);
		const outcome = await settleWithin(check(undefined, LONG_BUDGET_MS, { maxOutputBytes: MiB }), 5_000);

		expect(outcome.status).toBe("fulfilled");
		const lines = outcome.status === "fulfilled" ? outcome.output.split("\n") : [];
		expect(lines.length).toBe(51);
		expect(lines[0]).toBe("src/a.ts(1,1): error TS2304: Cannot find name 'x'.");
		expect(lines[49]).toBe("src/a.ts(50,1): error TS2304: Cannot find name 'x'.");
		expect(lines[50]).toBe(
			"[checker output passed 1 MiB; the checker was stopped, so the workspace was only partly checked]",
		);
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C5. Planted fault: the polite SIGTERM goes to the checker's pid only, so the worker gets none. (A second group
	// SIGTERM at the hard stop finds the group empty here; A2 in the runner's own tests catches that fault.)
	test("a cancel sends a worker one SIGTERM, lets its cleanup finish, and rejects once all are gone", async () => {
		const log = root.join("worker.log");
		const ready = root.join("ready");
		const worker = root.join("worker.js");
		await Bun.write(
			worker,
			`const fs = require("node:fs");
let terms = 0;
process.on("SIGTERM", () => {
	fs.appendFileSync(${JSON.stringify(log)}, "term\\n");
	if (++terms > 1) process.exit(70);
	setTimeout(() => {
		fs.appendFileSync(${JSON.stringify(log)}, "finished\\n");
		process.exit(0);
	}, 400);
});
fs.writeFileSync(${JSON.stringify(ready)}, "");
setInterval(() => {}, 60_000);
`,
		);
		await shellTsc(`'${process.execPath}' '${worker}' &\nwait`);
		const controller = new AbortController();
		const checking = check(controller.signal, LONG_BUDGET_MS);
		await waitForFile(ready);
		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(checking, 3_000);

		expect(outcome).toMatchObject({ status: "rejected", reason: expect.any(ToolAbortError) });
		expect(await Bun.file(log).text()).toBe("term\nfinished\n");
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C6. Planted fault: the supervisor reports 128 + the signal's number as an exit code.
	test.each([
		["kills itself with SIGKILL", "kill -9 $$", "the checker was killed by SIGKILL without reporting anything"],
		["exits with code 143", "exit 143", "the checker exited with code 143 without reporting anything"],
	] as const)(
		"reports a checker that %s and reported nothing by its exact exit status",
		async (_name, body, message) => {
			await shellTsc(body);
			const outcome = await settleWithin(check(undefined, LONG_BUDGET_MS), 5_000);

			expect(outcome).toEqual({
				status: "fulfilled",
				output: failedWith(`${message}, so the workspace was not verified`),
			});
		},
		30_000,
	);

	// C8. The spy swaps the script of the run's supervisor (the spawn whose environment carries the run's spec) for one
	// that writes 5 MiB to stdout, past the 4 MiB cap, and exits 70, as a supervisor whose own script failed does; the
	// checker never starts. Planted fault: the output stop read before the supervisor, so the check reads as partly done.
	test("a checker whose supervisor fails reports that the workspace was not verified, also past the output cap", async () => {
		await shellTsc("exit 0");
		const realSpawn = Bun.spawn;
		const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: BunSpawnOptions) => {
			if (options?.env?.OMP_BOUNDED_RUN_SPEC === undefined) return realSpawn(cmd, options);
			const script = cmd.indexOf("-e") + 1;
			const failing = "process.stdout.write(Buffer.alloc(5 * 1024 * 1024, 97), () => process.exit(70));";
			return realSpawn(
				cmd.map((arg, index) => (index === script ? failing : arg)),
				options,
			);
		}) as typeof Bun.spawn);
		try {
			const outcome = await settleWithin(check(undefined, LONG_BUDGET_MS), 5_000);

			expect(outcome).toEqual({
				status: "fulfilled",
				output: failedWith(
					"the checker was not seen to finish (the supervisor's script failed), so the workspace was not verified",
				),
			});
		} finally {
			spawn.mockRestore();
		}
	}, 30_000);

	// C14. The supervisor's environment carries each of the checker's variables as `OMP_BOUNDED_RUN_ENV_<n>=NAME=value`,
	// so a variable whose `NAME=value` is 131,060 bytes fits the checker's own exec (Linux takes at most 131,071 bytes
	// and a NUL per string) but not the supervisor's.
	// Planted fault: a supervisor that cannot start surfaces as a thrown error, reported as a bare "Failed to run".
	test("a checker whose supervisor cannot start reports that the workspace was not verified", async () => {
		await shellTsc("exit 0");
		Bun.env.OMP_WORKSPACE_TEST_HUGE = "x".repeat(131_060 - "OMP_WORKSPACE_TEST_HUGE".length - 1);
		try {
			// Control: the checker alone starts with this environment.
			expect(await Bun.spawn([root.join("node_modules/.bin/tsc")], { env: Bun.env }).exited).toBe(0);
			const outcome = await settleWithin(check(undefined, LONG_BUDGET_MS), 5_000);
			const output = outcome.status === "fulfilled" ? outcome.output : outcome.status;

			expect(output).toStartWith(failedWith("the checker was not seen to finish (the supervisor could not start: "));
			expect(output).toMatch(/(E2BIG|argument list too long).*\), so the workspace was not verified$/i);
		} finally {
			delete Bun.env.OMP_WORKSPACE_TEST_HUGE;
		}
	}, 30_000);

	// C7. Planted fault: the supervisor ignores the host's death. Nothing else can end the check within 3 s: its budget
	// is 600 s and the checker never exits.
	test.each([
		["process.exit", "process.exit(0);", 0],
		["a Ctrl-C during shutdown", CTRL_C_DURING_SHUTDOWN, 130],
	] as const)(
		"%s of the process that runs the check ends the checker and its worker",
		async (_name, exit, code) => {
			const ready = root.join("ready");
			await shellTsc(`trap '' TERM
(trap '' TERM; exec sleep 600) &
: > '${ready}'
exec sleep 600`);
			const host = root.join("host.ts");
			await Bun.write(
				host,
				`import * as fs from "node:fs";
import { runWorkspaceDiagnostics } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/workspace-diagnostics"))};
const [cwd, ready] = process.argv.slice(2);
void runWorkspaceDiagnostics(cwd, undefined, ${LONG_BUDGET_MS}).catch(() => {});
while (!fs.existsSync(ready)) await Bun.sleep(5);
${exit}
`,
			);
			const run = Bun.spawn([process.execPath, host, root.path(), ready], {
				env: { ...Bun.env, [MARK_ENV]: marked.mark },
				stdout: "ignore",
				stderr: "pipe",
			});
			const stderr = new Response(run.stderr).text();
			const exited = await Promise.race([run.exited, Bun.sleep(30_000).then(() => "pending" as const)]);
			if (exited === "pending") run.kill("SIGKILL");

			expect(run.exitCode, await stderr).toBe(code);
			expect(await survivorsAfter(marked.mark, 3_000)).toEqual([]);
		},
		60_000,
	);
});

// The workspace's `go` is a stand-in first on PATH, which each test writes.
describe.skipIf(process.platform !== "linux")("Go workspace discovery", () => {
	let marked: RunMarks;
	let root: TempDir;
	let savedPath: string | undefined;

	beforeEach(async () => {
		marked = markRuns();
		root = await TempDir.create("omp-workspace-diagnostics-go-");
		await Bun.write(root.join("go.work"), "go 1.22\n");
		await fs.mkdir(root.join("bin"));
		savedPath = Bun.env.PATH;
		Bun.env.PATH = `${root.join("bin")}${path.delimiter}${savedPath ?? ""}`;
	});
	afterEach(async () => {
		Bun.env.PATH = savedPath;
		marked.release();
		await root.remove();
	});

	/** Make the workspace's `go` the shell script `body`. */
	async function standInGo(body: string): Promise<void> {
		const go = root.join("bin/go");
		await Bun.write(go, `#!/bin/sh\n${body}\n`);
		await fs.chmod(go, 0o755);
	}

	// The stand-ins are real processes on the OS clock, so fake timers cannot drive them: each window bounds a real
	// wait.
	/** The check's output, or "pending" if it has not settled `ms` after this call. */
	function outputWithin(budgetMs: number, ms: number): Promise<string> {
		return Promise.race([
			runWorkspaceDiagnostics(root.path(), undefined, budgetMs).then(({ output }) => output),
			Bun.sleep(ms).then(() => "pending"),
		]);
	}

	// C9. `go work edit -json` never exits, so its time limit stops it, and the check reports that.
	// Planted fault: the discovery run gets no budget (the 300 s default), so the check waits on it.
	test("the module listing runs under the check's budget", async () => {
		await standInGo(`if [ "$1" = work ]; then exec sleep 600; fi\necho "go $*"\nexit 1`);

		expect(await outputWithin(600, 5_000)).toMatch(
			/^Failed to run go work edit -json: the checker reached its time limit \(0\.\d+ s\) and was stopped, so the workspace was not verified$/,
		);
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C11. The spy swaps the script of the listing's supervisor (the spawn whose spec carries `go work`) for one that
	// exits 70 at once, as a supervisor whose own script failed does. The listing would name a module, and go build
	// would report nothing.
	// Planted fault: a listing whose outcome is unknown falls back to go build ./..., which reports no issues.
	test("a module listing whose supervisor fails makes the check unverified", async () => {
		await standInGo(`if [ "$1" = work ]; then printf '{"Use":[{"DiskPath":"./module"}]}'; fi`);
		const realSpawn = Bun.spawn;
		const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: BunSpawnOptions) => {
			if (options?.env?.OMP_BOUNDED_RUN_ARG_1 !== "work") return realSpawn(cmd, options);
			const script = cmd.indexOf("-e") + 1;
			return realSpawn(
				cmd.map((arg, index) => (index === script ? "process.exit(70)" : arg)),
				options,
			);
		}) as typeof Bun.spawn);
		try {
			expect(await outputWithin(600_000, 5_000)).toBe(
				"Failed to run go work edit -json: the checker was not seen to finish (the supervisor's script failed), so the workspace was not verified",
			);
		} finally {
			spawn.mockRestore();
		}
	}, 30_000);

	// C13. Planted fault: a listing stopped at its output cap, or killed by a signal, falls back to go build ./....
	test.each([
		[
			"passes its output cap",
			`if [ "$1" = work ]; then head -c 1048576 /dev/zero; exit 0; fi`,
			"the checker passed its output cap (0.5 MiB) and was stopped",
		],
		["is killed by a signal", `if [ "$1" = work ]; then kill -9 $$; fi`, "the checker was killed by SIGKILL"],
	] as const)(
		"a module listing that %s makes the check unverified",
		async (_name, body, detail) => {
			await standInGo(body);
			const output = await Promise.race([
				runWorkspaceDiagnostics(root.path(), undefined, 600_000, { maxOutputBytes: 512 * 1024 }).then(
					r => r.output,
				),
				Bun.sleep(5_000).then(() => "pending"),
			]);

			expect(output).toBe(`Failed to run go work edit -json: ${detail}, so the workspace was not verified`);
			expect(markedPids(marked.mark)).toEqual([]);
		},
		30_000,
	);

	// C12. cargo and tsc stand-ins take 0.6 s each and fill both checker slots, so go build waits for one of them, and
	// then never exits.
	// Planted fault: the time left is read once before the first checkers start, so go build gets about 1.5 s.
	test("a checker queued behind others gets only what is left of the deadline", async () => {
		await Bun.write(root.join("Cargo.toml"), "");
		await Bun.write(root.join("tsconfig.json"), "{}");
		for (const name of ["cargo", "tsc"]) {
			await Bun.write(root.join(`bin/${name}`), "#!/bin/sh\nsleep 0.6\n");
			await fs.chmod(root.join(`bin/${name}`), 0o755);
		}
		await standInGo(`if [ "$1" = work ]; then exit 1; fi\nexec sleep 600`);

		const output = await outputWithin(1_500, 8_000);
		expect(output).toMatch(
			/^=== Rust \(cargo check\) ===\nNo issues found\n\n=== TypeScript \(tsc --noEmit\) ===\nNo issues found\n\n=== Go workspace \(go build\) ===\nFailed to run go build \.\/\.\.\.: the checker reached its time limit \(0(\.\d+)? s\) (and was stopped|before it started), so the workspace was not verified$/,
		);
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C10. `go work edit -json` takes 1 s of a 1.5 s budget and fails, and `go build ./...` never exits.
	// Planted fault: the build gets the whole budget again, so its time limit is 1.5 s.
	test("go build gets only what the module listing left of the budget", async () => {
		await standInGo(`if [ "$1" = work ]; then sleep 1; exit 1; fi\nexec sleep 600`);

		expect(await outputWithin(1_500, 8_000)).toMatch(
			/^Failed to run go build \.\/\.\.\.: the checker reached its time limit \(0(\.\d+)? s\) (and was stopped|before it started), so the workspace was not verified$/,
		);
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// C15, C17, C18. The listing exits 0 with output that no go.work file gives; go build would report nothing, or
	// check only the modules the listing names right.
	// Planted faults: unusable output read as a workspace with no modules (C15), a module entry without a string
	// DiskPath skipped (C17), or one with an empty DiskPath skipped (C18), so go build ./... runs and reports no
	// issues.
	test.each([
		["is not JSON", `{"Use":[BROKEN`],
		["is JSON of no go.work file", `["./module"]`],
		["names a module with no string DiskPath", `{"Use":[{"DiskPath":"."},{"DiskPath":123}]}`],
		["names a module with an empty DiskPath", `{"Use":[{"DiskPath":"."},{"DiskPath":""}]}`],
	])(
		"a module listing whose output %s makes the check unverified",
		async (_name, listing) => {
			await standInGo(`if [ "$1" = work ]; then printf '%s' '${listing}'; exit 0; fi`);

			expect(await outputWithin(600_000, 5_000)).toBe(
				"Failed to run go work edit -json: the checker's output is not the JSON of a go.work file, so the workspace was not verified",
			);
		},
		30_000,
	);

	// Control of the fallback: a listing that names no module builds every package below the root, also one without
	// `Use`, which Go omits for a workspace with no `use` directive.
	test.each([
		["has no Use field", `{"Go":"1.25.0"}`],
		["lists no module", `{"Go":"1.25.0","Use":[]}`],
	])(
		"a module listing that %s falls back to go build ./...",
		async (_name, listing) => {
			await standInGo(`if [ "$1" = work ]; then printf '%s' '${listing}'; exit 0; fi\necho "go $*"\nexit 1`);

			expect(await outputWithin(600_000, 5_000)).toBe("go build ./...");
		},
		30_000,
	);

	// C19, C20, C21. go build gets each use directory resolved against the directory of the go.work file that
	// `go env GOWORK` names, here one in another directory (as GOWORK can select), as an absolute pattern: a directory
	// named one space, one with a backslash and one with a drive letter, as `go work use` lists them on Linux. The
	// stand-in prints each argument in brackets.
	// Planted faults: the directory trimmed, which leaves nothing, so go build checks the root module only (C19); the
	// directories passed as relative patterns (C20); the directories resolved against the check's directory (C21).
	test("a module listing builds each directory it names, resolved against the selected go.work file", async () => {
		const work = root.join("work");
		const listing =
			'{"Use":[{"DiskPath":"."},{"DiskPath":" "},{"DiskPath":"./archive\\\\module"},{"DiskPath":"C:/checkout"}]}';
		await standInGo(`case "$1" in
work) printf '%s' '${listing}'; exit 0 ;;
env) printf '%s\\n' '${work}/go.work'; exit 0 ;;
esac
printf '[%s]' "$@"
exit 1`);

		expect(await outputWithin(600_000, 5_000)).toBe(
			`[build][${work}/...][${work}/ /...][${work}/archive\\module/...][${work}/C:/checkout/...]`,
		);
	}, 30_000);

	// C23. The listing names a module, and `go env GOWORK` does not say where its go.work file is.
	// Planted fault: an unusable answer read as the check's own directory, so go build runs.
	test.each([
		["prints no absolute path", "printf 'off\\n'; exit 0", "the checker's output is not the path of a go.work file"],
		["exits non-zero", "exit 1", "the checker exited with code 1"],
	])(
		"a go env GOWORK run that %s makes the check unverified",
		async (_name, answer, detail) => {
			await standInGo(`case "$1" in
work) printf '%s' '{"Use":[{"DiskPath":"./module"}]}'; exit 0 ;;
env) ${answer} ;;
esac
echo "go $*"
exit 1`);

			expect(await outputWithin(600_000, 5_000)).toBe(
				`Failed to run go env GOWORK: ${detail}, so the workspace was not verified`,
			);
		},
		30_000,
	);

	// C24. `go env GOWORK` never exits, so its time limit stops it, and the check reports that.
	// Planted fault: the run gets no budget (the 300 s default), so the check waits on it.
	test("the go env GOWORK run runs under the check's budget", async () => {
		await standInGo(`case "$1" in
work) printf '%s' '{"Use":[{"DiskPath":"./module"}]}'; exit 0 ;;
env) exec sleep 600 ;;
esac
echo "go $*"
exit 1`);

		expect(await outputWithin(600, 5_000)).toMatch(
			/^Failed to run go env GOWORK: the checker reached its time limit \(0(\.\d+)? s\) (and was stopped|before it started), so the workspace was not verified$/,
		);
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);
});

// C19, C20 with Go itself: `go work use` writes the module's directory into go.work, and go build must reach the
// module to report the syntax error in it. On Linux, Go keeps a backslash as part of a name and reads `C:/checkout`
// as a relative directory; a relative pattern names another directory (go build turns the backslash into a slash)
// or none (it reads `C:/checkout/...` as an import path).
// Planted faults: the directory trimmed (C19) or the directories passed as relative patterns (C20), so go build
// reports no module there, and the check reports nothing of the module's error.
const goOnPath = Bun.which("go") !== null;
describe.skipIf(process.platform !== "linux" || !goOnPath)("Go workspace discovery with Go itself", () => {
	// Go itself builds here, on the OS clock: the window bounds a real wait.
	/** The check's output for workspace `cwd`, or "pending" if it has not settled 15 s after this call. */
	function goItselfOutput(cwd: string): Promise<string> {
		return Promise.race([
			runWorkspaceDiagnostics(cwd, undefined, 600_000).then(({ output }) => output),
			Bun.sleep(15_000).then(() => "pending"),
		]);
	}

	test.each([
		["one space", " "],
		["a backslash", "archive\\module"],
		["a drive letter", "C:/checkout"],
	])(
		"go build reaches a module that go work use added under a name with %s",
		async (_name, name) => {
			await using root = await TempDir.create("omp-workspace-diagnostics-real-go-");
			const module = path.join(root.path(), name);
			await fs.mkdir(module, { recursive: true });
			await Bun.write(root.join("go.work"), "go 1.22\n");
			await Bun.write(path.join(module, "go.mod"), "module example.com/child\n\ngo 1.22\n");
			await Bun.write(path.join(module, "broken.go"), "package child\n\nconst Incomplete =\n");
			const use = Bun.spawnSync(["go", "work", "use", name], { cwd: root.path() });
			expect(use.exitCode, use.stderr.toString()).toBe(0);

			expect(await goItselfOutput(root.path())).toContain("syntax error");
		},
		30_000,
	);

	// C21, C22 with Go itself: a checkout opened through a symlink. Go spells its working directory as PWD names it
	// where PWD names that directory, else as the physical path, and selects the go.work file there; a pattern spelled
	// the other way lies outside every module it sees ("directory prefix ../current/module does not contain modules").
	// Planted faults: the directories resolved against the check's directory as given (C21; fails with PWD unset) or
	// against its physical path (C22; fails with PWD set to the symlink).
	test.each([
		["unset", false],
		["set to the symlink", true],
	] as const)(
		"go build reaches the module of a checkout opened through a symlink, with PWD %s",
		async (_name, pwdNamesLink) => {
			await using base = await TempDir.create("omp-workspace-diagnostics-go-link-");
			const checkout = base.join("actual-checkout");
			const module = path.join(checkout, "module");
			await fs.mkdir(module, { recursive: true });
			await Bun.write(path.join(checkout, "go.work"), "go 1.22\n\nuse ./module\n");
			await Bun.write(path.join(module, "go.mod"), "module example.com/child\n\ngo 1.22\n");
			await Bun.write(path.join(module, "broken.go"), "package child\n\nconst Incomplete =\n");
			const link = base.join("current");
			await fs.symlink(checkout, link, "dir");
			const savedPwd = Bun.env.PWD;
			if (pwdNamesLink) Bun.env.PWD = link;
			else delete Bun.env.PWD;
			try {
				// Control: Go selects the go.work file under the spelling this case is about.
				const selected = Bun.spawnSync(["go", "env", "GOWORK"], { cwd: link, env: Bun.env }).stdout.toString();
				expect(selected).toBe(`${path.join(pwdNamesLink ? link : await fs.realpath(checkout), "go.work")}\n`);

				expect(await goItselfOutput(link)).toContain("syntax error");
			} finally {
				if (savedPwd === undefined) delete Bun.env.PWD;
				else Bun.env.PWD = savedPwd;
			}
		},
		30_000,
	);
});

// process.platform reads win32 here, so runBounded runs the checker itself, as on Windows, with Linux processes.
describe.skipIf(process.platform !== "linux")("checkers on the Windows path", () => {
	// C16. Planted fault: the Windows path throws the spawn error, so the check says its supervisor could not start.
	test("a checker that cannot be found reports the same failure as on Linux", async () => {
		await using root = await TempDir.create("omp-workspace-diagnostics-win-");
		await Bun.write(root.join("Cargo.toml"), "");
		const savedPath = Bun.env.PATH;
		const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		Bun.env.PATH = root.path();
		try {
			const linux = (await runWorkspaceDiagnostics(root.path(), undefined, 600_000)).output;
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const windows = (await runWorkspaceDiagnostics(root.path(), undefined, 600_000)).output;

			expect(linux).toBe("Failed to run cargo check --message-format=short: ENOENT");
			expect(windows).toBe(linux);
		} finally {
			if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
			Bun.env.PATH = savedPath;
		}
	}, 30_000);
});
