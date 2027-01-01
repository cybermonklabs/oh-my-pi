/**
 * An isolated run's start must not erase the slot of a run that still owns it. A slot is the deterministic
 * task-isolation dir of a repository and an agent id (`taskIsolationBaseDir`): a second run with that id, in this
 * process or in another one, used to remove the slot recursively before it wrote its own marker, with no owner check,
 * so the first run's workspace and its uncaptured work were gone.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import * as client from "../../src/ovnfs/client";
import * as daemon from "../../src/ovnfs/daemon";
import { OVNFS_CHECKOUT_FILE } from "../../src/ovnfs/task-record";
import { ISOLATION_OWNER_FILE } from "../../src/task/isolation-ownership";
import { ovnfsWorkspace } from "../../src/task/ovnfs";
import { cleanupIsolation, ensureIsolation, taskIsolationBaseDir } from "../../src/task/worktree";
import {
	dateBeforeBoot,
	deadPid,
	linuxStartToken,
	liveProcess,
	markerText,
	ownPidNamespace,
} from "../helpers/isolation-marker";
import { holdSlotLeaseElsewhere } from "../helpers/slot-lease";

const WORK = "uncaptured work of the run that owns the slot";
const COMMAND = "/fixture/ovnfs";
const linux = process.platform === "linux";

async function withRoot(run: (repo: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-slot-owner-"));
	const repo = path.join(root, "repo");
	const saved = process.env.OMP_WORKTREE_DIR;
	setWorktreesDir(path.join(root, "wt"));
	delete process.env.OMP_WORKTREE_DIR;
	try {
		const init = Bun.spawnSync(["git", "init", "-q", repo]);
		if (init.exitCode !== 0) throw new Error(`fixture git init failed: ${init.stderr.toString()}`);
		await run(repo);
	} finally {
		vi.restoreAllMocks();
		setWorktreesDir(undefined);
		if (saved !== undefined) process.env.OMP_WORKTREE_DIR = saved;
		await fs.rm(root, { recursive: true, force: true });
	}
}

/** The owner's uncaptured work in the slot's `m`. */
async function makeWork(slot: string): Promise<string> {
	const file = path.join(slot, "m", "owner-work.txt");
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, WORK);
	return file;
}

const readOrNull = (file: string) =>
	Bun.file(file)
		.text()
		.catch(() => null);

/**
 * A native backend whose start only makes `m`, so a run opens without copying the repository. A copy backend, not
 * rcopy: an rcopy start must leave a registered checkout behind.
 */
function mockNativeBackend() {
	const kind = natives.IsoBackendKind.LinuxReflink;
	vi.spyOn(natives, "isoResolve").mockResolvedValue({ kind, candidates: [kind], fellBack: false, reason: undefined });
	vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);
	return vi.spyOn(natives, "isoStart").mockImplementation(async (_kind, _repo, dir) => {
		await fs.mkdir(dir, { recursive: true });
	});
}

/** Open agent `id`'s native workspace; report whether it opened, what it threw, and the backend's starts. */
async function openNative(repo: string, id: string) {
	const starts = mockNativeBackend();
	try {
		const handle = await ensureIsolation(repo, id);
		return {
			opened: true,
			error: undefined,
			starts: starts.mock.calls.length,
			cleanup: () => cleanupIsolation(handle),
		};
	} catch (err) {
		return { opened: false, error: String(err), starts: starts.mock.calls.length, cleanup: async () => {} };
	}
}

