import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import type { JsExecutorOptions } from "../../src/eval/js/executor";
import { installJsPackages, resolveJsPackageEnvironment } from "../../src/eval/js/package-installer";
import * as workerClient from "../../src/subprocess/worker-client";
import type { ToolSession } from "../../src/tools";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

/** Executor options for a fresh eval session rooted at `cwd`. */
function evalOptions(cwd: string, prefix: string, autoProvision = true): JsExecutorOptions {
	const sessionId = `${prefix}:${crypto.randomUUID()}`;
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({
			"eval.autoProvision": autoProvision,
			"task.isolation.enabled": false,
			"task.enableLsp": true,
		}),
		taskDepth: 0,
		enableLsp: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "p/active",
		getModelString: () => "p/fallback",
		getArtifactsDir: () => null,
		getSessionId: () => sessionId,
		getEvalSessionId: () => sessionId,
	};
	return { cwd, sessionId, session };
}

function canResolve(specifier: string, fromDir: string): boolean {
	try {
		Bun.resolveSync(specifier, fromDir);
		return true;
	} catch {
		return false;
	}
}

/**
 * Picks a package OMP itself resolves but none of `roots` can. Prefers `@babel/parser`; a stray
 * `node_modules` above a root (e.g. `npm i` run in the Windows profile dir) legitimately puts
 * it in that root's ancestry, so fall back to any other package installed for OMP.
 */
function ompOnlyPackage(...roots: string[]): string {
	const ompDir = path.resolve(import.meta.dir, "../..");
	const repoModules = path.resolve(ompDir, "../../node_modules");
	const candidates = [
		"@babel/parser",
		...fsSync.readdirSync(repoModules).filter(name => !name.startsWith(".") && !name.startsWith("@")),
	];
	const picked = candidates.find(name => canResolve(name, ompDir) && !roots.some(root => canResolve(name, root)));
	if (!picked) throw new Error(`Every OMP dependency is also resolvable from ${roots.join(" or ")}`);
	return picked;
}

/** This process's own OOM adjustment (Linux). */
const OOM_SCORE = "/proc/self/oom_score_adj";

/**
 * Whether this process can run below the highest OOM adjustment, 1000 (Linux): a child, which inherits this
 * process's floor, sets 999. Not where a privileged writer set the floor at 1000, or `/proc` is read-only.
 */
const CAN_RUN_BELOW_TOP_OOM_SCORE =
	process.platform === "linux" &&
	Bun.spawnSync([
		"/bin/sh",
		"-c",
		`{ printf 999 > ${OOM_SCORE} && read -r score < ${OOM_SCORE} && [ "$score" = 999 ]; } 2>/dev/null`,
	]).exitCode === 0;

/**
 * Run `test` with this process's OOM adjustment below 1000, so that a child that reads 1000 shows that its spawn
 * raised it: a shell that runs its programs at 1000 may have started this process there, and children inherit it.
 * `test` gets that adjustment; this process's own comes back afterwards.
 */
async function belowTopOomScore(test: (score: string) => Promise<void>): Promise<void> {
	const lowered = fsSync.readFileSync(OOM_SCORE, "utf8").trim() === "1000";
	if (lowered) fsSync.writeFileSync(OOM_SCORE, "999");
	try {
		await test(fsSync.readFileSync(OOM_SCORE, "utf8"));
	} finally {
		if (lowered) fsSync.writeFileSync(OOM_SCORE, "1000");
	}
}

