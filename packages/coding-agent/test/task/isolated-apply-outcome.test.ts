/**
 * An isolated run's changes count as applied only when they landed. A root patch that does not apply, or a nested
 * apply that fails, leaves the work in kept patch files: the run reports its changes as not applied, and the Task
 * result is an error. A stash-restore warning comes after the nested commit landed, so it is not a failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import { errorText, logger, TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { mockDiscovery, taskResult, taskSession, testAgent } from "../helpers/Ucodingagen10";

const AGENT = testAgent("worker");
const NESTED = "sub";
const NESTED_PATCH = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-v1\n+v2\n";
/** A root patch whose context is not in seed.txt, so it applies neither forward nor in reverse. */
const ROOT_CONFLICT = "diff --git a/seed.txt b/seed.txt\n--- a/seed.txt\n+++ b/seed.txt\n@@ -1 +1 @@\n-x\n+y\n";
const STASH_WARNING = "Pre-existing dirty state in nested repo `sub` could not be auto-restored.";

const artifactDirs: string[] = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	resetSettingsForTest();
	await Promise.all(artifactDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

/** A git repo at `dir` holding seed.txt; with `nested`, a git repo at `sub` holding file.txt committed as v1. */
async function initRepos(dir: string, nested: boolean): Promise<void> {
	await $`git init -q -b main && git config user.email t@t && git config user.name t`.cwd(dir).quiet();
	await Bun.write(path.join(dir, "seed.txt"), "seed\n");
	await $`git add seed.txt && git commit -qm seed`.cwd(dir).quiet();
	if (!nested) return;
	const sub = path.join(dir, NESTED);
	await Bun.write(path.join(sub, "file.txt"), "v1\n");
	await $`git init -q -b main && git config core.autocrlf false`.cwd(sub).quiet();
	await $`git config user.email t@t && git config user.name t`.cwd(sub).quiet();
	await $`git add file.txt && git commit -qm base`.cwd(sub).quiet();
}

/** The isolated run writes `rootPatch` as its root patch and hands back the nested patch for `sub`. */
function mockIsolatedRun(dir: string, rootPatch: string): { nestedPatchPath: () => string | undefined } {
	let nestedPatchPath: string | undefined;
	vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: dir });
	vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions, agentId }) => {
		const artifactsDir = baseOptions.artifactsDir;
		if (!artifactsDir) throw new Error("artifactsDir missing");
		artifactDirs.push(artifactsDir);
		const patchPath = path.join(artifactsDir, `${agentId}.patch`);
		nestedPatchPath = path.join(artifactsDir, `${agentId}.nested-0-${NESTED}.patch`);
		await Bun.write(patchPath, rootPatch);
		await Bun.write(nestedPatchPath, NESTED_PATCH);
		return taskResult(agentId, "worker", {
			patchPath,
			nestedPatches: [{ relativePath: NESTED, patch: NESTED_PATCH }],
			nestedPatchPaths: [nestedPatchPath],
		});
	});
	return {
		nestedPatchPath: () => {
			return nestedPatchPath;
		},
	};
}

function session(dir: string) {
	return taskSession(
		{
			"task.isolation.enabled": true,
			"task.isolation.apply": true,
			"task.isolation.merge": "patch",
			"isolation.backend": "rcopy",
		},
		{ cwd: dir },
	);
}

function runStructured(dir: string) {
	return runStructuredSubagent({
		session: session(dir),
		invocationKind: "task",
		assignment: "Change the files.",
		agent: "worker",
		isolation: { requested: true },
	});
}

async function nestedText(dir: string): Promise<string | undefined> {
	const file = Bun.file(path.join(dir, NESTED, "file.txt"));
	return (await file.exists()) ? await file.text() : undefined;
}

