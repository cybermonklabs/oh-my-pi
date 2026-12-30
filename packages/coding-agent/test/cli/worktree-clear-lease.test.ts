import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import * as ownership from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { ISOLATION_OWNER_FILE, writeIsolationOwner } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import { markerText } from "../helpers/isolation-marker";
import { holdSlotLeaseElsewhere } from "../helpers/slot-lease";

/** The pid of a process that has exited: a marker naming it names a run that is gone. */
async function gonePid(): Promise<number> {
	const gone = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
	await gone.exited;
	return gone.pid;
}

describe.skipIf(process.platform === "win32")("omp worktree clear takes a slot's lease by its name", () => {
	let base: string;
	let savedEnv: string | undefined;
	const printed: string[] = [];

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-clear-lease-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(base);
		printed.length = 0;
		vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
			printed.push(String(line));
		});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(base, { recursive: true, force: true });
	});

	async function present(p: string): Promise<boolean> {
		return fs.stat(p).then(
			() => true,
			() => false,
		);
	}

	/** The error `clear --json` reported for `dir`. */
	function errorOf(dir: string): string | undefined {
		const report = JSON.parse(printed.at(-1) ?? "{}") as { results?: { path: string; error?: string }[] };
		return report.results?.find(entry => entry.path === dir)?.error;
	}

	// If this regresses, a slot-named dir that holds a file and no marker is removed while a run holds its lease.
	it("refuses a stray slot (a file, no marker, no m) whose lease another process holds; its file stays", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "stray-held");
		const notes = path.join(slot, "notes.txt");
		await fs.mkdir(slot, { recursive: true });
		await Bun.write(notes, "the holder's file\n");
		const holder = await holdSlotLeaseElsewhere(slot);
		try {
			const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
			expect({ cleared, notes: await Bun.file(notes).exists(), error: errorOf(slot) }).toEqual({
				cleared: { removed: 0, failed: 1 },
				notes: true,
				error: `a run holds the lease of the slot ${slot} (the slot names no run yet); its workspace stays as it is`,
			});
		} finally {
			await holder.release();
		}
	});

	// If this regresses, `--all` removes an empty slot while a run holds its lease.
	it("refuses with --all an empty slot whose lease another process holds", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "empty-held-all");
		await fs.mkdir(slot, { recursive: true });
		const holder = await holdSlotLeaseElsewhere(slot);
		try {
			const cleared = await clearWorktrees({ all: true, dryRun: false, json: true });
			expect({ cleared, slot: await present(slot), error: errorOf(slot) }).toEqual({
				cleared: { removed: 0, failed: 1 },
				slot: true,
				error: `a run holds the lease of the slot ${slot} (the slot names no run yet); its workspace stays as it is`,
			});
		} finally {
			await holder.release();
		}
	});

	// If this regresses, a dir named as a slot that holds a `.git` file is scanned as a PR checkout and removed while a
	// run holds the slot's lease.
	it("refuses a slot-named dir holding a stale .git file whose lease another process holds; its file stays", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "gitfile-held");
		const notes = path.join(slot, "notes.txt");
		await fs.mkdir(slot, { recursive: true });
		await Bun.write(path.join(slot, ".git"), `gitdir: ${path.join(base, "gone", ".git", "worktrees", "x")}\n`);
		await Bun.write(notes, "the holder's file\n");
		const holder = await holdSlotLeaseElsewhere(slot);
		try {
			const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
			expect({ cleared, notes: await Bun.file(notes).exists(), error: errorOf(slot) }).toEqual({
				cleared: { removed: 0, failed: 1 },
				notes: true,
				error: `a run holds the lease of the slot ${slot} (the slot names no run yet); its workspace stays as it is`,
			});
		} finally {
			await holder.release();
		}
	});

	it("removes a slot-named dir holding a stale .git file that nobody holds, and leaves no lock file", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "gitfile-free");
		await fs.mkdir(slot, { recursive: true });
		await Bun.write(path.join(slot, ".git"), `gitdir: ${path.join(base, "gone", ".git", "worktrees", "x")}\n`);
		await Bun.write(path.join(slot, "notes.txt"), "left over\n");
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect({ cleared, slot: await present(slot), lockFile: await present(`${slot}.lock`) }).toEqual({
			cleared: { removed: 1, failed: 0 },
			slot: false,
			lockFile: false,
		});
	});

	it("removes a stray slot nobody holds, and leaves no lock file", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "stray-free");
		await fs.mkdir(slot, { recursive: true });
		await Bun.write(path.join(slot, "notes.txt"), "left over\n");
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect({ cleared, slot: await present(slot), lockFile: await present(`${slot}.lock`) }).toEqual({
			cleared: { removed: 1, failed: 0 },
			slot: false,
			lockFile: false,
		});
	});

	it("removes a stray dir that is not named as a slot, and makes no lock file", async () => {
		const dir = path.join(base, "legacy-proj");
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(path.join(dir, "notes.txt"), "left over\n");
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect({ cleared, dir: await present(dir), lockFile: await present(`${dir}.lock`) }).toEqual({
			cleared: { removed: 1, failed: 0 },
			dir: false,
			lockFile: false,
		});
	});

	it("keeps a sandbox slot whose marker names this live process", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "live-marker");
		await fs.mkdir(path.join(slot, "m"), { recursive: true });
		await Bun.write(path.join(slot, "m", "work.txt"), "uncaptured\n");
		await writeIsolationOwner(slot, "live-marker");
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect({ cleared, work: await Bun.file(path.join(slot, "m", "work.txt")).exists() }).toEqual({
			cleared: { removed: 0, failed: 0 },
			work: true,
		});
	});

	// If this regresses, a process that takes no lease and writes its marker after the last liveness read `clear`
	// makes under the slot's lease loses what it wrote.
	it("keeps a slot whose lease-less marker is written after the liveness read under the lease", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "after-last-read");
		const fresh = path.join(slot, "m", "fresh.txt");
		await fs.mkdir(path.join(slot, "m"), { recursive: true });
		await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await gonePid(), id: "after" }));
		// The scan reads the marker's liveness once, then `clear` once more under the slot's lease.
		const underLease = 2;
		const live = ownership.hasLiveIsolationOwner;
		let calls = 0;
		vi.spyOn(ownership, "hasLiveIsolationOwner").mockImplementation(async dir => {
			const owned = await live(dir);
			if (dir === slot && ++calls === underLease) {
				await writeIsolationOwner(slot, "after");
				await Bun.write(fresh, "written after the last liveness read\n");
			}
			return owned;
		});
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		if (calls !== underLease) throw new Error(`UNKNOWN: ${calls} liveness reads of the slot, expected ${underLease}`);
		expect({ cleared, fresh: await Bun.file(fresh).exists(), error: errorOf(slot) }).toEqual({
			cleared: { removed: 0, failed: 1 },
			fresh: true,
			error: expect.stringContaining(
				`the marker of the slot ${slot} changed after this command took the slot's lease`,
			),
		});
	});

	// If this regresses, a marker that changes after `clear` judged it under the slot's lease is not read again, and
	// the slot goes with what the writer put there; the control, an unchanged marker of a gone run, still goes.
	it.each([
		{ changes: true, id: "marker-changes" },
		{ changes: false, id: "marker-stays" },
	])("reads the marker again before it removes the slot (marker changes: $changes)", async ({ changes, id }) => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), id);
		const work = path.join(slot, "m", "work.txt");
		await fs.mkdir(path.dirname(work), { recursive: true });
		await Bun.write(work, "work in the slot\n");
		await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await gonePid(), id }));
		let judged = 0;
		vi.spyOn(ownership.slotTestHooks, "afterSlotSnapshot").mockImplementation(async dir => {
			if (dir !== slot) return;
			judged++;
			// Another run that is gone too: only the second read can tell the marker changed.
			if (changes) {
				const later = { pid: await gonePid(), id, launch: "a later run" };
				await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText(later));
			}
		});
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		if (judged !== 1) throw new Error(`UNKNOWN: clear judged the marker under the slot's lease ${judged} times`);
		expect({ cleared, work: await Bun.file(work).exists() }).toEqual(
			changes
				? { cleared: { removed: 0, failed: 1 }, work: true }
				: { cleared: { removed: 1, failed: 0 }, work: false },
		);
	});
});
