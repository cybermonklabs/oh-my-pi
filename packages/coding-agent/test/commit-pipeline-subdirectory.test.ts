import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { __resetProjectDirCacheForTests, setProjectDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { runAgenticCommit } from "../src/commit/agentic";
import * as agent from "../src/commit/agentic/agent";
import type { CommitAgentState } from "../src/commit/agentic/state";
import { createSplitCommitTool } from "../src/commit/agentic/tools/split-commit";
import * as changelogGenerate from "../src/commit/changelog/generate";
import { conventionalCommit } from "../src/commit/conventional/commit-types";
import * as conventionalGenerate from "../src/commit/conventional/generate";
import * as modelSelection from "../src/commit/model-selection";
import { runCommitCommand } from "../src/commit/pipeline";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import * as sdk from "../src/sdk";

const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Earlier fix\n";
let authStorage: AuthStorage | undefined;

afterEach(() => {
	authStorage?.close();
	authStorage = undefined;
	vi.restoreAllMocks();
});

async function mockModelSetup(): Promise<void> {
	authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	await authStorage.credentials.reload();
	vi.spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	vi.spyOn(sdk, "discoverAuthStorage").mockResolvedValue(authStorage);
	vi.spyOn(sdk, "discoverContextFiles").mockResolvedValue([]);
	vi.spyOn(sdk, "loadCliExtensionProviders").mockResolvedValue(undefined);
	vi.spyOn(modelSelection, "resolvePrimaryModel").mockResolvedValue({
		model: { name: "test-primary", provider: "test", id: "test" } as never,
		apiKey: "",
	});
}

/**
 * Repository with a root and a sub/ changelog and staged edits of app/x.ts and
 * sub/y.ts; runs `run` with the project and process directory in
 * `processDir(repo)`, sub/ unless given.
 */
async function withStagedEdits(
	run: (repo: string, sub: string) => Promise<void>,
	processDir: (repo: string) => string = repo => path.join(repo, "sub"),
): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-commit-pipeline-"));
	const previousCwd = process.cwd();
	try {
		await $`git init --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await $`git config commit.gpgsign false`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "CHANGELOG.md"), CHANGELOG);
		await Bun.write(path.join(repo, "sub/CHANGELOG.md"), CHANGELOG);
		await Bun.write(path.join(repo, "app/x.ts"), "export const x = 1;\n");
		await Bun.write(path.join(repo, "sub/y.ts"), "export const y = 1;\n");
		await $`git add -A && git commit -m base`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "app/x.ts"), "export const x = 2;\n");
		await Bun.write(path.join(repo, "sub/y.ts"), "export const y = 2;\n");
		await $`git add app/x.ts sub/y.ts`.cwd(repo).quiet();
		const sub = path.join(repo, "sub");
		setProjectDir(processDir(repo));
		await run(repo, sub);
	} finally {
		process.chdir(previousCwd);
		__resetProjectDirCacheForTests();
		await fs.rm(repo, { recursive: true, force: true });
	}
}

describe("commit pipeline from a subdirectory", () => {
	it("gives the commit agent the staged diff and changelog targets outside the subdirectory", async () => {
		await withStagedEdits(async (repo, sub) => {
			await mockModelSetup();
			const session = vi.spyOn(agent, "runCommitAgentSession").mockResolvedValue({});

			await runAgenticCommit({ push: false, dryRun: true, noChangelog: false });

			const input = session.mock.calls[0]?.[0];
			expect(input?.changelogTargets).toEqual([path.join(repo, "CHANGELOG.md"), path.join(sub, "CHANGELOG.md")]);
			expect(input?.diffText).toContain("+export const x = 2;");
		});
	});

	it("a split commit takes the subdirectory changelog the commit agent updated", async () => {
		await withStagedEdits(async (repo, sub) => {
			await mockModelSetup();
			vi.spyOn(agent, "runCommitAgentSession").mockImplementation(async input => {
				await input.onComplete?.({
					splitProposal: {
						commits: [
							{
								changes: [
									{ path: "app/x.ts", kind: "all" },
									{ path: "sub/y.ts", kind: "all" },
								],
								type: "fix",
								scope: null,
								summary: "changed x and y",
								details: [],
								issueRefs: [],
								dependencies: [],
							},
						],
						warnings: [],
					},
					changelogProposal: {
						entries: [{ path: path.join(sub, "CHANGELOG.md"), entries: { Fixed: ["Changed y"] } }],
					},
				});
				return {};
			});

			const outcome = await runAgenticCommit({ push: false, dryRun: false, noChangelog: false }).catch(
				(error: unknown) => error,
			);

			expect(outcome).toEqual({ usedFallback: false });
			expect(
				(await $`git show --name-only --pretty=format: HEAD`.cwd(repo).text()).trim().split("\n").sort(),
			).toEqual(["app/x.ts", "sub/CHANGELOG.md", "sub/y.ts"]);
		});
	});

	for (const [where, processDir] of [
		["the repository root", (repo: string) => repo],
		["a subdirectory", (repo: string) => path.join(repo, "sub")],
	] as const) {
		it(`commits a split plan that names the changelog target by its absolute path, from ${where}`, async () => {
			await withStagedEdits(async (repo, sub) => {
				await mockModelSetup();
				const changelog = path.join(sub, "CHANGELOG.md");
				let planErrors: string[] | undefined;
				vi.spyOn(agent, "runCommitAgentSession").mockImplementation(async input => {
					const state: CommitAgentState = {};
					const plan = await createSplitCommitTool(input.cwd, state, input.changelogTargets).execute(
						"split",
						{
							commits: [
								{
									changes: [
										{ path: "app/x.ts", kind: "all" },
										{ path: "sub/y.ts", kind: "all" },
										{ path: changelog, kind: "all" },
									],
									type: "fix",
									scope: null,
									summary: "Fixed deferred changelog validation",
								},
							],
						},
						undefined,
						{} as never,
					);
					planErrors = plan.details.errors;
					state.changelogProposal = { entries: [{ path: changelog, entries: { Fixed: ["Changed y"] } }] };
					await input.onComplete?.(state);
					return state;
				});

				const outcome = await runAgenticCommit({ push: false, dryRun: false, noChangelog: false }).catch(
					(error: unknown) => error,
				);

				expect(planErrors).toEqual([]);
				expect(outcome).toEqual({ usedFallback: false });
				expect(
					(await $`git show --name-only --pretty=format: HEAD`.cwd(repo).text()).trim().split("\n").sort(),
				).toEqual(["app/x.ts", "sub/CHANGELOG.md", "sub/y.ts"]);
			}, processDir);
		});
	}

	it("legacy commit describes, logs and commits the staged files outside the subdirectory", async () => {
		await withStagedEdits(async repo => {
			await mockModelSetup();
			const message = vi.spyOn(conventionalGenerate, "generateConventionalCommit").mockResolvedValue({
				commit: conventionalCommit({ type: "fix", summary: "changed x and y" }),
				validationError: null,
			});
			const entries = vi
				.spyOn(changelogGenerate, "generateChangelogEntries")
				.mockResolvedValue({ entries: { Fixed: ["Changed x and y"] } });

			await runCommitCommand({ legacy: true, push: false, dryRun: false, noChangelog: false });

			const messageInput = message.mock.calls[0]?.[0];
			expect(messageInput?.diff).toContain("+export const x = 2;");
			expect(messageInput?.stat).toContain("app/x.ts");
			expect(entries.mock.calls.map(([input]) => input.changelogPath)).toEqual([
				path.join(repo, "CHANGELOG.md"),
				path.join(repo, "sub", "CHANGELOG.md"),
			]);
			expect(
				(await $`git show --name-only --pretty=format: HEAD`.cwd(repo).text()).trim().split("\n").sort(),
			).toEqual(["CHANGELOG.md", "app/x.ts", "sub/CHANGELOG.md", "sub/y.ts"]);
		});
	});

	it("does not stage everything when the commit agent's only staged files are outside the subdirectory", async () => {
		await withStagedEdits(async repo => {
			await $`git restore --staged sub/y.ts`.cwd(repo).quiet();
			await mockModelSetup();
			vi.spyOn(agent, "runCommitAgentSession").mockResolvedValue({});

			await runAgenticCommit({ push: false, dryRun: true, noChangelog: false });

			expect((await $`git diff --cached --name-only`.cwd(repo).text()).trim()).toBe("app/x.ts");
		});
	});

	it("legacy commit does not stage everything when its only staged files are outside the subdirectory", async () => {
		await withStagedEdits(async repo => {
			await $`git restore --staged sub/y.ts`.cwd(repo).quiet();
			await mockModelSetup();
			vi.spyOn(conventionalGenerate, "generateConventionalCommit").mockResolvedValue({
				commit: conventionalCommit({ type: "fix", summary: "changed x" }),
				validationError: null,
			});
			vi.spyOn(changelogGenerate, "generateChangelogEntries").mockResolvedValue({
				entries: { Fixed: ["Changed x"] },
			});

			await runCommitCommand({ legacy: true, push: false, dryRun: false, noChangelog: false });

			expect(
				(await $`git show --name-only --pretty=format: HEAD`.cwd(repo).text()).trim().split("\n").sort(),
			).toEqual(["CHANGELOG.md", "app/x.ts"]);
		});
	});
});