describe("isolated changes that did not land", () => {
	it("reports the changes as not applied and keeps the nested patch when its target is no repository", async () => {
		// If this regresses, the failed nested apply reads as changes applied: the caller reports success while the
		// nested work exists only in the kept patch file.
		using tempDir = TempDir.createSync("omp-apply-outcome-");
		mockDiscovery([AGENT]);
		await initRepos(tempDir.path(), false);
		const run = mockIsolatedRun(tempDir.path(), "");

		const execution = await runStructured(tempDir.path());
		const kept = run.nestedPatchPath();

		expect({
			changesApplied: execution.changesApplied,
			named: execution.mergeSummary.includes(`Nested repo \`${NESTED}\` is not a git repository`),
			keptNamed: kept !== undefined && execution.mergeSummary.includes(kept),
			kept: kept !== undefined && (await Bun.file(kept).exists()),
		}).toEqual({ changesApplied: false, named: true, keptNamed: true, kept: true });
	});

	it.each([
		{ name: "the nested patch lands", warning: false, nested: "v2\n" },
		// The warning stands in for a stash pop that failed after the nested commit landed.
		{ name: "a stash-restore warning follows the nested commit", warning: true, nested: "v1\n" },
	])("reports the run's changes as applied when $name", async row => {
		using tempDir = TempDir.createSync("omp-apply-outcome-");
		mockDiscovery([AGENT]);
		await initRepos(tempDir.path(), true);
		mockIsolatedRun(tempDir.path(), "");
		if (row.warning) vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValueOnce([STASH_WARNING]);

		const execution = await runStructured(tempDir.path());

		expect({
			changesApplied: execution.changesApplied,
			warned: execution.mergeSummary.includes(STASH_WARNING),
			nested: await nestedText(tempDir.path()),
		}).toEqual({ changesApplied: true, warned: row.warning, nested: row.nested });
	});

	it("commits the nested patch with the fallback message when the commit message factory throws", async () => {
		// If this regresses, the factory's throw (its settings read is a call to main on a worker) escapes before the
		// nested apply: the run fails and its nested work is not committed.
		using tempDir = TempDir.createSync("omp-apply-outcome-");
		mockDiscovery([AGENT]);
		await initRepos(tempDir.path(), true);
		mockIsolatedRun(tempDir.path(), "");
		const warn = vi.spyOn(logger, "warn");
		vi.spyOn(isolationRunner, "makeIsolationCommitMessage").mockReturnValue(() => {
			throw new Error("settings read timed out");
		});

		const outcome = await runStructured(tempDir.path()).then(
			execution => {
				return `changesApplied ${execution.changesApplied}`;
			},
			(error: unknown) => {
				return `rejected: ${errorText(error)}`;
			},
		);
		const subject = await $`git log -1 --format=%s`.cwd(path.join(tempDir.path(), NESTED)).quiet().text();

		expect({
			outcome,
			subject: subject.trim(),
			nested: await nestedText(tempDir.path()),
			setupFailures: warn.mock.calls
				.filter(([message]) => message === "Isolation commit message setup failed; the fallback message is used")
				.map(([, context]) => (context && typeof context === "object" ? Reflect.get(context, "error") : undefined)),
		}).toEqual({
			outcome: "changesApplied true",
			subject: "changes from isolated task(s)",
			nested: "v2\n",
			setupFailures: ["Error: settings read timed out"],
		});
	});

	it.each([
		{ name: "its root patch does not apply", nested: true, rootPatch: ROOT_CONFLICT, isError: true, text: "v1\n" },
		{ name: "a nested target is not a git repository", nested: false, rootPatch: "", isError: true, text: undefined },
		{ name: "the root and nested patches land", nested: true, rootPatch: "", isError: false, text: "v2\n" },
	])("marks the Task result an error only when the isolated changes did not land: $name", async row => {
		// If this regresses, a run whose changes were captured but not landed reads as a completed Task, and a
		// background job reports it complete.
		using tempDir = TempDir.createSync("omp-apply-outcome-");
		mockDiscovery([AGENT]);
		await initRepos(tempDir.path(), row.nested);
		mockIsolatedRun(tempDir.path(), row.rootPatch);

		const tool = await TaskTool.create(session(tempDir.path()));
		const result = await tool.execute("tc-apply-outcome", {
			agent: "worker",
			task: "Change the files.",
			isolated: true,
		} as TaskParams);

		expect({
			isError: result.isError === true,
			exitCode: result.details?.results[0]?.exitCode,
			nested: await nestedText(tempDir.path()),
		}).toEqual({ isError: row.isError, exitCode: 0, nested: row.text });
	});

	it("gives no Task error when a stash-restore warning follows the nested commit", async () => {
		using tempDir = TempDir.createSync("omp-apply-outcome-");
		mockDiscovery([AGENT]);
		await initRepos(tempDir.path(), true);
		mockIsolatedRun(tempDir.path(), "");
		vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValueOnce([STASH_WARNING]);

		const tool = await TaskTool.create(session(tempDir.path()));
		const result = await tool.execute("tc-apply-warning", {
			agent: "worker",
			task: "Change the files.",
			isolated: true,
		} as TaskParams);
		const text = result.content.find(part => part.type === "text");

		expect({
			isError: result.isError === true,
			warned: text?.type === "text" && text.text.includes(STASH_WARNING),
		}).toEqual({ isError: false, warned: true });
	});
});
