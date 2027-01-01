import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GitTuiHost } from "@oh-my-pi/pi-coding-agent/cli/git-tui/model/git-tui";
import type { FileContents, GitTuiModel } from "@oh-my-pi/pi-coding-agent/cli/git-tui/model/state";
import { GitModel } from "@oh-my-pi/pi-coding-agent/cli/git-tui/state";
import { GitAppModel } from "@oh-my-pi/pi-coding-agent/ui/apps/git/app-model";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const gitInitHelp = await $`git init -h`.quiet().nothrow().text();
const supportsReftable = gitInitHelp.includes("--ref-format");

/**
 * A `git` for the front of a child's `PATH`. Before a command with an argument in `$OMP_VCS_SLOW_GIT_ARGS`,
 * it sleeps past the render deadline (5 seconds), as git can on a loaded host. Then it runs the first program
 * named `git` on `$OMP_VCS_SLOW_GIT_PATH`. It is one process, so a kill at a deadline leaves nothing behind.
 */
const SLOW_GIT = `#!/usr/bin/env perl
use strict;
use warnings;

my %slow = map { $_ => 1 } split ' ', ($ENV{OMP_VCS_SLOW_GIT_ARGS} // '');
select(undef, undef, undef, $ENV{OMP_VCS_SLOW_GIT_SECONDS}) if grep { $slow{$_} } @ARGV;
for my $dir (split /:/, $ENV{OMP_VCS_SLOW_GIT_PATH}, -1) {
	my $git = ($dir eq '' ? '.' : $dir) . '/git';
	exec { $git } 'git', @ARGV if -f $git && -x _;
}
die "slow git: no git on $ENV{OMP_VCS_SLOW_GIT_PATH}\\n";
`;

const temps: string[] = [];