describe("persistent JavaScript package environments", () => {
	const managedRoots: string[] = [];

	afterEach(async () => {
		await disposeAllVmContexts();
		await Promise.all(
			managedRoots
				.splice(0)
				.flatMap(root => [
					fs.rm(root, { recursive: true, force: true }),
					fs.rm(`${root}.install.lock`, { force: true }),
				]),
		);
	});

	it("refuses an implicit managed environment bootstrap when auto-provisioning is disabled", async () => {
		using workspace = TempDir.createSync("omp-js-package-policy-");
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);

		const result = await executeJs("", {
			...evalOptions(workspace.path(), "js-package-policy", false),
			packages: ["package-that-must-not-be-fetched"],
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("eval.autoProvision is disabled");
		await expect(fs.access(path.join(environment.root, "package.json"))).rejects.toBeDefined();
	});

	// Failure mode: the package installer, and what it starts, keeps omp's OOM adjustment, so the kernel, picking one
	// process to kill when memory runs out, may kill omp in its place; or the spawn changes omp's own adjustment.
	it.skipIf(!CAN_RUN_BELOW_TOP_OOM_SCORE)(
		"gives the package installer and its child the highest OOM score, not the host",
		async () => {
			using workspace = TempDir.createSync("omp-js-package-oom-");
			const installer = workspace.join("bun");
			// omp raises the installer's adjustment right after the spawn returns, which can be after the installer's
			// first instructions: the stub waits up to about 5 s for the raise, then records its adjustment and the one
			// its child inherits. Its third argument is the environment root (`add --cwd <root> ...`).
			fsSync.writeFileSync(
				installer,
				[
					"#!/bin/sh",
					`read -r score < ${OOM_SCORE}`,
					"tries=0",
					'while [ "$score" != 1000 ] && [ "$tries" -lt 50 ]; do',
					"\tsleep 0.1",
					"\ttries=$((tries + 1))",
					`\tread -r score < ${OOM_SCORE}`,
					"done",
					`printf '%s\\n' "$score" > "$3/installer-scores"`,
					`/bin/cat ${OOM_SCORE} >> "$3/installer-scores"`,
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			const settingsState = beginSettingsTest();
			setAgentDir(workspace.join("agent"));
			const runtime = spyOn(workerClient, "resolveExecutablePath").mockReturnValue(installer);
			try {
				await belowTopOomScore(async score => {
					await installJsPackages({
						cwd: workspace.path(),
						packages: ["example-package"],
						environment: "project",
						autoProvision: false,
					});
					expect(fsSync.readFileSync(OOM_SCORE, "utf8")).toBe(score);
				});
			} finally {
				runtime.mockRestore();
				restoreSettingsTestState(settingsState);
			}
			expect(fsSync.readFileSync(workspace.join("installer-scores"), "utf8")).toBe("1000\n1000\n");
		},
		30_000,
	);

	it("resolves file imports from the filename while preserving cwd and repeat execution", async () => {
		using workspace = TempDir.createSync("omp-js-file-workspace-");
		using scriptDir = TempDir.createSync("omp-js-file-script-");
		const filename = path.join(scriptDir.path(), "loaded.ts");
		const source = [
			'import { amount } from "./sibling.ts";',
			"globalThis.fileLoadCount = (globalThis.fileLoadCount ?? 0) + 1;",
			"var fileLoadedValue = fileSeed + amount;",
			"function fileAnswer() { return fileLoadedValue; }",
			"var fileObservedCwd = process.cwd();",
		].join("\n");
		await Bun.write(path.join(scriptDir.path(), "sibling.ts"), "export const amount = 2;\n");
		await Bun.write(filename, source);

		const options = evalOptions(workspace.path(), "js-file");
		await executeJs("var fileSeed = 10;", options);
		const first = await executeJs(source, { ...options, filename });
		const second = await executeJs(source, { ...options, filename });
		for (const result of [first, second]) {
			expect(result.exitCode).toBe(0);
			expect(result.output).not.toContain(source);
		}

		const reloadSource = "fileLoadedValue += 1; fileLoadedValue;";
		await Bun.write(filename, reloadSource);
		const reloaded = await executeJs(reloadSource, { ...options, filename });
		expect(reloaded.output.trim()).toBe("13");

		const retained = await executeJs("JSON.stringify([fileAnswer(), fileObservedCwd, fileLoadCount])", options);
		expect(JSON.parse(retained.output.trim())).toEqual([13, await fs.realpath(workspace.path()), 2]);
	});

	it("does not resolve a missing project package from OMP's own dependencies", async () => {
		// Dynamic import is the behavior under test: a static import would be
		// resolved by this test module's own dependency graph.
		using workspace = TempDir.createSync("omp-js-package-missing-");
		// The eval falls back to the managed environment, which lives under the agent cache dir (the agent dir, by
		// default in HOME, unless XDG caching is on), so a `node_modules` beside it would supply the package. Root
		// the agent dir in the workspace instead; a custom agent dir never takes the XDG location.
		const settingsState = beginSettingsTest();
		setAgentDir(workspace.join("agent"));
		try {
			// The package must be missing from both roots the eval resolves from: the project and its fallback.
			const { packageRoot } = resolveJsPackageEnvironment(workspace.path());
			if (packageRoot === undefined) throw new Error("The managed JS package environment has no fallback root");
			const specifier = ompOnlyPackage(workspace.path(), packageRoot);
			const options = evalOptions(workspace.path(), "js-package-missing");
			const result = await executeJs(`await import(${JSON.stringify(specifier)})`, options);
			expect(result.exitCode).toBe(1);
			expect(result.output).toContain("JS package environment fallback");
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});
});