describe("an isolated start and a slot another run owns", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("refuses a slot whose marker names another live process, and its work stays", async () => {
		await withRoot(async repo => {
			const id = "slot-live";
			const slot = taskIsolationBaseDir(repo, id);
			const file = await makeWork(slot);
			const owner = liveProcess();
			try {
				await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: owner.pid, id: "owner" }));
				const r = await openNative(repo, id);
				const workText = await readOrNull(file);
				await r.cleanup();
				expect({ opened: r.opened, workText, starts: r.starts, named: !!r.error?.includes(slot) }).toEqual({
					opened: false,
					workText: WORK,
					starts: 0,
					named: true,
				});
			} finally {
				owner.stdin.end();
				await owner.exited;
			}
		});
	});

	it.skipIf(!linux)(
		"refuses a slot whose marker names a process of another PID namespace, and its work stays",
		async () => {
			await withRoot(async repo => {
				const id = "slot-foreign";
				const slot = taskIsolationBaseDir(repo, id);
				const file = await makeWork(slot);
				const own = await ownPidNamespace();
				if (own === undefined) throw new Error("UNKNOWN: this process cannot read /proc/self/ns/pid");
				// The pid does not run here; in its own namespace it may.
				const marker = JSON.stringify({ pid: await deadPid(), id: "foreign", pidNamespace: own + 1 });
				await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), marker);
				const r = await openNative(repo, id);
				const workText = await readOrNull(file);
				await r.cleanup();
				expect({
					opened: r.opened,
					workText,
					starts: r.starts,
					named: !!r.error?.includes(slot) && !!r.error?.includes("clear --all"),
				}).toEqual({ opened: false, workText: WORK, starts: 0, named: true });
			});
		},
	);

	it.skipIf(!linux)(
		"refuses a slot whose older-build marker (no PID namespace) names a live pid with another start token",
		async () => {
			await withRoot(async repo => {
				const id = "slot-older-token";
				const slot = taskIsolationBaseDir(repo, id);
				const file = await makeWork(slot);
				const owner = liveProcess();
				try {
					await Bun.write(
						path.join(slot, ISOLATION_OWNER_FILE),
						JSON.stringify({ pid: owner.pid, id: "older", startToken: "not-its-token" }),
					);
					const r = await openNative(repo, id);
					const workText = await readOrNull(file);
					await r.cleanup();
					expect({
						opened: r.opened,
						workText,
						starts: r.starts,
						named: !!r.error?.includes(slot) && !!r.error?.includes("clear --all"),
					}).toEqual({ opened: false, workText: WORK, starts: 0, named: true });
				} finally {
					owner.stdin.end();
					await owner.exited;
				}
			});
		},
	);

	// The wall clock can step forward after a marker was written by more than its writer's uptime, so a marker of a
	// process that runs can carry an mtime before `btime`: its date proves nothing.
	for (const dated of ["before-boot", "now"] as const) {
		it.skipIf(!linux)(
			`refuses a slot whose older-build marker names a live pid with its true start token, dated ${dated}`,
			async () => {
				await withRoot(async repo => {
					const id = `slot-older-${dated}`;
					const slot = taskIsolationBaseDir(repo, id);
					const file = await makeWork(slot);
					const owner = liveProcess();
					try {
						const markerFile = path.join(slot, ISOLATION_OWNER_FILE);
						await Bun.write(
							markerFile,
							JSON.stringify({ pid: owner.pid, id: "older-live", startToken: await linuxStartToken(owner.pid) }),
						);
						if (dated === "before-boot") await dateBeforeBoot(markerFile);
						const r = await openNative(repo, id);
						const workText = await readOrNull(file);
						await r.cleanup();
						expect({ opened: r.opened, workText, starts: r.starts }).toEqual({
							opened: false,
							workText: WORK,
							starts: 0,
						});
					} finally {
						owner.stdin.end();
						await owner.exited;
					}
				});
			},
		);
	}

	it("refuses a slot whose lease another process holds, even when its marker names a process that is gone", async () => {
		await withRoot(async repo => {
			const id = "slot-leased";
			const slot = taskIsolationBaseDir(repo, id);
			const file = await makeWork(slot);
			await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id: "gone" }));
			const lease = await holdSlotLeaseElsewhere(slot);
			try {
				const r = await openNative(repo, id);
				const workText = await readOrNull(file);
				await r.cleanup();
				expect({ opened: r.opened, workText, starts: r.starts, named: !!r.error?.includes(slot) }).toEqual({
					opened: false,
					workText: WORK,
					starts: 0,
					named: true,
				});
			} finally {
				await lease.release();
			}
		});
	});

	it("refuses a second start of the same agent id in this process while the first's workspace is open", async () => {
		await withRoot(async repo => {
			const id = "slot-twice";
			mockNativeBackend();
			const first = await ensureIsolation(repo, id);
			try {
				const file = path.join(first.mergedDir, "first-work.txt");
				await fs.writeFile(file, WORK);
				const second = await ensureIsolation(repo, id).then(
					handle => ({ opened: true, error: undefined as string | undefined, handle }),
					(err: unknown) => ({ opened: false, error: String(err), handle: undefined }),
				);
				if (second.handle) await cleanupIsolation(second.handle);
				expect({
					opened: second.opened,
					workText: await readOrNull(file),
					named: !!second.error?.includes("in this process"),
				}).toEqual({ opened: false, workText: WORK, named: true });
			} finally {
				await cleanupIsolation(first);
			}
		});
	});

	it("control: reclaims a slot whose marker names a process of this namespace that is gone", async () => {
		await withRoot(async repo => {
			const id = "slot-dead";
			const slot = taskIsolationBaseDir(repo, id);
			const file = await makeWork(slot);
			await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id: "dead" }));
			const r = await openNative(repo, id);
			const workText = await readOrNull(file);
			await r.cleanup();
			expect({ opened: r.opened, error: r.error, workText, starts: r.starts }).toEqual({
				opened: true,
				error: undefined,
				workText: null,
				starts: 1,
			});
		});
	});

	it("control: a run's cleanup gives the slot back, so the next run with its id opens", async () => {
		await withRoot(async repo => {
			const id = "slot-again";
			const slot = taskIsolationBaseDir(repo, id);
			const first = await openNative(repo, id);
			await first.cleanup();
			const lockFileAfterCleanup = await Bun.file(`${slot}.lock`).exists();
			const second = await openNative(repo, id);
			await second.cleanup();
			expect({ first: first.opened, lockFileAfterCleanup, second: second.opened, error: second.error }).toEqual({
				first: true,
				lockFileAfterCleanup: false,
				second: true,
				error: undefined,
			});
		});
	});
});

