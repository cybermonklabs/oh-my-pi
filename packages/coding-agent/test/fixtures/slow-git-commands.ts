/**
 * Runs one command of the agent that reads a git repository, and prints what it returned as JSON.
 * `git-command-deadline.test.ts` starts it with a slow `git` first on `PATH`: the native bindings run git
 * with the environment this process started with, which a change of `process.env` does not reach.
 *
 * Usage: slow-git-commands.ts <publish|submodule|diff|security|cloud|review> <repository>
 */
import { commitSelection } from "@oh-my-pi/pi-coding-agent/commit/selective/apply";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { resolveLocalReviewTarget } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";
import { GitProtocolHandler, InternalUrlRouter, parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { pullCodexSecurityCloudResults } from "@oh-my-pi/pi-coding-agent/security/cloud";
import { DEFAULT_SECURITY_GIT_ADAPTER } from "@oh-my-pi/pi-coding-agent/security/preflight";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

const [scenario, root] = process.argv.slice(2);

/** The error code of a native git error, else its message. */
function failure(error: unknown): string {
	if (vcs.isVcsError(error)) return error.code;
	return error instanceof Error ? error.message : String(error);
}

async function run(): Promise<unknown> {
	switch (scenario) {
		case "publish":
		case "submodule": {
			// What the eval `commit` helper does: a draft, a selection, a publish. The submodule scenario selects
			// the new commit of submodule `sub`, whose HEAD the draft and the publish read through its own handle.
			const draft = await createDraft({ cwd: root, journal: null, caller: "Main" });
			draft.take({ path: scenario === "publish" ? "a" : "sub" });
			const outcome = await commitSelection(draft, { subject: "selected" }, {});
			return { sha: outcome.sha, subject: outcome.subject, paths: outcome.paths };
		}
		case "diff": {
			// The control: a read of a default handle gives up at the render deadline.
			const render = await vcs
				.requireGit(root)
				.headSha()
				.then(
					sha => `read ${sha}`,
					error => failure(error),
				);
			const diff = await InternalUrlRouter.instance().resolve("git://diff", { cwd: root });
			const tree = await new GitProtocolHandler().readDirectory(parseInternalUrl("git://show/HEAD:"), { cwd: root });
			return { render, content: diff.content, tree: tree.map(entry => entry.name) };
		}
		case "security":
			return {
				head: await DEFAULT_SECURITY_GIT_ADAPTER.headSha(root),
				main: await DEFAULT_SECURITY_GIT_ADAPTER.resolveRef(root, "main"),
				files: await DEFAULT_SECURITY_GIT_ADAPTER.files(root),
			};
		case "cloud": {
			// The import checks the project's `origin` first, then reads the findings: a read of the findings
			// means the check passed.
			const origin = "https://example.test/repository";
			const client = {
				getConfiguration: async () => ({
					id: "config",
					repositoryId: "repo",
					repositoryUrl: origin,
					environmentId: "env",
				}),
				getStats: async () => ({
					configurationId: "config",
					pendingCommits: 0,
					finishedCommits: 0,
					failedCommits: 0,
				}),
				listFindingDetails: async () => {
					throw new Error("origin verified");
				},
			};
			const input = { client, configurationId: "config", store: { repositoryRoot: root } };
			return await pullCodexSecurityCloudResults(
				input as unknown as Parameters<typeof pullCodexSecurityCloudResults>[0],
			).then(() => "imported", failure);
		}
		case "review": {
			const notes: string[] = [];
			const target = await resolveLocalReviewTarget("base-branch", root, {
				select: async () => "main",
				notify: message => {
					notes.push(message);
				},
			});
			return { mode: target?.mode, notes };
		}
		default:
			throw new Error(`unknown scenario: ${scenario}`);
	}
}

try {
	process.stdout.write(`${JSON.stringify({ result: await run() })}\n`);
} catch (error) {
	process.stdout.write(`${JSON.stringify({ error: failure(error) })}\n`);
}
process.exit(0);