afterAll(async () => {
	for (const dir of temps) await removeWithRetries(dir).catch(() => {});
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

/** `git init` a reftable repository in `dir`, with an identity and hooks of its own. */
async function initReftable(dir: string): Promise<void> {
	await $`git init -q --ref-format=reftable --initial-branch=main`.cwd(dir).quiet();
	await $`git config user.name Test`.cwd(dir).quiet();
	await $`git config user.email test@example.com`.cwd(dir).quiet();
	await $`git config core.autocrlf false`.cwd(dir).quiet();
	// A global `core.hooksPath` must not run the developer's hooks on these commits.
	await $`git config core.hooksPath .git/hooks`.cwd(dir).quiet();
}

/** A reftable repository on `main` with `a` at `one` in HEAD and `one two` in the worktree. */
async function reftableRepo(): Promise<{ root: string; head: string }> {
	const root = await tempDir("omp-slow-git-repo-");
	await initReftable(root);
	await Bun.write(path.join(root, "a"), "one\n");
	await $`git add a`.cwd(root).quiet();
	await $`git commit -qm base`.cwd(root).quiet();
	await Bun.write(path.join(root, "a"), "one\ntwo\n");
	return { root, head: (await $`git rev-parse HEAD`.cwd(root).quiet().text()).trim() };
}

/** What the fixture printed for `scenario` with git slow for `slowArgs`. */
async function runSlow(scenario: string, root: string, slowArgs: string): Promise<unknown> {
	const bin = await tempDir("omp-slow-git-bin-");
	await Bun.write(path.join(bin, "git"), SLOW_GIT);
	await fs.chmod(path.join(bin, "git"), 0o755);
	const inherited = process.env.PATH ?? "";
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "fixtures", "slow-git-commands.ts"), scenario, root],
		{
			cwd: root,
			env: {
				...process.env,
				PATH: `${bin}${path.delimiter}${inherited}`,
				OMP_VCS_SLOW_GIT_PATH: inherited,
				OMP_VCS_SLOW_GIT_ARGS: slowArgs,
				OMP_VCS_SLOW_GIT_SECONDS: "6",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.trim().split("\n").at(-1) ?? "";
	if (code !== 0 || !line.startsWith("{")) throw new Error(`fixture ${scenario} exited ${code}: ${stdout}${stderr}`);
	const printed: unknown = JSON.parse(line);
	return printed;
}

const SLOW = 300_000;

// Commands the user waits on read a reftable repository through git. On a loaded host such a read can take
// longer than the render deadline; each command must wait for it instead of failing or answering wrongly.
describe.skipIf(!supportsReftable || process.platform === "win32")(
	"git reads of commands outlast the render deadline",
	() => {
		it(
			"publishes the selection, reading HEAD, the operation and the commit slowly",
			async () => {
				const { root, head } = await reftableRepo();
				const out = await runSlow("publish", root, "symbolic-ref ls-files show");
				expect(out).toMatchObject({ result: { subject: "selected", paths: ["a"] } });
				expect(await $`git show HEAD:a`.cwd(root).quiet().text()).toBe("one\ntwo\n");
				expect((await $`git rev-parse HEAD^`.cwd(root).quiet().text()).trim()).toBe(head);
			},
			SLOW,
		);

		it(
			"publishes a submodule's new commit, reading the submodule's HEAD slowly",
			async () => {
				const { root } = await reftableRepo();
				const sub = path.join(root, "sub");
				await fs.mkdir(sub);
				await initReftable(sub);
				await $`git commit -q --allow-empty -m first`.cwd(sub).quiet();
				await $`git -c advice.addEmbeddedRepo=false add sub`.cwd(root).quiet();
				await $`git commit -qm with-sub`.cwd(root).quiet();
				await $`git commit -q --allow-empty -m second`.cwd(sub).quiet();
				const moved = (await $`git rev-parse HEAD`.cwd(sub).quiet().text()).trim();
				const out = await runSlow("submodule", root, "symbolic-ref");
				expect(out).toMatchObject({ result: { subject: "selected", paths: ["sub"] } });
				expect((await $`git rev-parse HEAD:sub`.cwd(root).quiet().text()).trim()).toBe(moved);
			},
			SLOW,
		);

		it(
			"reads git://diff and lists git://show/HEAD: from a HEAD read slower than a render may wait",
			async () => {
				const { root } = await reftableRepo();
				const out = await runSlow("diff", root, "symbolic-ref");
				// The control: the same read gives up on a handle made for a render.
				expect(out).toMatchObject({
					result: { render: "CliTimeout", content: expect.stringContaining("+two"), tree: ["a"] },
				});
			},
			SLOW,
		);

		it(
			"resolves the scan's revisions and files when git is slow",
			async () => {
				const { root, head } = await reftableRepo();
				const out = await runSlow("security", root, "symbolic-ref rev-parse ls-files");
				expect(out).toEqual({ result: { head, main: head, files: ["a"] } });
			},
			SLOW,
		);

		it(
			"finds the origin of a cloud import when reading it is slow",
			async () => {
				const { root } = await reftableRepo();
				await $`git remote add origin https://example.test/repository`.cwd(root).quiet();
				const out = await runSlow("cloud", root, "remote");
				expect(out).toEqual({ result: "origin verified" });
			},
			SLOW,
		);

		it(
			"lists the branches and compares a review against the current branch when git is slow",
			async () => {
				const { root } = await reftableRepo();
				await $`git commit -qam on-main`.cwd(root).quiet();
				await $`git checkout -qb feature`.cwd(root).quiet();
				await Bun.write(path.join(root, "b"), "feature\n");
				await $`git add b`.cwd(root).quiet();
				await $`git commit -qm on-feature`.cwd(root).quiet();
				const out = await runSlow("review", root, "symbolic-ref branch");
				expect(out).toEqual({
					result: { mode: "Reviewing changes between `main` and `feature` (PR-style)", notes: [] },
				});
			},
			SLOW,
		);
	},
);

describe("GitModel.refresh", () => {
	it("joins a refresh that is still running instead of starting another read", async () => {
		const root = await tempDir("omp-git-model-");
		await $`git init -q --initial-branch=main`.cwd(root).quiet();
		await Bun.write(path.join(root, "a"), "one\n");
		const model = new GitModel(root);
		const first = model.refresh();
		expect(model.refresh()).toBe(first);
		expect(await first).toBe(true);
		const next = model.refresh();
		expect(next).not.toBe(first);
		expect(await next).toBe(false);
	});
});

/** Let pending promise chains run to their next macrotask. */
async function settle(): Promise<void> {
	for (let i = 0; i < 8; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/**
 * A git app over a repository model whose reads wait until the test settles them, and which, as
 * `GitModel.refresh`, lets a call made while a read runs join that read. `shown` counts the loads of the shown
 * file, `details` the loads of the deferred details: each update of the sidebar after a read does one of each.
 */
function appWithHeldReads() {
	const reads: PromiseWithResolvers<boolean>[] = [];
	let reading: Promise<boolean> | null = null;
	const counts = { shown: 0, details: 0 };
	const model: GitTuiModel = {
		cwd: "/repo",
		branch: "main",
		clean: false,
		unstaged: [{ path: "a", kind: "modified", area: "unstaged" }],
		staged: [],
		headCommit: null,
		refresh: () => {
			if (!reading) {
				const read = Promise.withResolvers<boolean>();
				reads.push(read);
				reading = read.promise.finally(() => {
					reading = null;
				});
			}
			return reading;
		},
		loadChangeStats: async () => {
			counts.details++;
			return false;
		},
		loadHeadFiles: async () => false,
		streamContents: () => {
			counts.shown++;
			// The shown file never loads: the test counts loads, and none ends.
			return Promise.withResolvers<FileContents>().promise;
		},
		stage: async () => {},
		unstage: async () => {},
		discard: async () => {},
		commit: async () => {},
		applyPatch: async () => {},
	};
	const host: GitTuiHost = {
		model,
		createAvatarSource: () => ({ get: () => null }),
		aiStage: async () => {
			throw new Error("unexpected AI stage");
		},
		generateCommitMessage: async () => {
			throw new Error("unexpected commit generation");
		},
	};
	return { app: new GitAppModel(host, { columns: () => 120 }), reads, counts };
}

describe("GitAppModel.refresh", () => {
	it("updates the sidebar once for timer ticks that overlap one read", async () => {
		const { app, reads, counts } = appWithHeldReads();
		const changed = [app.refresh(false), app.refresh(false), app.refresh(false), app.refresh(false)];
		expect(reads).toHaveLength(1);
		reads[0]!.resolve(true);
		await Promise.all(changed);
		expect(counts).toEqual({ shown: 1, details: 1 });
		const unchanged = [app.refresh(false), app.refresh(false), app.refresh(false), app.refresh(false)];
		expect(reads).toHaveLength(2);
		reads[1]!.resolve(false);
		await Promise.all(unchanged);
		expect(counts).toEqual({ shown: 1, details: 1 });
		app.dispose();
	});

	it("reads again after the running read for a forced refresh", async () => {
		const { app, reads, counts } = appWithHeldReads();
		void app.refresh(false);
		const forced = app.refresh(true);
		expect(reads).toHaveLength(1);
		reads[0]!.resolve(false);
		await settle();
		// The read that ran began before the forced call, so it cannot answer it.
		expect(reads).toHaveLength(2);
		expect(counts).toEqual({ shown: 0, details: 0 });
		reads[1]!.resolve(false);
		await forced;
		expect(counts).toEqual({ shown: 1, details: 1 });
		app.dispose();
	});
});