describe("an ovnfs start and a slot another run owns", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** A daemon that records each request; `new` opens the named checkout. */
	function mockDaemon(ops: string[]) {
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: "/fixture/ovnfs.sock" });
		vi.spyOn(client, "callSocket").mockImplementation(async <T>(_s: string, op: string, args: object): Promise<T> => {
			const record = args as { checkout?: unknown; name?: unknown };
			ops.push(`${op} ${String(record.checkout ?? record.name ?? "")}`);
			if (op === "rm") return {} as T;
			if (op === "new") return { checkout: { name: record.name, path: `/fixture/mount/${record.name}` } } as T;
			throw new Error(`unexpected fixture request ${op}`);
		});
	}

	async function plant(repo: string, id: string, marker: string): Promise<string> {
		const slot = taskIsolationBaseDir(repo, id);
		await fs.mkdir(slot, { recursive: true });
		await Bun.write(
			path.join(slot, OVNFS_CHECKOUT_FILE),
			JSON.stringify({ command: COMMAND, checkout: "omp-owner-1" }),
		);
		await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), marker);
		return slot;
	}

	it("refuses a slot whose marker names another live process; its checkout and record stay", async () => {
		await withRoot(async repo => {
			const id = "OvnfsLive";
			const owner = liveProcess();
			try {
				const slot = await plant(repo, id, await markerText({ pid: owner.pid, id: "owner" }));
				const ops: string[] = [];
				mockDaemon(ops);
				const error = await ovnfsWorkspace(COMMAND)(repo, id).then(
					async workspace => {
						await workspace.cleanup();
						return undefined;
					},
					(err: unknown) => String(err),
				);
				expect({
					named: !!error?.includes(slot),
					ops,
					record: await readOrNull(path.join(slot, OVNFS_CHECKOUT_FILE)),
				}).toEqual({
					named: true,
					ops: [],
					record: JSON.stringify({ command: COMMAND, checkout: "omp-owner-1" }),
				});
			} finally {
				owner.stdin.end();
				await owner.exited;
			}
		});
	});

	it("control: reclaims a slot whose marker names a process of this namespace that is gone", async () => {
		await withRoot(async repo => {
			const id = "OvnfsDead";
			await plant(repo, id, await markerText({ pid: await deadPid(), id: "dead" }));
			const ops: string[] = [];
			mockDaemon(ops);
			const workspace = await ovnfsWorkspace(COMMAND)(repo, id);
			await workspace.cleanup();
			expect(ops[0]).toBe("rm omp-owner-1");
			expect(ops.some(op => op.startsWith("new omp-ovnfsdead-"))).toBe(true);
		});
	});
});
