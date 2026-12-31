/**
 * `omp worktree clear` and work that a run or a person still has: a slot a run holds the lease of (`--all` too, and
 * whatever the slot holds), a slot an older build's run opens in after the scan, a slot whose marker names a process
 * this process cannot judge, a live registered PR checkout with uncommitted changes under `--all` (also a file written
 * after the check), and what `--dry-run` lists as kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
// A namespace import: `slotTestHooks` is new, and a file run on an older tree must still load to report its rows.
import * as ownership from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import { deadPid, liveProcess, markerText, ownPidNamespace } from "../helpers/isolation-marker";
import { holdSlotLeaseElsewhere } from "../helpers/slot-lease";

const { ISOLATION_OWNER_FILE } = ownership;

const WORK = "uncaptured work";
const linux = process.platform === "linux";

function git(repo: string, ...args: string[]): string {
	const r = Bun.spawnSync([
		"git",
		"-C",
		repo,
		"-c",
		"user.name=clear",
		"-c",
		"user.email=clear@example.invalid",
		...args,
	]);
	if (r.exitCode !== 0) throw new Error(`fixture git ${args.join(" ")} failed: ${r.stderr.toString()}`);
	return r.stdout.toString();
}

describe("worktree clear and a slot's lease", () => {
	let root: string;
	let wt: string;
	let repo: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-lease-"));
		wt = path.join(root, "wt");
		repo = path.join(root, "repo");
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(wt);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const init = Bun.spawnSync(["git", "init", "-q", repo]);
		if (init.exitCode !== 0) throw new Error(`fixture git init failed: ${init.stderr.toString()}`);
		git(repo, "commit", "-q", "--allow-empty", "-m", "fixture");
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** A run's slot with work in its `m` and a marker that names a process of this namespace that is gone. */
	async function deadMarkedSlot(id: string): Promise<{ slot: string; file: string }> {
		const slot = taskIsolationBaseDir(repo, id);
		const file = path.join(slot, "m", "work.txt");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, WORK);
		await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id }));
		return { slot, file };
	}

	const readOrNull = (file: string) =>
		Bun.file(file)
			.text()
			.catch(() => null);

	it("clear --all keeps a slot a run holds the lease of, and says so", async () => {
		const { slot, file } = await deadMarkedSlot("leased-all");
		const lease = await holdSlotLeaseElsewhere(slot);
		try {
			const result = await clearWorktrees({ all: true, dryRun: false, json: true });
			expect({ result, workText: await readOrNull(file) }).toEqual({
				result: { removed: 0, failed: 1 },
				workText: WORK,
			});
		} finally {
			await lease.release();
		}
	});

	it("clear keeps a slot a run holds the lease of, whose marker names a process that is gone", async () => {
		const { slot, file } = await deadMarkedSlot("leased-default");
		const lease = await holdSlotLeaseElsewhere(slot);
		try {
			const result = await clearWorktrees({ all: false, dryRun: false, json: true });
			expect({ result, workText: await readOrNull(file) }).toEqual({
				result: { removed: 0, failed: 0 },
				workText: WORK,
			});
		} finally {
			await lease.release();
		}
	});

	it("clear --all keeps a registered checkout inside a slot a run holds the lease of (no marker, no m yet)", async () => {
		const slot = taskIsolationBaseDir(repo, "leased-nested");
		const checkout = path.join(slot, "checkout");
		await fs.mkdir(slot, { recursive: true });
		git(repo, "worktree", "add", "-q", "--detach", checkout);
		const file = path.join(checkout, "work.txt");
		await fs.writeFile(file, WORK);
		const lease = await holdSlotLeaseElsewhere(slot);
		try {
			await clearWorktrees({ all: true, dryRun: false, json: true });
			expect({
				workText: await readOrNull(file),
				registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
			}).toEqual({ workText: WORK, registered: true });
		} finally {
			await lease.release();
		}
	});

	it.skipIf(!linux)(
		"clear keeps a slot whose marker names a process of another PID namespace, and says why",
		async () => {
			const slot = taskIsolationBaseDir(repo, "foreign");
			const file = path.join(slot, "m", "work.txt");
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, WORK);
			const own = await ownPidNamespace();
			if (own === undefined) throw new Error("UNKNOWN: this process cannot read /proc/self/ns/pid");
			await Bun.write(
				path.join(slot, ISOLATION_OWNER_FILE),
				JSON.stringify({ pid: await deadPid(), id: "foreign", pidNamespace: own + 1 }),
			);
			const printed: string[] = [];
			vi.spyOn(console, "log").mockImplementation((line: unknown) => {
				printed.push(String(line));
			});
			const result = await clearWorktrees({ all: false, dryRun: false, json: true });
			const json = JSON.parse(printed.join("\n")) as { livenessUnknown?: { path: string; reason: string }[] };
			expect({
				result,
				workText: await readOrNull(file),
				kept: json.livenessUnknown?.map(entry => entry.path),
				saysAll: !!json.livenessUnknown?.[0]?.reason.includes("clear --all"),
			}).toEqual({ result: { removed: 0, failed: 0 }, workText: WORK, kept: [slot], saysAll: true });
		},
	);

	it("clear keeps a slot it scanned as empty when a run that takes no lease opens in it before the removal", async () => {
		// In name order, as clear removes them: a slot whose marker names a process that is gone, then an empty slot.
		const [dead, empty] = [taskIsolationBaseDir(repo, "stale-a"), taskIsolationBaseDir(repo, "stale-b")].sort();
		await fs.mkdir(path.join(dead, "m"), { recursive: true });
		await Bun.write(path.join(dead, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id: "dead" }));
		await fs.mkdir(empty, { recursive: true });
		const file = path.join(empty, "m", "work.txt");
		let opened = false;
		// While clear removes the first slot, an older build's run opens in the second as an older build did: it removes
		// the dir, makes it again, and writes a marker with no PID namespace and its work, with no lease.
		vi.spyOn(ownership.slotTestHooks, "afterSlotSnapshot").mockImplementation(async slot => {
			if (slot !== dead || opened) return;
			opened = true;
			await fs.rm(empty, { recursive: true, force: true });
			await fs.mkdir(path.dirname(file), { recursive: true });
			await Bun.write(path.join(empty, ISOLATION_OWNER_FILE), JSON.stringify({ pid: writer.pid, id: "older" }));
			await fs.writeFile(file, WORK);
		});
		const writer = liveProcess();
		try {
			const result = await clearWorktrees({ all: false, dryRun: false, json: true });
			expect({ opened, result, workText: await readOrNull(file) }).toEqual({
				opened: true,
				result: { removed: 1, failed: 1 },
				workText: WORK,
			});
		} finally {
			writer.stdin.end();
			await writer.exited;
		}
	});

	it("clear --all --dry-run lists a slot a run holds the lease of and a dirty live PR checkout as kept", async () => {
		const { slot, file } = await deadMarkedSlot("dry-held");
		const dirty = path.join(wt, "pr-dirty");
		git(repo, "worktree", "add", "-q", "--detach", dirty);
		await fs.writeFile(path.join(dirty, "uncommitted.txt"), WORK);
		const clean = path.join(wt, "pr-clean");
		git(repo, "worktree", "add", "-q", "--detach", clean);
		const printed: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line: unknown) => {
			printed.push(String(line));
		});
		const lease = await holdSlotLeaseElsewhere(slot);
		try {
			const result = await clearWorktrees({ all: true, dryRun: true, json: true });
			const json = JSON.parse(printed.join("\n")) as {
				wouldRemove?: string[];
				wouldKeep?: { path: string; reason: string }[];
			};
			expect({
				result,
				wouldRemove: json.wouldRemove,
				wouldKeep: json.wouldKeep?.map(entry => entry.path).sort(),
				workText: await readOrNull(file),
			}).toEqual({
				result: { removed: 0, failed: 0 },
				wouldRemove: [clean],
				wouldKeep: [dirty, slot].sort(),
				workText: WORK,
			});
		} finally {
			await lease.release();
		}
	});

	it("control: clear removes a slot whose marker names a process of this namespace that is gone, and its lock file", async () => {
		const { slot } = await deadMarkedSlot("dead");
		const result = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect({
			result,
			slot: await fs.stat(slot).then(
				() => "kept",
				() => "gone",
			),
			lockFile: await Bun.file(`${slot}.lock`).exists(),
		}).toEqual({ result: { removed: 1, failed: 0 }, slot: "gone", lockFile: false });
	});
});

