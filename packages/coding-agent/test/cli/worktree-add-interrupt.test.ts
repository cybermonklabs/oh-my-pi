import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
const FILES = 6000;

/** Entries below `dir`, 0 when it is missing. */
async function countEntries(dir: string): Promise<number> {
	const entries = await fs.readdir(dir, { recursive: true }).catch(() => []);
	return entries.length;
}

/** Every directory, file (bytes) and symlink (target) under `dir`, so any removal, write or new entry shows up. */
async function snapshotTree(dir: string): Promise<Record<string, string>> {
	const snapshot: Record<string, string> = {};
	for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
		const entryPath = path.join(entry.parentPath, entry.name);
		const key = path.relative(dir, entryPath);
		if (entry.isSymbolicLink()) snapshot[key] = `-> ${await fs.readlink(entryPath)}`;
		else if (entry.isFile()) snapshot[key] = await Bun.file(entryPath).text();
		else if (entry.isDirectory()) snapshot[key] = "directory";
	}
	return snapshot;
}

// POSIX only: the add is stopped with SIGKILL, and each case checks that it died of that signal.
describe.skipIf(process.platform === "win32")("omp worktree add after an add that was killed", () => {
	let root: string;
	let repo: string;
	let worktree: string;

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-kill-")));
		repo = path.join(root, "repo");
		worktree = path.join(root, "wt");
		await $`git init -q ${repo}`.quiet();
		// Enough tracked files that the add can be stopped midway, on the clone
		// path and on the ordinary checkout alike.
		for (let dir = 0; dir < FILES / 10; dir++) {
			const dirPath = path.join(repo, "files", `d${dir}`);
			await fs.mkdir(dirPath, { recursive: true });
			await Promise.all(
				Array.from({ length: 10 }, (_, file) => Bun.write(path.join(dirPath, `f${file}`), `${dir} ${file}\n`)),
			);
		}
		// No background `git gc --auto` packs the loose objects under a running add.
		await $`git -C ${repo} config gc.auto 0`.quiet();
		await $`git -C ${repo} add .`.quiet();
		await $`git -C ${repo} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit -qm probe`.quiet();
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	/** Starts an add of `worktree`, kills it once it has written into the tree, and returns the entries it left. */
	async function killAddInTree(): Promise<number> {
		const killed = Bun.spawn(["bun", cli, "worktree", "add", "--detach", worktree, "HEAD"], {
			cwd: repo,
			stdout: "ignore",
			stderr: "ignore",
		});
		// An add that finishes first fails the test: there would be nothing
		// interrupted to add again.
		let exited = false;
		killed.exited.then(() => {
			exited = true;
		});
		// Each poll awaits a directory read, which yields to the event loop;
		// the verdict counts entries, not time.
		while ((await countEntries(worktree)) < 30) {
			expect(exited).toBe(false);
		}
		killed.kill("SIGKILL");
		expect(await killed.exited).not.toBe(0);
		expect(killed.signalCode).toBe("SIGKILL");
		const partial = await countEntries(worktree);
		expect(partial).toBeGreaterThan(0);
		return partial;
	}

	it.skipIf(process.platform !== "linux")(
		"adds the same path again: the killed add's partial tree is emptied and its registration removed first",
		async () => {
			// Stopped midway; an add that wrote the whole tree first fails the
			// test, as the fixture would then be too small.
			expect(await killAddInTree()).toBeLessThan(FILES);

			const again = await $`bun ${cli} worktree add --detach ${worktree} HEAD`.cwd(repo).quiet().nothrow();
			expect(again.stderr.toString()).not.toContain("already exists");
			expect(again.exitCode).toBe(0);
			expect(await countEntries(path.join(worktree, "files"))).toBe(FILES + FILES / 10);
			const listed = (await $`git -C ${repo} worktree list --porcelain`.quiet()).stdout.toString();
			const blocks = listed.split("\n\n").filter(block => block.startsWith(`worktree ${worktree}\n`));
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).not.toContain("locked");
			const registrations = await fs.readdir(path.join(repo, ".git", "worktrees"));
			expect(registrations).toHaveLength(1);
		},
	);

	// Off Linux an add marks no tree, so a later add cannot tell the killed
	// add's directory from one made again in its place. The macOS clone path
	// copies `files/` in one call, so the tree may already be whole here.
	it.skipIf(process.platform === "linux")(
		"refuses to add the same path again and leaves the killed add's tree and registration as they were",
		async () => {
			await killAddInTree();
			const registrations = path.join(repo, ".git", "worktrees");
			const tree = await snapshotTree(worktree);
			const registration = await snapshotTree(registrations);

			const again = await $`bun ${cli} worktree add --detach ${worktree} HEAD`.cwd(repo).quiet().nothrow();
			const stderr = again.stderr.toString();
			expect(again.exitCode).not.toBe(0);
			expect(stderr).toContain("is registered by an interrupted worktree add");
			expect(stderr).toContain("cannot be told apart from one made again in its place");
			expect(await snapshotTree(worktree)).toEqual(tree);
			expect(await snapshotTree(registrations)).toEqual(registration);
		},
	);
});
