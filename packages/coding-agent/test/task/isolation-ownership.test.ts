import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import {
	ISOLATION_OWNER_FILE,
	isolationSlotHolder,
	needsNativeTeardown,
	startTokenCommand,
	takeIsolationSlot,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { isFileLockHeld, logger, TempDir } from "@oh-my-pi/pi-utils";
import { markerText } from "../helpers/isolation-marker";
import { holdSlotLeaseElsewhere } from "../helpers/slot-lease";

const { IsoBackendKind } = natives;

// The sidecar set decides which retained workspaces `omp worktree clear`
// routes through native `isoStop` instead of plain recursive `rm`.
describe("retained workspace teardown set", () => {
	it("routes mounts and subvolumes through native teardown, nothing else", () => {
		for (const kind of [IsoBackendKind.Overlayfs, IsoBackendKind.Projfs, IsoBackendKind.Btrfs]) {
			expect(needsNativeTeardown(kind)).toBe(true);
		}
		for (const kind of [
			IsoBackendKind.Apfs,
			// ZFS clones need dataset-aware teardown too, but isoStop locates
			// the dataset by its recorded mountpoint property, which no longer
			// matches after the retain rename — pi-iso mount-table support first.
			IsoBackendKind.Zfs,
			IsoBackendKind.LinuxReflink,
			IsoBackendKind.WindowsBlockClone,
			IsoBackendKind.Rcopy,
		]) {
			expect(needsNativeTeardown(kind)).toBe(false);
		}
	});

	it("rejects non-backend values", () => {
		for (const value of [undefined, null, "overlayfs", 1.5, -1, 999]) {
			expect(needsNativeTeardown(value)).toBe(false);
		}
	});
});

// Where `/proc` is not there, the start token is the text `ps` prints for the process's start time. Apple's `ps`
// takes its zone and locale from the environment, so two omp processes that differ in either would read one live
// run's token as two strings and each would take the other's slot as a recycled pid.
describe("the start-time token command", () => {
	it("fixes the zone and the locale of the ps it runs", () => {
		expect(startTokenCommand(1234).slice(0, 3)).toEqual(["env", "LC_ALL=C", "TZ=UTC0"]);
		expect(startTokenCommand(1234).slice(3)).toEqual(["ps", "-o", "lstart=", "-p", "1234"]);
	});

	it("reads one text for one process whatever zone and locale its reader runs in", async () => {
		async function tokenUnder(env: Record<string, string>, command: readonly string[]): Promise<string> {
			try {
				const read = Bun.spawn([...command], {
					env: { ...process.env, ...env },
					stdout: "pipe",
					stderr: "ignore",
					stdin: "ignore",
				});
				const [out] = await Promise.all([new Response(read.stdout).text(), read.exited]);
				return out.trim();
			} catch {
				return "";
			}
		}
		const readers: Record<string, string>[] = [
			{ TZ: "UTC0", LC_ALL: "C" },
			{ TZ: "Asia/Tokyo", LC_ALL: "C.UTF-8", LANG: "C.UTF-8" },
		];
		const bare = ["ps", "-o", "lstart=", "-p", String(process.pid)];
		const reads = await Promise.all(readers.map(env => tokenUnder(env, startTokenCommand(process.pid))));
		// A host without `ps` reads nothing at all, and says so rather than passing: liveness then falls back to
		// the pid alone, which is what this command exists to improve on.
		if (reads.every(text => text === "")) {
			expect(await tokenUnder({}, bare)).toBe("");
			return;
		}
		expect(reads[1]).toBe(reads[0]);
	});
});

describe("a slot's lease", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** The settled outcome of a take: the error text, or "taken" (and the hold given back). */
	async function attempt(slot: string, id: string): Promise<string> {
		return takeIsolationSlot(slot, id).then(
			hold => {
				hold.release();
				return "taken";
			},
			(err: unknown) => String(err),
		);
	}

	/**
	 * Watch for the 30 s wait for a holder of this process: `heard` resolves as it starts. With `expire`, the wait runs
	 * out at once, after `expire` itself ran.
	 */
	function onHolderWait(heard: PromiseWithResolvers<void>, expire?: () => void): void {
		const timer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: Parameters<typeof setTimeout>[0],
			delay?: number,
			...rest: unknown[]
		) => {
			if (delay !== 30_000 || typeof handler !== "function") return timer(handler, delay, ...rest);
			heard.resolve();
			if (expire === undefined) return timer(handler, delay, ...rest);
			handler();
			expire();
			return timer(() => {}, 0);
		}) as unknown as typeof setTimeout);
	}

	it("refuses a slot a run of this process holds with its workspace open, naming the slot and both agent ids", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		const first = await takeIsolationSlot(slot, "First");
		first.markOpen();

		const refusal = await attempt(slot, "Second");
		first.release();

		expect(refusal).toContain(
			`the slot ${slot} belongs to the run of agent id "First" in this process, whose workspace is open; this run (agent id "Second") takes none of it`,
		);
		expect(await attempt(slot, "Second")).toBe("taken");
	});

	it("waits for a run of this process that has not opened yet, and takes the slot and its request once given back", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		const first = await takeIsolationSlot(slot, "First");
		first.recordRequest("first-request");
		const waits = Promise.withResolvers<void>();
		onHolderWait(waits);
		// The lease is the kernel's: another process cannot take it while this one holds it.
		await expect(holdSlotLeaseElsewhere(slot)).rejects.toThrow(/could not take the lease/);

		const second = takeIsolationSlot(slot, "Second");
		await waits.promise;
		expect(isolationSlotHolder(slot)).toBe("First");
		first.release();
		const hold = await second;

		expect({ holder: isolationSlotHolder(slot), waited: hold.waited }).toEqual({
			holder: "Second",
			waited: "first-request",
		});
		hold.release();
		expect(isolationSlotHolder(slot)).toBeUndefined();
		// Given back, the lease is free for another process.
		const other = await holdSlotLeaseElsewhere(slot);
		await other.release();
	});

	it("refuses after 30000 ms a run of this process that neither opens nor gives the slot back, by slot and ids", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		const first = await takeIsolationSlot(slot, "First");
		onHolderWait(Promise.withResolvers<void>(), () => {});

		const refusal = await attempt(slot, "Second");
		first.release();

		expect(refusal).toContain(
			`the slot ${slot} is held by the run of agent id "First" in this process, which has neither opened its workspace nor given the slot back after 30000 ms; this run (agent id "Second") takes none of it`,
		);
	});

	// If this regresses, a run is refused a slot the run it waited for gave back just as the wait ran out.
	it("takes the slot when the run it waited for gives it back as the wait runs out", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		const first = await takeIsolationSlot(slot, "First");
		let expired = false;
		onHolderWait(Promise.withResolvers<void>(), () => {
			expired = true;
			first.release();
		});

		const outcome = await attempt(slot, "Second");

		expect({ expired, outcome }).toEqual({ expired: true, outcome: "taken" });
	});

	it("refuses a slot whose lease another process holds, naming the slot and the run its marker names", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		const other = await holdSlotLeaseElsewhere(slot);
		await fs.mkdir(slot, { recursive: true });
		await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: other.pid, id: "Other" }));
		let refusal: string;
		try {
			refusal = await attempt(slot, "Second");
		} finally {
			await other.release();
		}

		expect(refusal).toContain(
			`the slot ${slot} is held by another omp process, which holds the slot's lease (the slot's marker names the run of agent id "Other", pid ${other.pid}); this run (agent id "Second") takes none of it`,
		);
		expect(await attempt(slot, "Second")).toBe("taken");
	});

	it("takes a slot whose holding process was killed: the kernel drops the lease with it", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		const other = await holdSlotLeaseElsewhere(slot);
		const whileHeld = await attempt(slot, "Second");
		await other.kill("SIGKILL");

		expect({ whileHeld, afterKill: await attempt(slot, "Second") }).toEqual({
			whileHeld: expect.stringContaining(`the slot ${slot} is held by another omp process`),
			afterKill: "taken",
		});
	});

	// If this regresses, every slot a run ever took leaves its `<slot>.lock` file in the worktrees dir.
	it("leaves no lock file once a run gives its slot back, and removes the one a killed holder left", async () => {
		using temp = TempDir.createSync("@omp-slot-lease-");
		const slot = path.join(temp.path(), "slot");
		// The directory is read at each check: one `Bun.file` read twice answers `exists()` from its first reading.
		const hasLockFile = async () => (await fs.readdir(temp.path())).includes("slot.lock");
		// A Windows lease is a named mutex, with no file.
		const heldHasFile = process.platform !== "win32";
		const first = await takeIsolationSlot(slot, "First");
		const whileHeld = await hasLockFile();
		first.release();
		const afterRelease = await hasLockFile();
		const other = await holdSlotLeaseElsewhere(slot);
		await other.kill("SIGKILL");
		const afterKill = await hasLockFile();
		const next = await attempt(slot, "Next");

		expect({ whileHeld, afterRelease, afterKill, next, afterNext: await hasLockFile() }).toEqual({
			whileHeld: heldHasFile,
			afterRelease: false,
			afterKill: heldHasFile,
			next: "taken",
			afterNext: false,
		});
	});

	// If this regresses, a slot whose lock file cannot be removed as its run gives it back keeps that file with no word
	// of it, or the give-back throws and the run's cleanup stops there.
	it.skipIf(process.platform === "win32")(
		"warns with the lock file and the errno when it cannot remove that file, and lets the next run take the slot",
		async () => {
			using temp = TempDir.createSync("@omp-slot-lease-");
			const slot = path.join(temp.path(), "slot");
			const warned: unknown[] = [];
			vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: unknown) => {
				if (message.startsWith("isolation: the slot's lease is let go")) warned.push(fields);
			});
			const first = await takeIsolationSlot(slot, "Kept");
			// The worktrees dir cannot be written, so the lock file in it cannot be removed.
			await fs.chmod(temp.path(), 0o500);
			let released: string;
			try {
				const writable = await Bun.write(path.join(temp.path(), "probe"), "").then(
					() => true,
					() => false,
				);
				if (writable) {
					throw new Error(`UNKNOWN: this user may write in ${temp.path()} at mode 0500, so no removal is refused`);
				}
				try {
					first.release();
					released = "released";
				} catch (err) {
					released = String(err);
				}
			} finally {
				await fs.chmod(temp.path(), 0o700);
			}
			const afterRelease = {
				fileKept: (await fs.readdir(temp.path())).includes("slot.lock"),
				held: isFileLockHeld(slot),
			};
			const next = await attempt(slot, "Next");

			expect({ released, warned, afterRelease, next, afterNext: await fs.readdir(temp.path()) }).toEqual({
				released: "released",
				warned: [
					{
						dir: slot,
						agentId: "Kept",
						error: expect.stringContaining(`the lock file ${slot}.lock could not be removed (EACCES: `),
					},
				],
				afterRelease: { fileKept: true, held: false },
				next: "taken",
				afterNext: [],
			});
		},
	);
});
