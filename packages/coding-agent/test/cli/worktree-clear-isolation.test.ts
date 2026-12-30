import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import * as client from "@oh-my-pi/pi-coding-agent/ovnfs/client";
import * as daemon from "@oh-my-pi/pi-coding-agent/ovnfs/daemon";
import * as ownership from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import {
	ISOLATION_BASELINE_OWNER_FILE,
	ISOLATION_OWNER_FILE,
	RETAINED_BACKEND_FILE,
	writeBaselineOwner,
	writeIsolationOwner,
	writeRetainedBackend,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { OVNFS_CHECKOUT_FILE } from "@oh-my-pi/pi-coding-agent/task/ovnfs";
import { taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import { markerText, ownPidNamespace } from "../helpers/isolation-marker";
import { type ForeignSlotLease, holdSlotLeaseElsewhere } from "../helpers/slot-lease";

/**
 * Regression for #6761: `omp worktree clear` (no `--all`) must delete only
 * task-isolation sandboxes whose owner process is gone. A sandbox owned by a
 * live omp process holds a running subagent's uncaptured work and must survive.
 */
describe("worktree clear task-isolation ownership", () => {
	let base: string;
	let savedEnv: string | undefined;
	/** What `clear` printed; with `json: true`, one JSON document per call. */
	const printed: string[] = [];

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-"));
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

	async function makeSandbox(name: string): Promise<string> {
		const dir = path.join(base, name);
		await fs.mkdir(path.join(dir, "m"), { recursive: true });
		await Bun.write(path.join(dir, "m", "work.txt"), "uncaptured\n");
		return dir;
	}

	/** A pid that has been spawned and reaped, so `kill(pid, 0)` reports ESRCH. */
	async function deadPid(): Promise<number> {
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		return proc.pid;
	}

	it("keeps live-owned sandboxes and reclaims dead/markerless/corrupt ones", async () => {
		const live = await makeSandbox("tlive0001");
		await writeIsolationOwner(live, "live0001"); // marker names this test process

		const dead = await makeSandbox("tdead0002");
		await Bun.write(
			path.join(dead, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "dead0002" }),
		);

		const orphan = await makeSandbox("tnone0003"); // no marker at all (crashed pre-marker run)

		const corrupt = await makeSandbox("tbad00004");
		await Bun.write(path.join(corrupt, ISOLATION_OWNER_FILE), "{ not json");

		// Setup race: marker written before the backend materialises `m`. The
		// dir holds only the live-owner marker and no mount yet.
		const pending = path.join(base, "tpend0005");
		await fs.mkdir(pending, { recursive: true });
		await writeIsolationOwner(pending, "pend0005");

		// Recycled pid: the crashed owner's pid was reassigned to this live test
		// process, but the recorded start-time token no longer matches.
		const recycled = await makeSandbox("trecyc06");
		await Bun.write(
			path.join(recycled, ISOLATION_OWNER_FILE),
			await markerText({ pid: process.pid, id: "recyc06", startToken: "not-the-current-token" }),
		);

		await clearWorktrees({ all: false, dryRun: false, json: true });

		const exists = async (p: string): Promise<boolean> =>
			await fs.stat(p).then(
				() => true,
				() => false,
			);
		expect(await Bun.file(path.join(live, "m", "work.txt")).exists()).toBe(true);
		expect(await exists(dead)).toBe(false);
		expect(await exists(orphan)).toBe(false);
		expect(await exists(corrupt)).toBe(false);
		expect(await exists(pending)).toBe(true);
		// Windows reports neither /proc start times nor `ps`, so pid-only liveness
		// cannot spot the recycled pid and the sandbox is conservatively kept.
		expect(await exists(recycled)).toBe(process.platform === "win32");
	});

	it("unmounts retained mounting-backend workspaces before removal", async () => {
		const retained = await makeSandbox("tret0007");
		await Bun.write(
			path.join(retained, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "ret0007" }),
		);
		await writeRetainedBackend(retained, natives.IsoBackendKind.Overlayfs);
		const isoStopSpy = vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);

		await clearWorktrees({ all: false, dryRun: false, json: true });

		expect(isoStopSpy).toHaveBeenCalledWith(natives.IsoBackendKind.Overlayfs, path.join(retained, "m"));
		await expect(fs.stat(retained)).rejects.toThrow();
	});

	it("removes sandboxes without a retained-mount sidecar without unmounting", async () => {
		const plain = await makeSandbox("tplain08");
		await Bun.write(
			path.join(plain, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "plain08" }),
		);
		const isoStopSpy = vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);

		await clearWorktrees({ all: false, dryRun: false, json: true });

		expect(isoStopSpy).not.toHaveBeenCalled();
		await expect(fs.stat(plain)).rejects.toThrow();
	});

	it("keeps the workspace when its retained mount cannot stop", async () => {
		const retained = await makeSandbox("tbusy0009");
		await Bun.write(
			path.join(retained, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "busy0009" }),
		);
		await writeRetainedBackend(retained, natives.IsoBackendKind.Overlayfs);
		vi.spyOn(natives, "isoStop").mockRejectedValue(new Error("umount EBUSY"));

		const { failed } = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect(failed).toBe(1);

		expect(await Bun.file(path.join(retained, "m", "work.txt")).exists()).toBe(true);
	});

	it("keeps workspaces whose retained-mount metadata is unreadable", async () => {
		const retained = await makeSandbox("tbad0010");
		await Bun.write(
			path.join(retained, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "bad0010" }),
		);
		await Bun.write(path.join(retained, RETAINED_BACKEND_FILE), "{ not json");
		const isoStopSpy = vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);

		await clearWorktrees({ all: false, dryRun: false, json: true });

		expect(isoStopSpy).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(retained, "m", "work.txt")).exists()).toBe(true);
	});

	// If this regresses, `clear` removes a running isolated run's baseline (the parent checkout's uncommitted change)
	// under it, never removes the baseline a crashed, retained or failed run left beside its sandbox, or keeps a killed
	// run's baseline for as long as a new run with its id holds its sandbox.
	it("keeps a live sandbox's baseline and reclaims the baselines no live run owns", async () => {
		const baseline = async (sandbox: string, record?: string): Promise<string> => {
			const dir = await fs.mkdtemp(`${sandbox}.baseline-`);
			await Bun.write(path.join(dir, "baseline.json"), "{}");
			if (record !== undefined) await Bun.write(path.join(dir, ISOLATION_BASELINE_OWNER_FILE), record);
			return dir;
		};
		const live = await makeSandbox("tlive0011");
		await writeIsolationOwner(live, "live0011");
		const dead = await makeSandbox("tdead0012");
		await Bun.write(
			path.join(dead, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "dead0012" }),
		);
		// A retained workspace moved its sandbox away, so nothing is at the name its baseline was made beside.
		const moved = path.join(base, "tgone0013");
		const baselines = {
			live: await baseline(live),
			// A killed run's, beside the sandbox a new run with its id holds now.
			killed: await baseline(live, await markerText({ pid: await deadPid(), id: "live0011" })),
			dead: await baseline(dead, await markerText({ pid: await deadPid(), id: "dead0012" })),
			// Its run withdrew its record, being done with it.
			moved: await baseline(moved),
		};
		// The live sandbox's run records itself in the baseline it made, readable by this account alone.
		await writeBaselineOwner(baselines.live, live, "live0011");
		const liveRecordMode = (await fs.stat(path.join(baselines.live, ISOLATION_BASELINE_OWNER_FILE))).mode & 0o777;
		const exists = (p: string): Promise<boolean> =>
			fs.stat(p).then(
				() => true,
				() => false,
			);

		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });

		expect({
			cleared,
			live: await exists(baselines.live),
			liveRecordMode,
			killed: await exists(baselines.killed),
			dead: await exists(baselines.dead),
			moved: await exists(baselines.moved),
			liveSandbox: await exists(live),
		}).toEqual({
			cleared: { removed: 4, failed: 0 },
			live: true,
			liveRecordMode: 0o600,
			killed: false,
			dead: false,
			moved: false,
			liveSandbox: true,
		});
	});

	// If this regresses, `clear` lists a baseline whose owner record it cannot judge as live, with no reason: an older
	// build's record, which names no PID namespace, written since this host booted, or a record of another PID
	// namespace. It keeps such a baseline, and names it as liveness unknown with the reason.
	for (const record of ["older-build-since-boot", "foreign-namespace"] as const) {
		it.skipIf(process.platform !== "linux")(
			`keeps by name a baseline whose owner record ${record === "foreign-namespace" ? "names another PID namespace" : "names no PID namespace, written since this host booted"}`,
			async () => {
				const own = await ownPidNamespace();
				if (own === undefined) throw new Error("UNKNOWN: this process cannot read its PID namespace");
				const sandbox = path.join(base, record === "foreign-namespace" ? "tforeign14" : "tolder0015");
				const dir = await fs.mkdtemp(`${sandbox}.baseline-`);
				await Bun.write(path.join(dir, "baseline.json"), "{}");
				const owner = {
					pid: await deadPid(),
					id: path.basename(sandbox),
					...(record === "foreign-namespace" ? { pidNamespace: own + 1 } : {}),
				};
				await Bun.write(path.join(dir, ISOLATION_BASELINE_OWNER_FILE), JSON.stringify(owner));

				const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });

				const report = JSON.parse(printed.at(-1) ?? "{}");
				expect({
					cleared,
					kept: await Bun.file(path.join(dir, "baseline.json")).exists(),
					livenessUnknown: report.livenessUnknown,
				}).toEqual({
					cleared: { removed: 0, failed: 0 },
					kept: true,
					livenessUnknown: [
						{
							path: dir,
							reason: expect.stringContaining(
								`liveness unknown: the baseline's owner record names the run of agent id "${owner.id}", pid ${owner.pid}`,
							),
						},
					],
				});
				const reason: string = report.livenessUnknown[0].reason;
				expect(reason).toContain(
					record === "foreign-namespace"
						? `in the PID namespace ${own + 1}, which is not this process's (${own})`
						: "and names no PID namespace (an older build's record, written since this host booted)",
				);
				expect(reason).toContain("`omp worktree clear --all` removes it");
			},
		);
	}

	/** The ovnfs daemon `clear` asks, answering each removal with `remove`; the checkouts it was asked to remove. */
	function mockOvnfs(remove: (checkout: string) => unknown): string[] {
		const removals: string[] = [];
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: "/tmp/ovnfs-clear.sock", mount: "/mnt/ovnfs" });
		vi.spyOn(client, "callSocket").mockImplementation(async <T>(_socket: string, op: string, args: object) => {
			const checkout = "checkout" in args && typeof args.checkout === "string" ? args.checkout : "";
			if (op !== "rm") throw new Error(`unexpected ovnfs op ${op}`);
			removals.push(checkout);
			return remove(checkout) as T;
		});
		return removals;
	}

	// If this regresses, `clear` drops the record of an ovnfs checkout a run left with no marker, and the checkout
	// stays at the daemon with nothing left that names it.
	for (const removal of ["succeeds", "fails"] as const) {
		it(`${removal === "succeeds" ? "removes" : "keeps"} a slot that records a checkout and holds no marker once its checkout ${removal === "succeeds" ? "is removed" : "cannot be removed, and names it"}`, async () => {
			const slot = taskIsolationBaseDir(path.join(base, "repo"), "record-only");
			await fs.mkdir(slot, { recursive: true });
			const record = JSON.stringify({ command: "/opt/ovnfs/ovnfs", checkout: "omp-record-only-a1b2c3" });
			await Bun.write(path.join(slot, OVNFS_CHECKOUT_FILE), record);
			const removals = mockOvnfs(() => {
				if (removal === "fails") throw new client.OvnfsError("busy", "checkout is busy");
				return {};
			});

			const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });

			// A removal reports the slot; a failed one also names the checkout it could not remove.
			const report = printed.at(-1) ?? "";
			expect({
				cleared,
				removals,
				kept: await Bun.file(path.join(slot, OVNFS_CHECKOUT_FILE)).exists(),
				reported: report.includes(slot) && (removal === "succeeds" || report.includes("omp-record-only-a1b2c3")),
			}).toEqual({
				cleared: removal === "succeeds" ? { removed: 1, failed: 0 } : { removed: 0, failed: 1 },
				removals: ["omp-record-only-a1b2c3"],
				kept: removal === "fails",
				reported: true,
			});
		});
	}

	// If this regresses, `clear` removes the workspace of a run that holds its slot's lease whenever that run's marker
	// is missing or names a process that is gone, as a marker another process overwrote does.
	it("keeps a slot whose lease a run holds, though its marker names a process that is gone", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "leased");
		await fs.mkdir(path.join(slot, "m"), { recursive: true });
		await Bun.write(path.join(slot, "m", "work.txt"), "uncaptured\n");
		await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id: "leased" }));
		const holder = await holdSlotLeaseElsewhere(slot);
		try {
			const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });

			expect({ cleared, work: await Bun.file(path.join(slot, "m", "work.txt")).exists() }).toEqual({
				cleared: { removed: 0, failed: 0 },
				work: true,
			});
		} finally {
			await holder.release();
		}
	});

	// If this regresses, `clear` removes a slot a run took between the scan and the removal.
	it("refuses a slot whose lease a run took after the scan, by name", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "late-lease");
		await fs.mkdir(path.join(slot, "m"), { recursive: true });
		await Bun.write(path.join(slot, "m", "work.txt"), "uncaptured\n");
		await Bun.write(
			path.join(slot, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "late-lease" }),
		);
		// A run takes the slot's lease while the scan reads the marker, after the scan looked at the lease.
		let holder: ForeignSlotLease | undefined;
		const live = ownership.hasLiveIsolationOwner;
		vi.spyOn(ownership, "hasLiveIsolationOwner").mockImplementation(async dir => {
			const owned = await live(dir);
			if (dir === slot && holder === undefined) holder = await holdSlotLeaseElsewhere(slot);
			return owned;
		});
		try {
			const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });

			if (holder === undefined) throw new Error("UNKNOWN: the scan never read the slot's marker");
			expect({
				cleared,
				work: await Bun.file(path.join(slot, "m", "work.txt")).exists(),
				namesSlot: (printed.at(-1) ?? "").includes(`a run holds the lease of the slot ${slot}`),
			}).toEqual({ cleared: { removed: 0, failed: 1 }, work: true, namesSlot: true });
		} finally {
			await holder?.release();
		}
	});

	/** Whether `dir` is there. */
	async function present(dir: string): Promise<boolean> {
		return fs.stat(dir).then(
			() => true,
			() => false,
		);
	}

	/** The error `clear` printed for `dir` in its last JSON document, if it printed one. */
	function printedError(dir: string): string | undefined {
		const report = JSON.parse(printed.at(-1) ?? "{}") as { results?: { path: string; error?: string }[] };
		return report.results?.find(entry => entry.path === dir)?.error;
	}

	// If this regresses, `clear` removes a slot a run took the lease of and had not written to yet when the scan read it
	// empty, and the run's marker and work go with it.
	for (const held of [true, false]) {
		it(`${held ? "refuses an empty slot a run holds the lease of, by name" : "removes an empty slot no run holds the lease of"}, as the scan read it`, async () => {
			const id = held ? "empty-held" : "empty-free";
			const slot = taskIsolationBaseDir(path.join(base, "repo"), id);
			const work = path.join(slot, "m", "work.txt");
			await fs.mkdir(slot, { recursive: true });
			const holder = held ? await holdSlotLeaseElsewhere(slot) : undefined;
			const readdir = fs.readdir;
			let scanned = false;
			// The run that holds the lease writes its marker and its work just after the scan read the slot empty.
			vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
				const entries = await readdir(...args);
				if (args[0] === slot && !scanned) {
					scanned = true;
					if (holder) {
						await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: holder.pid, id }));
						await Bun.write(work, "uncaptured\n");
					}
				}
				return entries;
			}) as unknown as typeof fs.readdir);
			try {
				const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
				if (!scanned) throw new Error("UNKNOWN: the scan never read the slot");

				expect({
					cleared,
					slot: await present(slot),
					work: await Bun.file(work).exists(),
					error: printedError(slot),
					lockFile: await present(`${slot}.lock`),
				}).toEqual(
					holder
						? {
								cleared: { removed: 0, failed: 1 },
								slot: true,
								work: true,
								error: `a run holds the lease of the slot ${slot} (the slot's marker names the run of agent id "${id}", pid ${holder.pid}); its workspace stays as it is`,
								lockFile: process.platform !== "win32",
							}
						: { cleared: { removed: 1, failed: 0 }, slot: false, work: false, error: undefined, lockFile: false },
				);
			} finally {
				await holder?.release();
			}
		});
	}

	// If this regresses, `clear --all` removes the workspace of a run that holds its slot's lease, with the work in it.
	it("refuses with --all too a slot a run holds the lease of, by name, and removes one whose live marker holds none", async () => {
		const leased = taskIsolationBaseDir(path.join(base, "repo"), "all-leased");
		const unleased = taskIsolationBaseDir(path.join(base, "repo"), "all-unleased");
		for (const slot of [leased, unleased]) {
			await fs.mkdir(path.join(slot, "m"), { recursive: true });
			await Bun.write(path.join(slot, "m", "work.txt"), "uncaptured\n");
		}
		const holder = await holdSlotLeaseElsewhere(leased);
		await Bun.write(path.join(leased, ISOLATION_OWNER_FILE), await markerText({ pid: holder.pid, id: "all-leased" }));
		// The marker names this live process, which holds no lease of the slot: `--all` removes it all the same.
		await writeIsolationOwner(unleased, "all-unleased");
		try {
			const cleared = await clearWorktrees({ all: true, dryRun: false, json: true });

			expect({
				cleared,
				leasedWork: await Bun.file(path.join(leased, "m", "work.txt")).exists(),
				leasedError: printedError(leased),
				unleased: await present(unleased),
			}).toEqual({
				cleared: { removed: 1, failed: 1 },
				leasedWork: true,
				leasedError: `a run holds the lease of the slot ${leased} (the slot's marker names the run of agent id "all-leased", pid ${holder.pid}); its workspace stays as it is`,
				unleased: false,
			});
		} finally {
			await holder.release();
		}
	});

	// If this regresses, `clear` removes a slot whose marker a live process that holds no lease wrote between the scan
	// and the removal, with that process's work in it.
	it("keeps a slot whose marker a live process that holds no lease wrote after the scan, by name", async () => {
		const slot = taskIsolationBaseDir(path.join(base, "repo"), "late-marker");
		await fs.mkdir(path.join(slot, "m"), { recursive: true });
		await Bun.write(path.join(slot, "m", "work.txt"), "uncaptured\n");
		await Bun.write(
			path.join(slot, ISOLATION_OWNER_FILE),
			await markerText({ pid: await deadPid(), id: "late-marker" }),
		);
		// A live process (this one) that takes no lease writes its marker while the scan reads the slot's marker.
		let rewritten = false;
		const live = ownership.hasLiveIsolationOwner;
		vi.spyOn(ownership, "hasLiveIsolationOwner").mockImplementation(async dir => {
			const owned = await live(dir);
			if (dir === slot && !rewritten) {
				rewritten = true;
				await writeIsolationOwner(slot, "late-marker");
			}
			return owned;
		});

		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });

		if (!rewritten) throw new Error("UNKNOWN: the scan never read the slot's marker");
		expect({
			cleared,
			work: await Bun.file(path.join(slot, "m", "work.txt")).exists(),
			error: printedError(slot),
		}).toEqual({
			cleared: { removed: 0, failed: 1 },
			work: true,
			error: `a live process that holds no lease writes in the slot ${slot} (the slot's marker names the run of agent id "late-marker", pid ${process.pid}); its workspace stays as it is`,
		});
	});
});
