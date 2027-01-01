/** CLI presentation and explicit-path Git worktree creation. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Settings } from "../config/settings";
import { cfgIsolationBackend, cfgWorktreeClone } from "../task/settings";
import { formatIsolationBackend, parseIsolationBackend } from "../task/worktree";
import type { ManagedWorktree } from "../worktree/backend";
import { managedWorktrees } from "../worktree/worktrees";

export interface AddWorktreeOptions {
	cwd?: string;
	path: string;
	commit?: string;
	branch?: string;
	forceBranch?: string;
	detach: boolean;
	quiet: boolean;
}

export interface ListWorktreesOptions {
	json: boolean;
}

export interface ClearWorktreesOptions {
	/** Remove all managed entries, including live Git and ovnfs worktrees. */
	all: boolean;
	/**
	 * Print what would be removed without touching the filesystem: each entry goes through the lease, owner and
	 * uncommitted-change checks its removal makes, and one they would keep is listed as kept, with why.
	 */
	dryRun: boolean;
	json: boolean;
}
export async function addWorktree(options: AddWorktreeOptions): Promise<void> {
	if (options.branch && options.forceBranch) {
		throw new Error("fatal: options '-b' and '-B' cannot be used together");
	}
	const cwd = path.resolve(options.cwd ?? process.cwd());
	// The bash tool routes `git worktree add` here, so discovery stops at a bare repository (or a
	// `.git` dir) as git does; worktrees from it get a plain checkout, having no work tree to clone.
	const repository = vcs.requireGit(cwd, { gitDirs: true });
	const worktreePath = path.resolve(cwd, options.path);
	// An add of this path that was killed before it finished left a registration that says so, and maybe a tree. Both
	// go first, before any branch is made; a registration that nothing proves abandoned is refused here.
	for (const note of await repository.worktreeReclaimAbandoned(worktreePath)) {
		console.error(chalk.dim(`note: ${note}`));
	}
	try {
		const stat = await fs.stat(worktreePath);
		const nonEmpty = !stat.isDirectory() || (await fs.readdir(worktreePath)).length > 0;
		if (nonEmpty) throw new Error(`fatal: '${options.path}' already exists`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	const settings = await Settings.init({ cwd });
	let ref: string;
	let detach = false;
	let createdBranch: string | undefined;
	if (options.branch || options.forceBranch) {
		const branch = options.branch ?? options.forceBranch;
		if (!branch) throw new Error("branch name is required");
		await repository.createBranch(branch, options.commit ?? "HEAD", Boolean(options.forceBranch));
		ref = branch;
		createdBranch = branch;
	} else if (options.detach) {
		ref = options.commit ?? "HEAD";
		detach = true;
	} else if (options.commit) {
		ref = options.commit;
		detach = !(await repository.refExists(`refs/heads/${options.commit}`));
	} else {
		const branch = path.basename(worktreePath);
		if (!(await repository.refExists(`refs/heads/${branch}`))) {
			await repository.createBranch(branch, "HEAD", false);
			createdBranch = branch;
		}
		ref = branch;
	}

	const commit = await repository.commitDetails(ref);
	const shortSha = commit.sha.slice(0, 7);
	const subject = commit.message.split("\n", 1)[0];
	if (!options.quiet) {
		const preparation = createdBranch
			? `new branch '${createdBranch}'`
			: detach
				? `detached HEAD ${shortSha}`
				: `checking out '${ref}'`;
		console.log(`Preparing worktree (${preparation})`);
	}
	const result = await repository.worktreeAdd(worktreePath, ref, {
		detach,
		clone: cfgWorktreeClone.get(settings),
		backend: parseIsolationBackend(cfgIsolationBackend.get(settings)),
	});
	if (!options.quiet) {
		console.log(`HEAD is now at ${shortSha} ${subject}`);
		if (result.clonedWith != null) {
			console.log(
				`Cloned from ${repository.info().repoRoot} via ${formatIsolationBackend(result.clonedWith)}, leaving out .git, other worktrees, and untracked .env files`,
			);
		}
	}
	if (result.cloneError && !options.quiet) {
		console.error(chalk.dim(`warning: worktree clone fell back to plain checkout: ${result.cloneError}`));
	}
	const hook = await vcs.runPostCheckoutHook(worktreePath, commit.sha);
	process.stderr.write(hook.stdout);
	process.stderr.write(hook.stderr);
	if (hook.exitCode !== 0) process.exitCode = hook.exitCode;
}

export async function listWorktrees(options: ListWorktreesOptions): Promise<void> {
	const entries = await managedWorktrees();
	if (options.json) {
		console.log(JSON.stringify(entries, null, 2));
		return;
	}
	if (entries.length === 0) {
		console.log(chalk.dim("No agent-managed worktrees found."));
		return;
	}
	let live = 0;
	let orphaned = 0;
	for (const entry of entries) {
		const tag = entry.orphanReason ? chalk.yellow("orphaned") : chalk.green("live    ");
		const detail = formatEntryDetail(entry);
		console.log(`${tag}  ${entry.path}`);
		if (detail) console.log(`          ${chalk.dim(detail)}`);
		if (entry.orphanReason) orphaned += 1;
		else live += 1;
	}
	console.log(chalk.dim(`\n${live} live · ${orphaned} orphaned · ${entries.length} total`));
}

export async function clearWorktrees(options: ClearWorktreesOptions): Promise<{ removed: number; failed: number }> {
	const entries = await managedWorktrees();
	const targets = options.all ? entries : entries.filter(entry => entry.orphanReason !== undefined);
	// Kept because this process cannot tell whether the process their marker names runs.
	const unjudged = entries.filter(entry => entry.keptReason !== undefined && !targets.includes(entry));
	const livenessUnknown = unjudged.map(entry => ({ path: entry.path, reason: entry.keptReason }));
	const printUnjudged = () => {
		for (const entry of unjudged) {
			console.log(`${chalk.cyan("kept   ")}  ${entry.path}`);
			console.log(`          ${chalk.dim(entry.keptReason)}`);
		}
	};

	if (targets.length === 0) {
		if (options.json) {
			console.log(
				JSON.stringify({ removed: 0, kept: entries.length, ...(unjudged.length > 0 ? { livenessUnknown } : {}) }),
			);
		} else {
			printUnjudged();
			console.log(chalk.dim(options.all ? "No worktrees to remove." : "No orphaned worktrees to remove."));
		}
		return { removed: 0, failed: 0 };
	}

	if (options.dryRun) {
		const wouldRemove: string[] = [];
		const wouldKeep: { path: string; reason: string }[] = [];
		for (const target of targets) {
			// A check that cannot run keeps the entry, as it makes the removal fail.
			const reason = await target
				.refusalNow?.()
				.catch((err: unknown) => `it cannot be checked: ${err instanceof Error ? err.message : String(err)}`);
			if (reason === undefined) wouldRemove.push(target.path);
			else wouldKeep.push({ path: target.path, reason });
		}
		if (options.json) {
			console.log(
				JSON.stringify(
					{
						wouldRemove,
						...(wouldKeep.length > 0 ? { wouldKeep } : {}),
						...(unjudged.length > 0 ? { livenessUnknown } : {}),
					},
					null,
					2,
				),
			);
		} else {
			for (const target of wouldRemove) {
				console.log(`${chalk.yellow("would remove")}  ${target}`);
			}
			for (const kept of wouldKeep) {
				console.log(`${chalk.cyan("would keep  ")}  ${kept.path}`);
				console.log(`          ${chalk.dim(kept.reason)}`);
			}
			printUnjudged();
			console.log(
				chalk.dim(
					`\n${wouldRemove.length} dir${wouldRemove.length === 1 ? "" : "s"} would be removed${wouldKeep.length > 0 ? ` · ${wouldKeep.length} kept` : ""}.`,
				),
			);
		}
		return { removed: 0, failed: 0 };
	}

	const results: { path: string; ok: boolean; error?: string }[] = [];
	for (const target of targets) {
		try {
			await target.remove();
			results.push({ path: target.path, ok: true });
		} catch (err) {
			results.push({ path: target.path, ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	}

	const succeeded = results.filter(r => r.ok).length;
	const failed = results.length - succeeded;

	if (options.json) {
		console.log(
			JSON.stringify(
				{ removed: succeeded, failed, results, ...(unjudged.length > 0 ? { livenessUnknown } : {}) },
				null,
				2,
			),
		);
		return { removed: succeeded, failed };
	}

	for (const result of results) {
		if (result.ok) {
			console.log(`${chalk.green("removed")}  ${result.path}`);
		} else {
			console.log(`${chalk.red("failed ")}  ${result.path}`);
			if (result.error) console.log(`          ${chalk.dim(result.error)}`);
		}
	}
	printUnjudged();
	console.log(chalk.dim(`\n${succeeded} removed${failed > 0 ? ` · ${chalk.red(`${failed} failed`)}` : ""}`));
	return { removed: succeeded, failed };
}

function formatEntryDetail(entry: ManagedWorktree): string {
	const parts: string[] = [];
	if (entry.kind === "pr-checkout") {
		const repo = entry.parentRepo ? path.basename(entry.parentRepo) : "unknown repo";
		const branch = entry.branch ?? "unknown branch";
		parts.push(`${repo} · ${branch}`);
	} else if (entry.kind === "ovnfs") {
		parts.push(`ovnfs · ${entry.parentRepo ?? "unknown source"}${entry.branch ? ` · ${entry.branch}` : ""}`);
	} else if (entry.kind === "task-isolation") {
		parts.push("task-isolation sandbox");
	} else if (entry.kind === "empty") {
		parts.push("legacy project shell");
	} else {
		parts.push("unrecognized contents");
	}
	if (entry.orphanReason) parts.push(entry.orphanReason);
	if (entry.keptReason) parts.push(entry.keptReason);
	return parts.join(" — ");
}
