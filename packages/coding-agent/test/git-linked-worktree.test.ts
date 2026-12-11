import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";

function linkWorktree(project: string, worktreeRoot: string): void {
	const commonDir = path.join(project, ".git");
	const gitDir = path.join(commonDir, "worktrees", path.basename(worktreeRoot));
	fs.mkdirSync(gitDir, { recursive: true });
	fs.mkdirSync(worktreeRoot, { recursive: true });
	fs.writeFileSync(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
	fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/feature\n", "utf8");
	fs.writeFileSync(path.join(gitDir, "commondir"), `${path.relative(gitDir, commonDir)}\n`, "utf8");
	fs.writeFileSync(path.join(worktreeRoot, ".git"), `gitdir: ${path.relative(worktreeRoot, gitDir)}\n`, "utf8");
}

it("resolves a linked checkout from its root or a child without treating the primary as linked", () => {
	using dir = TempDir.createSync("@omp-linked-worktree-");
	const root = fs.realpathSync.native(dir.path());
	const primaryRoot = path.join(root, "pi");
	const linked = path.join(root, ".tree", "pi", "xx");
	const child = path.join(linked, "packages", "foo");
	linkWorktree(primaryRoot, linked);
	fs.mkdirSync(child, { recursive: true });

	for (const cwd of [linked, child]) {
		expect(vcs.git(cwd)?.linkedWorktree()).toEqual({ root: linked, primaryRoot });
	}
	expect(vcs.git(primaryRoot)?.linkedWorktree()).toBeNull();
	expect(vcs.git(root)?.linkedWorktree() ?? null).toBeNull();
});

// Builds the on-disk shape of a linked worktree created *from within a
// checked-out submodule*: the submodule's own git dir lives at
// `<super>/.git/modules/<name>` (not `<checkout>/.git`) and points back at
// its checkout via `core.worktree` in its `config` file — the same
// indirection `git init --separate-git-dir` uses. A worktree of that
// submodule therefore has a common dir whose basename is the submodule
// name, not `.git`, and whose `core.worktree` (in the common dir's config)
// must be followed to reach the submodule checkout.
function linkSubmoduleWorktree(superRoot: string, submoduleCheckout: string, worktreeRoot: string): void {
	const commonDir = path.join(superRoot, ".git", "modules", path.basename(submoduleCheckout));
	fs.mkdirSync(commonDir, { recursive: true });
	fs.mkdirSync(submoduleCheckout, { recursive: true });
	fs.writeFileSync(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
	fs.writeFileSync(
		path.join(commonDir, "config"),
		`[core]\n\tworktree = ${path.relative(commonDir, submoduleCheckout)}\n`,
		"utf8",
	);
	fs.writeFileSync(
		path.join(submoduleCheckout, ".git"),
		`gitdir: ${path.relative(submoduleCheckout, commonDir)}\n`,
		"utf8",
	);

	const gitDir = path.join(commonDir, "worktrees", path.basename(worktreeRoot));
	fs.mkdirSync(gitDir, { recursive: true });
	fs.mkdirSync(worktreeRoot, { recursive: true });
	fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/feature\n", "utf8");
	fs.writeFileSync(path.join(gitDir, "commondir"), `${path.relative(gitDir, commonDir)}\n`, "utf8");
	fs.writeFileSync(path.join(worktreeRoot, ".git"), `gitdir: ${path.relative(worktreeRoot, gitDir)}\n`, "utf8");
}

// Builds the on-disk shape of a `git init --separate-git-dir=<commonDir>
// <primaryRoot>` checkout plus a `git worktree add` linked worktree of it.
// Unlike a submodule, `--separate-git-dir` alone writes no `core.worktree`
// into the relocated common dir's config (verified against real git 2.43),
// so neither the direct checkout nor its linked worktree can recover the
// checkout's actual path from the common dir's config alone.
function linkSeparateGitDirWorktree(primaryRoot: string, commonDir: string, worktreeRoot: string): void {
	fs.mkdirSync(commonDir, { recursive: true });
	fs.mkdirSync(primaryRoot, { recursive: true });
	fs.writeFileSync(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
	fs.writeFileSync(path.join(commonDir, "config"), "[core]\n\tbare = false\n", "utf8");
	fs.writeFileSync(path.join(primaryRoot, ".git"), `gitdir: ${path.relative(primaryRoot, commonDir)}\n`, "utf8");

	const gitDir = path.join(commonDir, "worktrees", path.basename(worktreeRoot));
	fs.mkdirSync(gitDir, { recursive: true });
	fs.mkdirSync(worktreeRoot, { recursive: true });
	fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/feature\n", "utf8");
	fs.writeFileSync(path.join(gitDir, "commondir"), `${path.relative(gitDir, commonDir)}\n`, "utf8");
	fs.writeFileSync(path.join(worktreeRoot, ".git"), `gitdir: ${path.relative(worktreeRoot, gitDir)}\n`, "utf8");
}

it("resolves a worktree of a submodule to the submodule's own checkout, not the internal .git/modules store", () => {
	using dir = TempDir.createSync("@omp-submodule-worktree-");
	const tempRoot = fs.realpathSync.native(dir.path());
	const superRoot = path.join(tempRoot, "super");
	const submoduleCheckout = path.join(superRoot, "sub");
	const worktreeRoot = path.join(tempRoot, ".tree", "sub", "xx");
	linkSubmoduleWorktree(superRoot, submoduleCheckout, worktreeRoot);

	expect(vcs.git(worktreeRoot)?.primaryRoot()).toBe(submoduleCheckout);
	expect(vcs.git(submoduleCheckout)?.primaryRoot()).toBe(submoduleCheckout);
});

it("resolves a worktree of a --separate-git-dir checkout to the same primary root as direct access", () => {
	using dir = TempDir.createSync("@omp-separate-worktree-");
	const tempRoot = fs.realpathSync.native(dir.path());
	const primaryRoot = path.join(tempRoot, "sep-main");
	const commonDir = path.join(tempRoot, "sep-gitdir");
	const worktreeRoot = path.join(tempRoot, ".tree", "sep", "xx");
	linkSeparateGitDirWorktree(primaryRoot, commonDir, worktreeRoot);

	expect(vcs.git(worktreeRoot)?.primaryRoot()).toBe(vcs.git(primaryRoot)?.primaryRoot());
});