describe("worktree clear --all and a live PR checkout", () => {
	let root: string;
	let repo: string;
	let wt: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-pr-all-"));
		repo = path.join(root, "repo");
		wt = path.join(root, "wt");
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(wt);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const init = Bun.spawnSync(["git", "init", "-q", repo]);
		if (init.exitCode !== 0) throw new Error(`fixture git init failed: ${init.stderr.toString()}`);
		git(repo, "commit", "-q", "--allow-empty", "-m", "fixture");
		await fs.mkdir(wt, { recursive: true });
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	it("clear --all keeps a live, registered PR checkout with an uncommitted file", async () => {
		const checkout = path.join(wt, "pr-dirty");
		git(repo, "worktree", "add", "-q", "--detach", checkout);
		const file = path.join(checkout, "uncommitted.txt");
		await fs.writeFile(file, WORK);
		const result = await clearWorktrees({ all: true, dryRun: false, json: true });
		expect({
			result,
			workText: await Bun.file(file)
				.text()
				.catch(() => null),
			registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
		}).toEqual({ result: { removed: 0, failed: 1 }, workText: WORK, registered: true });
	});

	it("clear --all keeps a live PR checkout in which an untracked file appears after its check for changes", async () => {
		const checkout = path.join(wt, "pr-late");
		git(repo, "worktree", "add", "-q", "--detach", checkout);
		const late = path.join(checkout, "late.txt");
		// The file appears right after the check for changes reads the checkout, or right before a removal that makes
		// none, whichever comes first.
		const repository = Object.getPrototypeOf(vcs.requireGit(repo));
		const { isDirty, worktreeRemove } = repository;
		let wrote = false;
		const writeLate = async () => {
			if (wrote) return;
			wrote = true;
			await fs.writeFile(late, WORK);
		};
		repository.isDirty = async function (this: unknown, ...args: unknown[]) {
			const dirty = await isDirty.apply(this, args);
			await writeLate();
			return dirty;
		};
		repository.worktreeRemove = async function (this: unknown, ...args: unknown[]) {
			await writeLate();
			return worktreeRemove.apply(this, args);
		};
		try {
			const result = await clearWorktrees({ all: true, dryRun: false, json: true });
			expect({
				wrote,
				result,
				lateText: await Bun.file(late)
					.text()
					.catch(() => null),
				registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
			}).toEqual({ wrote: true, result: { removed: 0, failed: 1 }, lateText: WORK, registered: true });
		} finally {
			repository.isDirty = isDirty;
			repository.worktreeRemove = worktreeRemove;
		}
	});

	/** A registered checkout of a commit with the tracked files `names` (each holds its name). */
	async function checkoutWithFiles(name: string, names: string[]): Promise<string> {
		for (const file of names) await fs.writeFile(path.join(repo, file), `${file}\n`);
		git(repo, "add", ...names);
		git(repo, "commit", "-q", "-m", "tracked files");
		const checkout = path.join(wt, name);
		git(repo, "worktree", "add", "-q", "--detach", checkout);
		return checkout;
	}

	it("clear --all keeps a live PR checkout with an edit to a file marked assume-unchanged, which git status hides", async () => {
		const checkout = await checkoutWithFiles("pr-assumed", ["config.txt"]);
		git(checkout, "update-index", "--assume-unchanged", "config.txt");
		const file = path.join(checkout, "config.txt");
		await fs.writeFile(file, WORK);
		const status = git(checkout, "status", "--porcelain");
		const result = await clearWorktrees({ all: true, dryRun: false, json: true });
		expect({
			status,
			result,
			workText: await Bun.file(file)
				.text()
				.catch(() => null),
			registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
		}).toEqual({ status: "", result: { removed: 0, failed: 1 }, workText: WORK, registered: true });
	});

	// Windows names allow no `"`, and git there checks symlinks out as plain files. `core.ignoreStat` makes git mark
	// every entry it adds assume-unchanged, also in the copy of the index that the check makes.
	for (const ignoreStat of [false, true]) {
		it.skipIf(process.platform === "win32")(
			`clear --all keeps a live PR checkout whose assume-unchanged symlink points elsewhere, at a file that holds the old target's name (core.ignoreStat ${ignoreStat})`,
			async () => {
				if (ignoreStat) git(repo, "config", "core.ignoreStat", "true");
				// The new target holds the old link's text: hashing the file the link leads to gives the old link's blob.
				await fs.writeFile(path.join(repo, "new-target"), "old-target");
				await fs.symlink("old-target", path.join(repo, "link"));
				git(repo, "add", "new-target", "link");
				git(repo, "commit", "-q", "-m", "a link");
				const checkout = path.join(wt, "pr-link");
				git(repo, "worktree", "add", "-q", "--detach", checkout);
				git(checkout, "update-index", "--assume-unchanged", "link");
				const link = path.join(checkout, "link");
				await fs.rm(link);
				await fs.symlink("new-target", link);
				const status = git(checkout, "status", "--porcelain");
				const result = await clearWorktrees({ all: true, dryRun: false, json: true });
				expect({
					status,
					result,
					target: await fs.readlink(link).catch(() => null),
					registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
				}).toEqual({ status: "", result: { removed: 0, failed: 1 }, target: "new-target", registered: true });
			},
		);
	}

	it.skipIf(process.platform === "win32")(
		"clear --all keeps a live PR checkout with an edit to an assume-unchanged file whose name is in double quotes",
		async () => {
			// git reads a quoted line of `--stdin-paths` as the unquoted name: config.txt, which is unedited.
			const quoted = '"config.txt"';
			await fs.writeFile(path.join(repo, "config.txt"), "same\n");
			await fs.writeFile(path.join(repo, quoted), "same\n");
			git(repo, "add", "config.txt", quoted);
			git(repo, "commit", "-q", "-m", "a quoted name");
			const checkout = path.join(wt, "pr-quoted");
			git(repo, "worktree", "add", "-q", "--detach", checkout);
			git(checkout, "update-index", "--assume-unchanged", quoted);
			// The same size, written at once after the checkout.
			const file = path.join(checkout, quoted);
			await fs.writeFile(file, "WORK\n");
			const status = git(checkout, "status", "--porcelain");
			const result = await clearWorktrees({ all: true, dryRun: false, json: true });
			expect({
				status,
				result,
				workText: await Bun.file(file)
					.text()
					.catch(() => null),
				registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
			}).toEqual({ status: "", result: { removed: 0, failed: 1 }, workText: "WORK\n", registered: true });
		},
	);

	it("clear --all keeps a live PR checkout with an edit to a skip-worktree file on disk", async () => {
		const checkout = await checkoutWithFiles("pr-skipped", ["sparse.txt"]);
		git(checkout, "update-index", "--skip-worktree", "sparse.txt");
		const file = path.join(checkout, "sparse.txt");
		await fs.writeFile(file, WORK);
		const status = git(checkout, "status", "--porcelain");
		const result = await clearWorktrees({ all: true, dryRun: false, json: true });
		expect({
			status,
			result,
			workText: await Bun.file(file)
				.text()
				.catch(() => null),
		}).toEqual({ status: "", result: { removed: 0, failed: 1 }, workText: WORK });
	});

	it("clear --all keeps a live PR checkout with an edit to an assume-unchanged file that keeps the file's size and time", async () => {
		// Without ctime, the stat data git holds for the file matches the edited file: only its content tells. This is
		// how an edit in the second of the checkout looks once a later write of the index has made it not racy.
		git(repo, "config", "core.trustctime", "false");
		const checkout = await checkoutWithFiles("pr-same-stat", ["config.txt"]);
		const file = path.join(checkout, "config.txt");
		const old = new Date("2001-01-01T00:00:00Z");
		await fs.utimes(file, old, old);
		git(checkout, "update-index", "-q", "--refresh");
		git(checkout, "update-index", "--assume-unchanged", "config.txt");
		const edit = "CONFIG.TXT\n"; // the size of "config.txt\n"
		await fs.writeFile(file, edit);
		await fs.utimes(file, old, old);
		const result = await clearWorktrees({ all: true, dryRun: false, json: true });
		expect({
			result,
			workText: await Bun.file(file)
				.text()
				.catch(() => null),
		}).toEqual({ result: { removed: 0, failed: 1 }, workText: edit });
	});

	it("control: clear --all removes a live PR checkout whose assume-unchanged file is unedited and whose skip-worktree file is not on disk", async () => {
		const checkout = await checkoutWithFiles("pr-flagged", ["kept.txt", "sparse.txt"]);
		git(checkout, "update-index", "--assume-unchanged", "kept.txt");
		git(checkout, "update-index", "--skip-worktree", "sparse.txt");
		await fs.rm(path.join(checkout, "sparse.txt"));
		const result = await clearWorktrees({ all: true, dryRun: false, json: true });
		expect({
			result,
			present: await fs.stat(checkout).then(
				() => true,
				() => false,
			),
		}).toEqual({ result: { removed: 1, failed: 0 }, present: false });
	});

	it("control: clear --all removes a live, registered PR checkout with no uncommitted change", async () => {
		const checkout = path.join(wt, "pr-clean");
		git(repo, "worktree", "add", "-q", "--detach", checkout);
		const result = await clearWorktrees({ all: true, dryRun: false, json: true });
		expect({
			result,
			present: await fs.stat(checkout).then(
				() => true,
				() => false,
			),
			registered: git(repo, "worktree", "list", "--porcelain").includes(checkout),
		}).toEqual({ result: { removed: 1, failed: 0 }, present: false, registered: false });
	});
});
