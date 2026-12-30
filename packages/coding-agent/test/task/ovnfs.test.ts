/**
 * A failed ovnfs checkout removal must not erase the record `omp worktree clear`
 * needs. Reusing the slot moves that record aside; a lost creation reply keeps it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import { logger, setWorktreesDir, TempDir } from "@oh-my-pi/pi-utils";
import * as client from "../../src/ovnfs/client";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import * as daemon from "../../src/ovnfs/daemon";
import { ISOLATION_OWNER_FILE } from "../../src/task/isolation-ownership";
import * as ownership from "../../src/task/isolation-ownership";
import * as isolationRunner from "../../src/task/isolation-runner";
import type { IsolationWorkspace } from "../../src/task/isolation-runner";
import { OVNFS_CHECKOUT_FILE, ovnfsWorkspace, releaseOvnfsCheckout } from "../../src/task/ovnfs";
import { formatTaskResultSummary } from "../../src/task/result-summary";
import * as executorModule from "../../src/task/executor";
import * as worktreeModule from "../../src/task/worktree";
import { taskIsolationBaseDir } from "../../src/task/worktree";
import { whenLateCleanupSettled } from "../../src/utils/late-cleanup";
import { markerText } from "../helpers/isolation-marker";
import { holdSlotLeaseElsewhere } from "../helpers/slot-lease";

const COMMAND = "/opt/ovnfs/ovnfs";
const STALE = "omp-authrefactor-stale1";

interface CheckoutRecord {
	command: string;
	checkout: string;
	start?: string;
	/** The `new` request the record was written for; a planted record of an older version carries none. */
	token?: string;
	/** Set on a record whose name no daemon judged, which no run may remove by name. */
	unjudged?: boolean;
}

interface DaemonOp {
	op: string;
	checkout?: string;
	name?: string;
	base?: string;
}

describe("ovnfs checkout recovery", () => {
	let root: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ovnfs-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	function mockDaemon(handle: (op: DaemonOp) => unknown): void {
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: "/tmp/ovnfs-test.sock", mount: "/mnt/ovnfs" });
		vi.spyOn(client, "callSocket").mockImplementation(
			async <T>(_socket: string, op: string, args: object): Promise<T> => {
				const record = args as { checkout?: unknown; name?: unknown; base?: unknown };
				return handle({
					op,
					checkout: typeof record.checkout === "string" ? record.checkout : undefined,
					name: typeof record.name === "string" ? record.name : undefined,
					base: typeof record.base === "string" ? record.base : undefined,
				}) as T;
			},
		);
	}

	async function plant(repo: string, agentId: string, checkout: string, pid: number): Promise<string> {
		const baseDir = taskIsolationBaseDir(repo, agentId);
		await fs.mkdir(baseDir, { recursive: true });
		await Bun.write(path.join(baseDir, OVNFS_CHECKOUT_FILE), JSON.stringify({ command: COMMAND, checkout }));
		await Bun.write(path.join(baseDir, ISOLATION_OWNER_FILE), await markerText({ pid, id: agentId }));
		return baseDir;
	}

	async function retainedDirs(baseDir: string): Promise<string[]> {
		const prefix = `${path.basename(baseDir)}.retained-`;
		const names = await fs.readdir(path.dirname(baseDir));
		return names.filter(name => name.startsWith(prefix)).map(name => path.join(path.dirname(baseDir), name));
	}

	async function deadPid(): Promise<number> {
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		return proc.pid;
	}

	async function readRecord(dir: string): Promise<CheckoutRecord> {
		return (await Bun.file(path.join(dir, OVNFS_CHECKOUT_FILE)).json()) as CheckoutRecord;
	}

	it("reuses a slot after checkout removal fails without dropping the old record", async () => {
		const removed: string[] = [];
		let failRemoval = true;
		mockDaemon(op => {
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				if (failRemoval) throw new client.OvnfsError("busy", "checkout is busy");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "reuse");
		await fs.mkdir(repo);
		const agentId = "AuthRefactor";
		const baseDir = await plant(repo, agentId, STALE, await deadPid());
		const owner = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text();

		const workspace = await ovnfsWorkspace(COMMAND)(repo, agentId);

		const current = await readRecord(baseDir);
		expect(current).toEqual({
			command: COMMAND,
			checkout: expect.stringMatching(/^omp-authrefactor-[0-9a-f]{6}$/),
			token: expect.any(String),
		});
		expect(workspace.dir).toBe(`/mnt/ovnfs/${current.checkout}`);
		const [sibling] = await retainedDirs(baseDir);
		expect(sibling).toBeString();
		expect(await readRecord(sibling)).toEqual({ command: COMMAND, checkout: STALE });
		expect(await Bun.file(path.join(sibling, ISOLATION_OWNER_FILE)).text()).toBe(owner);

		failRemoval = false;
		const beforeClear = removed.length;
		vi.spyOn(console, "log").mockImplementation(() => {});
		const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
		expect(cleared).toEqual({ removed: 1, failed: 0 });
		expect(removed.slice(beforeClear)).toEqual([STALE]);
		await expect(fs.stat(sibling)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readRecord(baseDir)).toEqual(current);
	});

	it("replaces a slot once its previous checkout is removed", async () => {
		const removed: string[] = [];
		mockDaemon(op => {
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "removed");
		await fs.mkdir(repo);
		const baseDir = await plant(repo, "Removed", STALE, await deadPid());

		const workspace = await ovnfsWorkspace(COMMAND)(repo, "Removed");

		expect(removed).toEqual([STALE]);
		expect(await retainedDirs(baseDir)).toEqual([]);
		const record = await readRecord(baseDir);
		expect(record.command).toBe(COMMAND);
		expect(record.checkout).not.toBe(STALE);
		expect(workspace.dir).toBe(`/mnt/ovnfs/${record.checkout}`);
	});

	// If this regresses, a run takes as its own a slot dir that a process that does not take the lease made after
	// this run removed the leftover, with what that process put there.
	it("refuses a slot that comes back after its removal, naming the slot and the agent id", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(op.op);
			if (op.op === "rm") return {};
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const repo = path.join(root, "comeback");
		await fs.mkdir(repo);
		const baseDir = await plant(repo, "Comeback", STALE, await deadPid());
		const remove = fs.rm;
		vi.spyOn(fs, "rm").mockImplementation(async (dir, options) => {
			await remove(dir, options);
			if (dir !== baseDir) return;
			await fs.mkdir(baseDir);
			await Bun.write(path.join(baseDir, "theirs.txt"), "another writer's file\n");
		});

		const refusal = await ovnfsWorkspace(COMMAND)(repo, "Comeback").then(
			() => "opened",
			(err: unknown) => String(err),
		);

		expect({
			refusal,
			theirs: await Bun.file(path.join(baseDir, "theirs.txt")).exists(),
			created: ops.filter(op => op === "new").length,
		}).toEqual({
			refusal: expect.stringContaining(
				`the slot ${baseDir} came back after the run of agent id "Comeback" cleared it under the slot's lease`,
			),
			theirs: true,
			created: 0,
		});
	});

	it("refuses a slot another omp process holds the lease of and removes nothing of it", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(op.op);
			if (op.op === "rm") return {};
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "foreign");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "Foreign");
		// A process of its own holds the slot's lease, as another omp process's run does while its workspace is open.
		const other = await holdSlotLeaseElsewhere(baseDir);
		try {
			await plant(repo, "Foreign", STALE, other.pid);
			const owner = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text();

			const refusal = await ovnfsWorkspace(COMMAND)(repo, "Foreign").then(
				() => "opened",
				(err: unknown) => String(err),
			);

			expect(refusal).toContain(`the slot ${baseDir} is held by another omp process`);
			expect(refusal).toContain(`agent id "Foreign", pid ${other.pid}`);
			expect(refusal).toContain(`this run (agent id "Foreign")`);
			expect(ops).toEqual([]);
			expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout: STALE });
			expect(await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text()).toBe(owner);
			expect(await retainedDirs(baseDir)).toEqual([]);
		} finally {
			await other.release();
		}
	});

	// If this regresses, a run removes by name the checkout of a live process that writes in the slot without its lease
	// (an older build), since the free lease alone let it reclaim the slot.
	it("refuses a slot whose marker names a live process that holds no lease, and removes nothing of it", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(op.op);
			if (op.op === "rm") return {};
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "live-marker");
		await fs.mkdir(repo);
		const other = Bun.spawn([process.execPath, "-e", "await new Response(Bun.stdin.stream()).text()"], {
			stdin: "pipe",
			stdout: "ignore",
			stderr: "ignore",
		});
		try {
			const baseDir = await plant(repo, "LiveMarker", STALE, other.pid);
			const owner = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text();

			const result = await ovnfsWorkspace(COMMAND)(repo, "LiveMarker").then(
				workspace => ({ workspace, error: undefined }),
				(err: unknown) => ({ workspace: undefined, error: String(err) }),
			);
			await result.workspace?.cleanup().catch(() => {});

			expect({
				opened: result.workspace !== undefined,
				refusal: result.error,
				ops,
				record: await readRecord(baseDir),
				owner: await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text(),
			}).toEqual({
				opened: false,
				refusal: expect.stringContaining(
					`the slot ${baseDir} is in use by another omp process, which does not hold the slot's lease (the slot's marker names the run of agent id "LiveMarker", pid ${other.pid}, which is alive)`,
				),
				ops: [],
				record: { command: COMMAND, checkout: STALE },
				owner,
			});
		} finally {
			other.stdin.end();
			await other.exited;
		}
	});

	it("refuses a slot a run of this process still works in", async () => {
		const removed: string[] = [];
		mockDaemon(op => {
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "sibling");
		await fs.mkdir(repo);
		// Two sessions of one process can carry the same agent id: the second finds the first's own slot.
		const working = await ovnfsWorkspace(COMMAND)(repo, "Sibling");
		const baseDir = taskIsolationBaseDir(repo, "Sibling");
		const record = await readRecord(baseDir);

		await expect(ovnfsWorkspace(COMMAND)(repo, "Sibling")).rejects.toThrow(/in this process/);

		expect(removed).toEqual([]);
		expect(await readRecord(baseDir)).toEqual(record);
		expect(working.dir).toBe(`/mnt/ovnfs/${record.checkout}`);
		expect(await retainedDirs(baseDir)).toEqual([]);
	});

	it("takes the slot again once the run working there has torn its workspace down", async () => {
		const removed: string[] = [];
		let refuseRemoval = true;
		mockDaemon(op => {
			if (op.op === "rm") {
				// The first run's own removal fails, so its record stays in the slot for the run that comes next.
				if (refuseRemoval) {
					refuseRemoval = false;
					throw new client.OvnfsError("busy", "checkout is busy");
				}
				removed.push(op.checkout ?? "");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "sibling-done");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "SiblingDone");
		const first = await ovnfsWorkspace(COMMAND)(repo, "SiblingDone");
		const firstCheckout = (await readRecord(baseDir)).checkout;
		await first.cleanup();
		expect((await readRecord(baseDir)).checkout).toBe(firstCheckout);

		const second = await ovnfsWorkspace(COMMAND)(repo, "SiblingDone");

		expect(removed).toEqual([firstCheckout]);
		expect(second.dir).not.toBe(first.dir);
		expect((await readRecord(baseDir)).checkout).toBe(path.basename(second.dir));
	});

	it("keeps the name of a checkout request that lost its reply", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(`${op.op} ${op.checkout ?? op.name ?? ""}`);
			// The daemon read the request and the connection broke: no answer says whose the name is.
			if (op.op === "new") throw new Error("ovnfs closed the connection");
			throw new Error(op.op);
		});
		const repo = path.join(root, "lostreply");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "LostReply");

		await expect(ovnfsWorkspace(COMMAND)(repo, "LostReply")).rejects.toThrow(/closed the connection/);

		expect(ops.filter(op => op.startsWith("rm"))).toEqual([]);
		const kept = await retainedDirs(baseDir);
		expect(kept).toHaveLength(1);
		expect((await readRecord(kept[0] ?? "")).command).toBe(COMMAND);
		expect(await Bun.file(path.join(baseDir, OVNFS_CHECKOUT_FILE)).exists()).toBe(false);
	});

	it("refuses the slot by name when a lost reply's record cannot be moved aside", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(op.op);
			if (op.op === "new") throw new Error("ovnfs closed the connection");
			throw new Error(op.op);
		});
		vi.spyOn(isolationRunner, "vacateIsolationSlot").mockResolvedValue(undefined);
		const repo = path.join(root, "unjudged");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "Unjudged");
		await expect(ovnfsWorkspace(COMMAND)(repo, "Unjudged")).rejects.toThrow(/closed the connection/);
		const left = await readRecord(baseDir);
		expect(left.unjudged).toBe(true);

		await expect(ovnfsWorkspace(COMMAND)(repo, "Unjudged")).rejects.toThrow(/no run may remove it by name/);

		expect(ops).not.toContain("rm");
		expect(await readRecord(baseDir)).toEqual(left);
	});

	it("refuses a slot whose record names no owner while another process holds its lease", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(op.op);
			if (op.op === "rm") return {};
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const repo = path.join(root, "unmarked");
		await fs.mkdir(repo);
		// A claim another process is in the middle of: it holds the lease, its dir and record are there, its marker
		// is not yet.
		const baseDir = taskIsolationBaseDir(repo, "Unmarked");
		await fs.mkdir(baseDir, { recursive: true });
		await Bun.write(path.join(baseDir, OVNFS_CHECKOUT_FILE), JSON.stringify({ command: COMMAND, checkout: STALE }));
		const other = await holdSlotLeaseElsewhere(baseDir);
		try {
			const refusal = await ovnfsWorkspace(COMMAND)(repo, "Unmarked").then(
				() => "opened",
				(err: unknown) => String(err),
			);

			expect(refusal).toContain(`the slot ${baseDir} is held by another omp process`);
			expect(refusal).toContain("the slot names no run yet");
			expect(refusal).toContain(`this run (agent id "Unmarked")`);
			expect(ops).toEqual([]);
			expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout: STALE });
			expect(await retainedDirs(baseDir)).toEqual([]);
		} finally {
			await other.release();
		}
	});

	it("reclaims a slot whose record names no owner once no process holds its lease", async () => {
		const removed: string[] = [];
		mockDaemon(op => {
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const reported: unknown[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: unknown) => {
			if (message.startsWith("reclaiming an isolation slot")) reported.push(fields);
		});
		const repo = path.join(root, "unmarked-free");
		await fs.mkdir(repo);
		// The run that wrote the record died before its marker: the kernel dropped its lease with it.
		const baseDir = taskIsolationBaseDir(repo, "UnmarkedFree");
		await fs.mkdir(baseDir, { recursive: true });
		await Bun.write(path.join(baseDir, OVNFS_CHECKOUT_FILE), JSON.stringify({ command: COMMAND, checkout: STALE }));

		const workspace = await ovnfsWorkspace(COMMAND)(repo, "UnmarkedFree");

		expect(removed).toEqual([STALE]);
		expect(reported).toEqual([{ dir: baseDir, agentId: "UnmarkedFree", checkout: STALE }]);
		expect(workspace.dir).toBe(`/mnt/ovnfs/${(await readRecord(baseDir)).checkout}`);
		await workspace.cleanup();
	});

	it("reports the checkout of a slot it reclaims from a run that is gone", async () => {
		const removed: string[] = [];
		mockDaemon(op => {
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const reported: unknown[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: unknown) => {
			if (message.startsWith("reclaiming an isolation slot")) reported.push(fields);
		});
		const repo = path.join(root, "reclaim");
		await fs.mkdir(repo);
		const baseDir = await plant(repo, "Reclaim", STALE, await deadPid());

		const workspace = await ovnfsWorkspace(COMMAND)(repo, "Reclaim");

		expect(removed).toEqual([STALE]);
		expect(reported).toEqual([
			{ dir: baseDir, agentId: "Reclaim", checkout: STALE, ownerId: "Reclaim", ownerPid: expect.any(Number) },
		]);
		expect(workspace.dir).toBe(`/mnt/ovnfs/${(await readRecord(baseDir)).checkout}`);
	});

	interface Opened {
		workspace: IsolationWorkspace | undefined;
		error: string | undefined;
	}

	/** The workspace an open gave, or its error as text. */
	function settle(attempt: Promise<IsolationWorkspace>): Promise<Opened> {
		return attempt.then(
			workspace => ({ workspace, error: undefined }),
			(err: unknown) => ({ workspace: undefined, error: String(err) }),
		);
	}

	/**
	 * Calls `heard` each time a run starts its bounded wait for the run of this process that holds its slot (a timer of
	 * 30 000 ms); with `expireAtOnce`, that timer fires on the next turn instead. An open that takes the slot without
	 * waiting never calls it.
	 */
	function onSlotWait(heard: (count: number) => void, expireAtOnce = false): void {
		const timer = globalThis.setTimeout;
		let count = 0;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: Parameters<typeof setTimeout>[0],
			delay?: number,
			...rest: unknown[]
		) => {
			if (delay !== 30_000) return timer(handler, delay, ...rest);
			heard(++count);
			return timer(handler, expireAtOnce ? 0 : delay, ...rest);
		}) as unknown as typeof setTimeout);
	}

	// If this regresses, two runs of one agent id reclaim the same slot: the first removes the second's record as it
	// finishes, and the second's cleanup then removes the first's checkout.
	it("keeps the checkout of the run reclaiming a slot when a second run of the id asks meanwhile", async () => {
		const repo = path.join(root, "concurrent-reclaim");
		await fs.mkdir(repo);
		const id = "ConcurrentReclaim";
		const slot = await plant(repo, id, STALE, await deadPid());
		const staleRemovalHeld = Promise.withResolvers<void>();
		const releaseStaleRemoval = Promise.withResolvers<void>();
		let holdStale = true;
		const removed: string[] = [];
		mockDaemon(async op => {
			if (op.op === "rm" && op.checkout) {
				if (op.checkout === STALE && holdStale) {
					holdStale = false;
					staleRemovalHeld.resolve();
					await releaseStaleRemoval.promise;
				}
				removed.push(op.checkout);
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const warnings = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const secondWaits = Promise.withResolvers<void>();
		onSlotWait(() => secondWaits.resolve());
		const open = ovnfsWorkspace(COMMAND);
		const first = settle(open(repo, id));
		await staleRemovalHeld.promise;
		const second = settle(open(repo, id));
		// The second run either opens on its own or waits for the first; either lets the first go on.
		await Promise.race([second, secondWaits.promise]);
		releaseStaleRemoval.resolve();
		const [a, b] = await Promise.all([first, second]);
		try {
			const record = await readRecord(slot);
			expect({
				firstOpened: a.workspace !== undefined,
				secondOpened: b.workspace !== undefined,
				secondRefusal: b.error,
				recordIsFirst: a.workspace !== undefined && record.checkout === path.basename(a.workspace.dir),
				removed,
				reclaimed: warnings.mock.calls
					.filter(([message]) => message.startsWith("reclaiming an isolation slot"))
					.map(([, fields]) =>
						fields && typeof fields === "object" && "checkout" in fields ? fields.checkout : undefined,
					),
			}).toEqual({
				firstOpened: true,
				secondOpened: false,
				secondRefusal: expect.stringContaining(
					`the slot ${slot} belongs to the run of agent id "${id}" in this process, whose workspace is open`,
				),
				recordIsFirst: true,
				removed: [STALE],
				reclaimed: [STALE],
			});
		} finally {
			await a.workspace?.cleanup();
			await b.workspace?.cleanup();
		}
	});

	// If this regresses, the second of two runs that waited for one lost request moves the first's live record out
	// of the slot, and the first's cleanup then removes the second's checkout.
	for (const waiters of [1, 2] as const) {
		it(`moves only the record of the request it waited for, with ${waiters} waiting run(s)`, async () => {
			const repo = path.join(root, "waiters");
			await fs.mkdir(repo);
			const id = "Waiters";
			const slot = taskIsolationBaseDir(repo, id);
			const enteredDaemon = Promise.withResolvers<void>();
			const disconnect = Promise.withResolvers<void>();
			let lostName: string | undefined;
			const removed: string[] = [];
			mockDaemon(async op => {
				if (op.op === "new" && op.name) {
					if (lostName === undefined) {
						lostName = op.name;
						enteredDaemon.resolve();
						await disconnect.promise;
						throw new Error("ovnfs closed the connection");
					}
					return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
				}
				if (op.op === "rm" && op.checkout) {
					removed.push(op.checkout);
					return {};
				}
				throw new Error(op.op);
			});
			const allWaiting = Promise.withResolvers<void>();
			/** Under the lease, the second waiter then waits for the first, which has the slot and is opening. */
			const waitsForFirstWaiter = Promise.withResolvers<void>();
			onSlotWait(count => {
				if (count === waiters) allWaiting.resolve();
				if (count === waiters + 1) waitsForFirstWaiter.resolve();
			});
			const secondAtMove = Promise.withResolvers<void>();
			const letSecondMove = Promise.withResolvers<void>();
			const move = isolationRunner.vacateIsolationSlot;
			let moves = 0;
			vi.spyOn(isolationRunner, "vacateIsolationSlot").mockImplementation(async dir => {
				if (dir !== slot) return move(dir);
				const order = ++moves;
				// The lost request's own move fails, as when every rename fails: its record stays in the slot.
				if (order === 1) return undefined;
				if (waiters === 2 && order === 2) await Promise.race([secondAtMove.promise, waitsForFirstWaiter.promise]);
				if (waiters === 2 && order === 3) {
					secondAtMove.resolve();
					await letSecondMove.promise;
				}
				return move(dir);
			});
			const open = ovnfsWorkspace(COMMAND);
			const lost = settle(open(repo, id));
			await enteredDaemon.promise;
			const pending = Array.from({ length: waiters }, () => settle(open(repo, id)));
			await allWaiting.promise;
			disconnect.resolve();
			expect((await lost).error).toContain("closed the connection");
			// The waiting run that opens first; a refused one never settles this race.
			const winner = await Promise.race(
				pending.map(attempt => attempt.then(result => result.workspace ?? new Promise<never>(() => {}))),
			);
			const winnerRecord = await readRecord(slot);
			letSecondMove.resolve();
			const results = await Promise.all(pending);
			if (waiters === 1) results.push(await settle(open(repo, id)));
			const others = results.filter(result => result.workspace !== winner);
			try {
				const moved = await Promise.all((await retainedDirs(slot)).map(readRecord));
				expect({
					moved: moved.map(record => record.checkout),
					slotRecordIsWinners: (await readRecord(slot)).token === winnerRecord.token,
					othersOpened: others.filter(result => result.workspace !== undefined).length,
					refusals: others.map(result => result.error),
					removed,
				}).toEqual({
					moved: [lostName ?? "the lost request's name"],
					slotRecordIsWinners: true,
					othersOpened: 0,
					refusals: [
						expect.stringContaining(
							`the slot ${slot} belongs to the run of agent id "${id}" in this process, whose workspace is open`,
						),
					],
					removed: [],
				});
			} finally {
				await winner.cleanup();
				for (const result of others) await result.workspace?.cleanup();
			}
		});
	}

	// If this regresses, a marker another process publishes while this run looks at the slot lets this run remove
	// the checkout the record names, though that process is alive and holds the slot.
	for (const marker of ["marked", "marked while this run looks", "unmarked"] as const) {
		it(`refuses a slot another process holds the lease of, whose record is ${marker}, by name`, async () => {
			const repo = path.join(root, "leased-record");
			await fs.mkdir(repo);
			const id = "LeasedRecord";
			const slot = taskIsolationBaseDir(repo, id);
			await fs.mkdir(slot, { recursive: true });
			await Bun.write(path.join(slot, OVNFS_CHECKOUT_FILE), JSON.stringify({ command: COMMAND, checkout: STALE }));
			const other = await holdSlotLeaseElsewhere(slot);
			const publish = async () =>
				Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: other.pid, id }));
			const ops: string[] = [];
			mockDaemon(op => {
				ops.push(op.op);
				if (op.op === "rm") return {};
				if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
				throw new Error(op.op);
			});
			const sleep = Bun.sleep;
			let published = false;
			// A run that polls the slot for its marker sleeps between looks; the marker lands at the first of them.
			vi.spyOn(Bun, "sleep").mockImplementation(async (duration: number | Date) => {
				if (marker === "marked while this run looks" && !published) {
					published = true;
					await publish();
				}
				await sleep(duration);
			});
			if (marker === "marked") await publish();
			let opened: IsolationWorkspace | undefined;
			try {
				const result = await settle(ovnfsWorkspace(COMMAND)(repo, id));
				opened = result.workspace;
				expect({
					opened: opened !== undefined,
					namesSlot: result.error?.includes(slot) ?? false,
					namesId: result.error?.includes(`"${id}"`) ?? false,
					ops,
					record: await readRecord(slot),
				}).toEqual({
					opened: false,
					namesSlot: true,
					namesId: true,
					ops: [],
					record: { command: COMMAND, checkout: STALE },
				});
			} finally {
				await opened?.cleanup().catch(() => {});
				await other.release();
			}
		});
	}

	it("names the slot and the agent id when the run holding the slot neither opens nor gives it back", async () => {
		const repo = path.join(root, "bound");
		await fs.mkdir(repo);
		const id = "BoundNamed";
		const slot = taskIsolationBaseDir(repo, id);
		const entered = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		mockDaemon(async op => {
			if (op.op === "new" && op.name) {
				entered.resolve();
				await answer.promise;
				throw new client.OvnfsError("canceled", "the fixture ends the request");
			}
			if (op.op === "rm") return {};
			throw new Error(op.op);
		});
		onSlotWait(() => {}, true);
		const open = ovnfsWorkspace(COMMAND);
		const holder = settle(open(repo, id));
		await entered.promise;
		const waiter = await settle(open(repo, id));
		answer.resolve();
		await holder;
		expect({
			opened: waiter.workspace !== undefined,
			namesSlot: waiter.error?.includes(slot) ?? false,
			namesId: waiter.error?.includes(`agent id "${id}"`) ?? false,
			saysBound: waiter.error?.includes("30000 ms") ?? false,
		}).toEqual({ opened: false, namesSlot: true, namesId: true, saysBound: true });
	});

	// If this regresses, a run that waited for a lost request moves whatever record the slot holds by then, though a
	// process that does not take the lease wrote it: that record names another run's checkout.
	it("moves nothing when the record of the request it waited for changed before the move", async () => {
		const repo = path.join(root, "waiter-swap");
		await fs.mkdir(repo);
		const id = "WaiterSwap";
		const slot = taskIsolationBaseDir(repo, id);
		const enteredDaemon = Promise.withResolvers<void>();
		const disconnect = Promise.withResolvers<void>();
		let lostName: string | undefined;
		const ops: string[] = [];
		mockDaemon(async op => {
			ops.push(op.op);
			if (op.op === "new" && op.name) {
				if (lostName === undefined) {
					lostName = op.name;
					enteredDaemon.resolve();
					await disconnect.promise;
					throw new Error("ovnfs closed the connection");
				}
				return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			}
			if (op.op === "rm") return {};
			throw new Error(op.op);
		});
		const waiting = Promise.withResolvers<void>();
		onSlotWait(() => waiting.resolve());
		const move = isolationRunner.vacateIsolationSlot;
		let slotMoves = 0;
		vi.spyOn(isolationRunner, "vacateIsolationSlot").mockImplementation(async dir => {
			if (dir !== slot) return move(dir);
			// The lost request's own move fails, so its record stays in the slot for the run that waited for it.
			if (++slotMoves === 1) return undefined;
			return move(dir);
		});
		const foreign = JSON.stringify({ command: COMMAND, checkout: "omp-waiterswap-foreign", token: "foreign" });
		vi.spyOn(ownership.slotTestHooks, "beforeSlotAction").mockImplementation(async (dir, action) => {
			// A process that does not take the lease writes its own record as the waiting run is about to move one.
			if (dir === slot && action === "move") await Bun.write(path.join(slot, OVNFS_CHECKOUT_FILE), foreign);
		});
		const open = ovnfsWorkspace(COMMAND);
		const lost = settle(open(repo, id));
		await enteredDaemon.promise;
		const waiter = settle(open(repo, id));
		await waiting.promise;
		disconnect.resolve();
		expect((await lost).error).toContain("closed the connection");
		const result = await waiter;
		await result.workspace?.cleanup();
		expect({
			opened: result.workspace !== undefined,
			namesSlot: result.error?.includes(slot) ?? false,
			namesId: result.error?.includes(`"${id}"`) ?? false,
			slotMoves,
			retained: await retainedDirs(slot),
			record: await Bun.file(path.join(slot, OVNFS_CHECKOUT_FILE)).text(),
			removals: ops.filter(op => op === "rm"),
		}).toEqual({
			opened: false,
			namesSlot: true,
			namesId: true,
			slotMoves: 1,
			retained: [],
			record: foreign,
			removals: [],
		});
	});

	// If this regresses, a run reclaiming a leftover removes what a process that does not take the lease put in the
	// slot after this run read it.
	for (const action of ["remove-checkout", "remove"] as const) {
		it(`acts on nothing of a leftover slot that changed before its ${action}`, async () => {
			const ops: string[] = [];
			mockDaemon(op => {
				ops.push(`${op.op} ${op.checkout ?? op.name ?? ""}`);
				if (op.op === "rm") return {};
				if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
				throw new Error(op.op);
			});
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const repo = path.join(root, `changed-${action}`);
			await fs.mkdir(repo);
			const id = "ChangedLeftover";
			// A leftover with a checkout to remove, or one with nothing but a dead run's marker.
			const slot =
				action === "remove-checkout"
					? await plant(repo, id, STALE, await deadPid())
					: taskIsolationBaseDir(repo, id);
			if (action === "remove") {
				await fs.mkdir(slot, { recursive: true });
				await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id }));
			}
			const foreign = JSON.stringify({
				command: COMMAND,
				checkout: "omp-changedleftover-foreign",
				token: "foreign",
			});
			vi.spyOn(ownership.slotTestHooks, "beforeSlotAction").mockImplementation(async (dir, at) => {
				if (dir === slot && at === action) await Bun.write(path.join(slot, OVNFS_CHECKOUT_FILE), foreign);
			});

			const result = await settle(ovnfsWorkspace(COMMAND)(repo, id));

			await result.workspace?.cleanup();
			expect({
				opened: result.workspace !== undefined,
				namesSlot: result.error?.includes(slot) ?? false,
				namesId: result.error?.includes(`"${id}"`) ?? false,
				ops,
				record: await Bun.file(path.join(slot, OVNFS_CHECKOUT_FILE)).text(),
			}).toEqual({ opened: false, namesSlot: true, namesId: true, ops: [], record: foreign });
		});
	}

	// If this regresses, a run whose slot record was replaced by a process that does not take the lease removes that
	// process's checkout as it ends.
	it("removes only its own checkout when its slot's record names another run's", async () => {
		const removed: string[] = [];
		mockDaemon(op => {
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				return {};
			}
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const reported: unknown[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: unknown) => {
			if (message.startsWith("an ovnfs workspace's slot records another run's checkout")) reported.push(fields);
		});
		const repo = path.join(root, "replaced-record");
		await fs.mkdir(repo);
		const id = "ReplacedRecord";
		const workspace = await ovnfsWorkspace(COMMAND)(repo, id);
		const slot = taskIsolationBaseDir(repo, id);
		const own = path.basename(workspace.dir);
		const foreign = JSON.stringify({ command: COMMAND, checkout: "omp-replacedrecord-foreign", token: "foreign" });
		await Bun.write(path.join(slot, OVNFS_CHECKOUT_FILE), foreign);

		await workspace.cleanup();

		expect({
			removed,
			record: await Bun.file(path.join(slot, OVNFS_CHECKOUT_FILE)).text(),
			reported,
		}).toEqual({
			removed: [own],
			record: foreign,
			reported: [{ dir: slot, agentId: id, checkout: own }],
		});
	});

	it("reports a retained workspace whose record cannot leave the slot, by slot and agent id", async () => {
		mockDaemon(op => {
			if (op.op === "rm") return {};
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		const reported: unknown[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: unknown) => {
			if (message.startsWith("a retained ovnfs workspace's record could not be moved")) reported.push(fields);
		});
		const repo = path.join(root, "retained-in-slot");
		await fs.mkdir(repo);
		const id = "RetainedInSlot";
		const workspace = await ovnfsWorkspace(COMMAND)(repo, id);
		const slot = taskIsolationBaseDir(repo, id);
		vi.spyOn(isolationRunner, "vacateIsolationSlot").mockResolvedValue(undefined);

		const retained = await workspace.retain();

		expect({ retained: retained.dir, leftInSlot: retained.leftInSlot, reported }).toEqual({
			retained: workspace.dir,
			leftInSlot: true,
			reported: [{ dir: slot, agentId: id, checkout: path.basename(workspace.dir) }],
		});
	});

	it("keeps the checkout record when it cannot be moved out of the slot", async () => {
		const ops: string[] = [];
		mockDaemon(op => {
			ops.push(op.op);
			if (op.op === "rm") throw new client.OvnfsError("busy", "checkout is busy");
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			throw new Error(op.op);
		});
		vi.spyOn(isolationRunner, "vacateIsolationSlot").mockResolvedValue(undefined);
		const repo = path.join(root, "stuck");
		await fs.mkdir(repo);
		const baseDir = await plant(repo, "Stuck", STALE, await deadPid());
		const owner = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text();

		await expect(ovnfsWorkspace(COMMAND)(repo, "Stuck")).rejects.toThrow(/previous checkout/);

		expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout: STALE });
		expect(await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).text()).toBe(owner);
		expect(ops).not.toContain("new");
		expect(await retainedDirs(baseDir)).toEqual([]);
	});

	it("keeps the checkout record when creation fails after the request may have reached the daemon", async () => {
		const removed: string[] = [];
		let requested = "";
		mockDaemon(op => {
			if (op.op === "new") {
				requested = op.name ?? "";
				throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
			}
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
			}
			throw new Error(op.op);
		});
		const repo = path.join(root, "lost");
		await fs.mkdir(repo);
		const agentId = "LostReply";

		await expect(ovnfsWorkspace(COMMAND)(repo, agentId)).rejects.toThrow(/socket hang up/);

		// The name no answer judged leaves the slot whole, beside it, for `omp worktree clear`.
		const baseDir = taskIsolationBaseDir(repo, agentId);
		const kept = await retainedDirs(baseDir);
		expect(kept).toHaveLength(1);
		const record = await readRecord(kept[0] ?? "");
		expect(requested).toMatch(/^omp-lostreply-[0-9a-f]{6}$/);
		expect(record).toEqual({ command: COMMAND, checkout: requested, token: expect.any(String) });
		expect(await Bun.file(path.join(kept[0] ?? "", ISOLATION_OWNER_FILE)).exists()).toBe(true);
		// No removal was sent for a name no answer judged; `omp worktree clear` still reads it where it stands.
		expect(removed).toEqual([]);
		await expect(releaseOvnfsCheckout(kept[0] ?? "")).rejects.toThrow(/connection refused/);
		expect(await readRecord(kept[0] ?? "")).toEqual(record);
	});

	it("deletes the checkout record when creation fails and removal is confirmed", async () => {
		const removed: string[] = [];
		let requested = "";
		mockDaemon(op => {
			if (op.op === "new") {
				requested = op.name ?? "";
				throw new client.OvnfsError("invalid", "rejected");
			}
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				throw new client.OvnfsError("not_found", "missing");
			}
			throw new Error(op.op);
		});
		const repo = path.join(root, "confirmed");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "Confirmed");

		await expect(ovnfsWorkspace(COMMAND)(repo, "Confirmed")).rejects.toThrow(/ovnfs: invalid: rejected/);

		expect(requested).toMatch(/^omp-confirmed-[0-9a-f]{6}$/);
		expect(removed).toEqual([requested]);
		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps the older checkout when creation is refused because its name already exists", async () => {
		const removed: string[] = [];
		let requested = "";
		mockDaemon(op => {
			if (op.op === "new") {
				requested = op.name ?? "";
				throw new client.OvnfsError("exists", "already exists");
			}
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				return {};
			}
			throw new Error(op.op);
		});
		const repo = path.join(root, "collision");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "Collision");

		await expect(ovnfsWorkspace(COMMAND)(repo, "Collision")).rejects.toThrow(/ovnfs: exists: already exists/);

		expect(requested).toMatch(/^omp-collision-[0-9a-f]{6}$/);
		expect(removed).toEqual([]);
		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("removes a new slot when the daemon cannot start", async () => {
		vi.spyOn(daemon, "startDaemon").mockRejectedValue(new Error("cannot run /opt/ovnfs/ovnfs"));
		const repo = path.join(root, "no-daemon");
		await fs.mkdir(repo);
		const baseDir = taskIsolationBaseDir(repo, "NoDaemon");

		await expect(ovnfsWorkspace(COMMAND)(repo, "NoDaemon")).rejects.toThrow(/cannot run \/opt\/ovnfs\/ovnfs/);

		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps the checkout record when closing a workspace cannot remove its checkout", async () => {
		let failRemoval = false;
		const removed: string[] = [];
		mockDaemon(op => {
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				if (failRemoval) throw new client.OvnfsError("busy", "checkout is busy");
				return {};
			}
			throw new Error(op.op);
		});
		const repo = path.join(root, "cleanup");
		await fs.mkdir(repo);
		const agentId = "Cleanup";
		const workspace = await ovnfsWorkspace(COMMAND)(repo, agentId);
		const baseDir = taskIsolationBaseDir(repo, agentId);
		const record = await readRecord(baseDir);

		failRemoval = true;
		await workspace.cleanup();

		expect(removed).toContain(record.checkout);
		expect(await readRecord(baseDir)).toEqual(record);
		expect(workspace.dir).toBe(`/mnt/ovnfs/${record.checkout}`);

		failRemoval = false;
		await workspace.cleanup();
		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	/** A daemon that captured `repo` as one repository on capture `b_1`, serving `features`. */
	function captureDaemon(repo: string, features: string[], handle: (op: DaemonOp) => unknown): void {
		vi.spyOn(client, "socketFeatures").mockResolvedValue(new Set(features));
		mockDaemon(op => {
			if (op.op === "new" && op.name && !op.base) {
				return {
					checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}`, base: "b_1" },
					capture: { root: repo, repos: [""] },
				};
			}
			return handle(op);
		});
	}

	it("starts from the checkout's capture only when the daemon can diff and reopen it", async () => {
		const repo = path.join(root, "features");
		await fs.mkdir(repo);
		captureDaemon(repo, ["diff.binary"], () => ({}));
		expect((await ovnfsWorkspace(COMMAND)(repo, "Old")).start).toBeUndefined();

		vi.restoreAllMocks();
		captureDaemon(repo, ["new.base", "diff.binary"], op => {
			if (op.op === "diff") throw new client.OvnfsError("unsupported", "a.big goes through a filter");
			return {};
		});
		const workspace = await ovnfsWorkspace(COMMAND)(repo, "New");
		expect(workspace.start).toBeDefined();
		// ovnfs leaves a filtered path to git: the runner then diffs against the baseline.
		expect(await workspace.start?.rootPatch()).toBeUndefined();
	});

	it("records the start checkout a branch baseline opens until it is removed", async () => {
		const repo = path.join(root, "start");
		await fs.mkdir(repo);
		const removed: string[] = [];
		const opened: DaemonOp[] = [];
		let failRemoval = false;
		captureDaemon(repo, ["new.base", "diff.binary"], op => {
			if (op.op === "new") {
				opened.push(op);
				return { checkout: { name: op.name, path: path.join(root, "missing", op.name ?? ""), base: op.base } };
			}
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				// Only the removal after the baseline read fails; clearing a leftover first succeeds.
				if (failRemoval && opened.length > 0) throw new client.OvnfsError("busy", "checkout is busy");
				return {};
			}
			throw new Error(op.op);
		});
		const agentId = "Branch";
		const workspace = await ovnfsWorkspace(COMMAND)(repo, agentId);
		const baseDir = taskIsolationBaseDir(repo, agentId);
		const { checkout, token } = await readRecord(baseDir);
		const start = `${checkout}-start`;

		failRemoval = true;
		// The start checkout's path is no repository, so the baseline read fails.
		await expect(workspace.start?.baseline()).rejects.toThrow();
		expect(opened).toEqual([{ op: "new", base: "b_1", name: start, checkout: undefined }]);
		expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout, start, token });

		// Closing the workspace removes the start checkout too, and keeps the record while it cannot.
		removed.length = 0;
		await workspace.cleanup();
		expect(removed).toEqual([start]);
		expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout, start, token });

		failRemoval = false;
		removed.length = 0;
		await workspace.cleanup();
		expect(removed).toEqual([start, checkout]);
		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	/**
	 * Runs agent `agentId` to success on a checkout of `repo` whose daemon diffs
	 * it as `patch`, with the branch commit stubbed to report `patch`.
	 */
	async function runOnCheckout(repo: string, agentId: string, mergeMode: "patch" | "branch", patch: string) {
		const artifactsDir = path.join(root, "artifacts", agentId);
		await fs.mkdir(artifactsDir, { recursive: true });
		const opened: DaemonOp[] = [];
		captureDaemon(repo, ["new.base", "diff.binary"], op => {
			if (op.op === "diff") return { patch, binary: true };
			if (op.op === "new") {
				opened.push(op);
				return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}`, base: op.base } };
			}
			return {};
		});
		const baseline = {
			root: { repoRoot: repo, headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
			nested: [],
		};
		const captured = vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline);
		const committed = vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName: `omp/task/${agentId}`,
			baseSha: "base",
			rootPatch: patch,
			nestedPatches: [],
		});
		const succeeded: SingleResult = {
			index: 0,
			id: agentId,
			agent: "task",
			agentSource: "bundled",
			task: "Do work",
			assignment: "Do work",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 0,
		};
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(succeeded);
		const result = await isolationRunner.runIsolatedSubprocess({
			baseOptions: {
				cwd: repo,
				agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
				task: "Do work",
				index: 0,
				id: agentId,
				keepAlive: false,
			},
			context: { repoRoot: repo },
			openWorkspace: ovnfsWorkspace(COMMAND),
			agentId,
			mergeMode,
			artifactsDir,
			buildFailureResult: error => ({ ...succeeded, exitCode: 1, error: String(error) }),
		});
		return { result, opened, captured, committed, baseline };
	}

	const binaryPatch =
		"diff --git a/logo.bin b/logo.bin\nnew file mode 100644\nindex 0000000..1b2c3d4\nGIT binary patch\nliteral 3\nKcmZQzWMT#Y01f~L\n\nliteral 0\nHcmV?d00001\n\n";

	it("hands the daemon's binary patch to a patch-mode run without taking a baseline", async () => {
		const repo = path.join(root, "patch-run");
		await fs.mkdir(repo);
		const { result, captured, committed } = await runOnCheckout(repo, "PatchRun", "patch", binaryPatch);
		expect(result.error).toBeUndefined();
		expect(await Bun.file(result.patchPath ?? "").text()).toBe(binaryPatch);
		expect(captured).not.toHaveBeenCalled();
		expect(committed).not.toHaveBeenCalled();
	});

	it("commits the daemon's patch on the baseline of a checkout reopened on the same capture", async () => {
		const repo = path.join(root, "branch-run");
		await fs.mkdir(repo);
		const { result, opened, captured, committed, baseline } = await runOnCheckout(
			repo,
			"BranchRun",
			"branch",
			binaryPatch,
		);
		expect(result.branchName).toBe("omp/task/BranchRun");
		const start = opened.find(op => op.base);
		expect(start?.base).toBe("b_1");
		expect(captured.mock.calls).toEqual([[`/mnt/ovnfs/${start?.name}`, repo]]);
		expect(committed).toHaveBeenCalledTimes(1);
		// The run keeps its baseline in a file and reads it back to commit, so the commit gets an equal copy.
		expect(committed.mock.calls[0]?.[1]).toEqual(baseline);
		expect(committed.mock.calls[0]?.[5]).toEqual({ rootPatch: binaryPatch, nestedPatches: [] });
	});
});

/** Writes one admin-protocol frame: a little-endian u32 length, then the JSON. */
function sendFrame(socket: net.Socket, message: object): void {
	const bytes = Buffer.from(JSON.stringify(message));
	const size = Buffer.alloc(4);
	size.writeUInt32LE(bytes.length);
	socket.write(Buffer.concat([size, bytes]));
}

describe("an ovnfs workspace open its launch cancels", () => {
	it("tells the daemon to cancel the checkout request, hears the cancel while the reply is held, and removes a checkout the daemon still made", async () => {
		using tmp = TempDir.createSync("@omp-ovnfs-cancel-");
		const root = tmp.path();
		const socketPath = path.join(root, "admin.sock");
		const sockets = new Set<net.Socket>();
		const controlNew = Promise.withResolvers<void>();
		const controlCancel = Promise.withResolvers<void>();
		const workspaceNew = Promise.withResolvers<void>();
		const workspaceReply = Promise.withResolvers<void>();
		let controlId: number | undefined;
		let workspaceId: number | undefined;
		const cancelledIds: number[] = [];
		/** Checkouts the daemon made and nothing removed, and what it did, in order. */
		const made = new Set<string>();
		const events: string[] = [];
		const checkoutRemoved = Promise.withResolvers<void>();
		// A daemon that holds its reply to the workspace's `new` until the row lets it go, then makes the checkout: it
		// read the cancel too late.
		const listener = net.createServer(socket => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			let buffer = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				while (buffer.length >= 4) {
					const length = buffer.readUInt32LE();
					if (buffer.length < length + 4) return;
					const wire = JSON.parse(buffer.subarray(4, 4 + length).toString());
					buffer = buffer.subarray(4 + length);
					if (wire.hello) {
						sendFrame(socket, { welcome: { version: client.PROTOCOL_VERSION, ops: ["new", "rm", "ping"] } });
					} else if (typeof wire.cancel === "number") {
						cancelledIds.push(wire.cancel);
						if (wire.cancel === controlId) controlCancel.resolve();
					} else if (wire.new?.name === "direct-control") {
						controlId = wire.id;
						controlNew.resolve();
					} else if (wire.new?.name?.startsWith("omp-ovnfscancel-")) {
						workspaceId = wire.id;
						workspaceNew.resolve();
						const name: string = wire.new.name;
						void workspaceReply.promise.then(() => {
							made.add(name);
							events.push("new answered");
							sendFrame(socket, { id: wire.id, ok: { checkout: { name, path: path.join(root, name) } } });
						});
					} else if (wire.rm) {
						if (made.delete(wire.rm.checkout)) {
							events.push("rm removed");
							sendFrame(socket, { id: wire.id, ok: {} });
							checkoutRemoved.resolve();
						} else {
							events.push("rm not_found");
							sendFrame(socket, { id: wire.id, error: { code: "not_found", message: "no such checkout" } });
						}
					} else if (wire.ping) {
						sendFrame(socket, { id: wire.id, ok: {} });
					}
				}
			});
		});
		const listening = Promise.withResolvers<void>();
		listener.on("error", listening.reject);
		listener.listen(socketPath, listening.resolve);
		await listening.promise;
		const savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: socketPath, mount: root });
		try {
			// The control: a direct call its caller cancels sends the daemon a cancel frame and needs no reply.
			const direct = new AbortController();
			const directCall = client
				.callSocket(socketPath, "new", { name: "direct-control" }, direct.signal)
				.catch(error => error);
			await controlNew.promise;
			direct.abort("direct call cancelled");
			expect(await directCall).toBe("direct call cancelled");
			await controlCancel.promise;

			const id = "OvnfsCancel";
			const abort = new AbortController();
			const launch = isolationRunner.runIsolatedSubprocess({
				baseOptions: {
					cwd: root,
					id,
					index: 0,
					task: "test",
					keepAlive: false,
					signal: abort.signal,
					agent: { name: "task", description: "task agent", systemPrompt: "test", source: "bundled" },
				},
				context: { repoRoot: root },
				openWorkspace: ovnfsWorkspace(path.join(root, "ovnfs")),
				agentId: id,
				mergeMode: "patch",
				artifactsDir: root,
				buildFailureResult: error => ({
					id,
					index: 0,
					agent: "task",
					agentSource: "bundled",
					task: "test",
					assignment: "test",
					exitCode: 1,
					output: "",
					stderr: String(error),
					error: String(error),
					truncated: false,
					durationMs: 0,
					requests: 0,
					tokens: 0,
				}),
			});
			await workspaceNew.promise;
			abort.abort("caller cancelled during the checkout");
			// Frames on the one connection keep their order: the ping's reply says the daemon read what the
			// cancel sent before it.
			await client.callSocket(socketPath, "ping", {});
			const cancelSent = workspaceId !== undefined && cancelledIds.includes(workspaceId);
			// The bound only ends the wait of a launch that never settles while the daemon holds its reply (the
			// defect); a launch that hears its cancel settles first.
			const whileHeld = await Promise.race([launch, Bun.sleep(5_000).then(() => undefined)]);
			// The daemon now makes the checkout and answers `new`. A removal sent before that answer found nothing
			// and left the checkout; the one that follows it removes the checkout.
			workspaceReply.resolve();
			const result = whileHeld ?? (await launch);
			await Promise.race([checkoutRemoved.promise, Bun.sleep(5_000)]);
			expect({
				cancelSent,
				resultWhileReplyHeld: whileHeld !== undefined,
				abortReason: formatTaskResultSummary(result, { totalDurationMs: 0 }).match(
					/<abort-reason>(.*)<\/abort-reason>/,
				)?.[1],
				events,
				leftCheckouts: [...made],
			}).toEqual({
				cancelSent: true,
				resultWhileReplyHeld: true,
				abortReason: "Cancelled before start",
				events: ["new answered", "rm removed"],
				leftCheckouts: [],
			});
		} finally {
			vi.restoreAllMocks();
			setWorktreesDir(undefined);
			if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = savedEnv;
			workspaceReply.resolve();
			for (const socket of sockets) socket.destroy();
			listener.close();
		}
	}, 20_000);
});

/**
 * What the deferred cleanup of a cancelled checkout request may touch is decided by how the daemon ended that
 * request, and by what holds the isolation slot when the cleanup runs. A daemon that read the cancel too late
 * made this attempt's checkout, and that one goes; a daemon that refused the request made nothing for it, and
 * the checkout its refusal names belongs to an older run; a retry of the same agent id owns the slot by then,
 * and its checkout and record stay whole. The two together are the case a slot keyed by the agent id alone gets
 * wrong: the retry would take the slot while the first request is still at the daemon and remove the name in its
 * record, which the refusal then says was an older run's all along.
 */
describe("the cleanup after a cancelled checkout request", () => {
	/** The cleanup runs detached, so each row waits for its own end ({@link whenLateCleanupSettled}), not a duration. */

	async function check(
		mode:
			| "made"
			| "refused"
			| "retried"
			| "refused-and-retried"
			| "unanswered-and-retried"
			| "unanswered-before-retry"
			| "waiter-while-held",
	): Promise<void> {
		/** The daemon refuses the first request: the name it was given is an older run's checkout. */
		const refuses = mode === "refused" || mode === "refused-and-retried";
		/** The first request's connection breaks before any answer, so what it made stays unknown. */
		const afterSettlement = mode === "unanswered-before-retry";
		/** A second run of the same agent id waits while the retry's own request is held at the daemon. */
		const heldRetry = mode === "waiter-while-held";
		const unanswered = mode === "unanswered-and-retried" || afterSettlement || heldRetry;
		/** A retry of the same agent id opens while the first request is still held at the daemon. */
		const retries = (mode === "retried" || mode === "refused-and-retried" || unanswered) && !heldRetry;
		using tmp = TempDir.createSync("@omp-ovnfs-late-reply-");
		const root = tmp.path();
		const socketPath = path.join(root, "admin.sock");
		const agentId = "LateReply";
		const first = Promise.withResolvers<string>();
		const answerFirst = Promise.withResolvers<void>();
		/** The retry's request, held at the daemon while another run of the same id waits for it. */
		const second = Promise.withResolvers<string>();
		const answerSecond = Promise.withResolvers<void>();
		const sockets = new Set<net.Socket>();
		/** Checkouts the daemon has made and nothing has removed. */
		const made = new Set<string>();
		const events: string[] = [];
		let requests = 0;
		const listener = net.createServer(socket => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			let buffer = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
					const length = buffer.readUInt32LE();
					const wire = JSON.parse(buffer.subarray(4, 4 + length).toString());
					buffer = buffer.subarray(4 + length);
					if (wire.hello) {
						sendFrame(socket, { welcome: { version: client.PROTOCOL_VERSION, ops: ["new", "rm", "ping"] } });
					} else if (wire.cancel !== undefined) {
						events.push("cancel");
					} else if (wire.new) {
						const name = String(wire.new.name);
						const attempt = ++requests;
						// A refusal says the daemon has this name already: it is an older run's checkout, there
						// before this request, and the refusal makes nothing of its own.
						if ((refuses || afterSettlement) && attempt === 1) made.add(name);
						const answer = () => {
							// A connection that broke first is a request the daemon never answered.
							if (socket.destroyed) return;
							if (refuses && attempt === 1) {
								events.push(`new exists ${name}`);
								sendFrame(socket, {
									id: wire.id,
									error: { code: "exists", message: "an older checkout owns this name" },
								});
								return;
							}
							made.add(name);
							events.push(`new ok ${name}`);
							sendFrame(socket, { id: wire.id, ok: { checkout: { name, path: path.join(root, name) } } });
						};
						if (attempt === 1) {
							first.resolve(name);
							// Held until the row lets it go: the daemon reads the cancel too late.
							void answerFirst.promise.then(answer);
						} else if (heldRetry && attempt === 2) {
							second.resolve(name);
							void answerSecond.promise.then(answer);
						} else {
							answer();
						}
					} else if (wire.rm) {
						const removed = made.delete(wire.rm.checkout);
						events.push(`rm ${removed ? "removed" : "not_found"} ${wire.rm.checkout}`);
						sendFrame(
							socket,
							removed
								? { id: wire.id, ok: {} }
								: { id: wire.id, error: { code: "not_found", message: "no such checkout" } },
						);
					} else if (wire.ping) {
						sendFrame(socket, { id: wire.id, ok: {} });
					}
				}
			});
		});
		const listening = Promise.withResolvers<void>();
		listener.on("error", listening.reject);
		listener.listen(socketPath, listening.resolve);
		await listening.promise;
		const savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: socketPath, mount: root });
		const open = ovnfsWorkspace(path.join(root, "ovnfs"));
		const recordPath = path.join(taskIsolationBaseDir(root, agentId), OVNFS_CHECKOUT_FILE);
		const readRecord = async (): Promise<CheckoutRecord | undefined> =>
			(await Bun.file(recordPath)
				.json()
				.catch(() => undefined)) as CheckoutRecord | undefined;
		/** The checkouts named by records moved out of the slot, which `omp worktree clear` reads. */
		const keptCheckouts = async (): Promise<string[]> => {
			const slot = taskIsolationBaseDir(root, agentId);
			const prefix = `${path.basename(slot)}.retained-`;
			const names = (await fs.readdir(path.dirname(slot))).filter(name => name.startsWith(prefix)).sort();
			const kept: string[] = [];
			for (const name of names) {
				const file = path.join(path.dirname(slot), name, OVNFS_CHECKOUT_FILE);
				kept.push(((await Bun.file(file).json()) as CheckoutRecord).checkout);
			}
			return kept;
		};
		let retry: IsolationWorkspace | undefined;
		try {
			const abort = new AbortController();
			const cancelled = isolationRunner.runIsolatedSubprocess({
				baseOptions: {
					cwd: root,
					id: agentId,
					index: 0,
					task: "test",
					keepAlive: false,
					signal: abort.signal,
					agent: { name: "task", description: "task agent", systemPrompt: "test", source: "bundled" },
				},
				context: { repoRoot: root },
				openWorkspace: open,
				agentId,
				mergeMode: "patch",
				artifactsDir: root,
				buildFailureResult: error => ({
					id: agentId,
					index: 0,
					agent: "task",
					agentSource: "bundled",
					task: "test",
					assignment: "test",
					exitCode: 1,
					output: "",
					stderr: String(error),
					error: String(error),
					truncated: false,
					durationMs: 0,
					tokens: 0,
					requests: 0,
				}),
			});
			const old = await first.promise;
			abort.abort("caller cancelled during the checkout");
			expect(await cancelled).toMatchObject({ aborted: true });
			// Frames on the one connection keep their order: the ping's reply says the daemon read the cancel.
			await client.callSocket(socketPath, "ping", {});
			expect(events).toEqual(["cancel"]);

			let fresh: string | undefined;
			let opening: Promise<IsolationWorkspace> | undefined;
			if (retries && !afterSettlement) {
				// A retry of the same agent id opens before the daemon answers the cancelled request. It takes the
				// slot once that request has ended, so this row cannot await it before the answer is let go.
				opening = open(root, agentId);
				// Frames on the one connection keep their order: by this reply the daemon has read all this row sent.
				await client.callSocket(socketPath, "ping", {});
			}

			// The first request ends here: with the daemon's held answer, or with its connection.
			if (unanswered) for (const socket of sockets) socket.destroy();
			answerFirst.resolve();
			if (afterSettlement) {
				await whenLateCleanupSettled();
				await client.callSocket(socketPath, "ping", {});
				expect([...made]).toEqual([old]);
				expect(events.filter(event => event.startsWith("rm"))).toEqual([]);
				opening = open(root, agentId);
			}
			/** How the run that waited for the retry's own request ended. */
			let waiter: string | undefined;
			if (heldRetry) {
				// The first request ended with no answer, so its record is out of the slot. The retry takes the
				// slot and its own request waits at the daemon, which is when a second run of this id asks for it.
				await whenLateCleanupSettled();
				opening = open(root, agentId);
				await second.promise;
				const waiting = open(root, agentId).then(
					workspace => {
						void workspace.cleanup().catch(() => {});
						return "opened";
					},
					(err: unknown) => (err instanceof Error ? err.message : String(err)),
				);
				// Round trips to the daemon, so the waiting run has read the slot's record and waits for the
				// request that wrote it before the daemon answers that request.
				for (let turn = 0; turn < 3; turn++) await client.callSocket(socketPath, "ping", {});
				answerSecond.resolve();
				waiter = await waiting;
			}
			if (opening) {
				retry = await opening;
				fresh = path.basename(retry.dir);
				expect(fresh).not.toBe(old);
			}
			await whenLateCleanupSettled();
			if (mode === "made") {
				expect({ left: [...made], record: await readRecord() }).toEqual({ left: [], record: undefined });
			} else if (mode === "refused") {
				expect({
					left: [...made],
					recorded: await Bun.file(recordPath).exists(),
					removals: events.filter(event => event.startsWith("rm")),
				}).toEqual({ left: [old], recorded: false, removals: [] });
			} else if (mode === "retried") {
				expect({ left: [...made], record: (await readRecord())?.checkout }).toEqual({
					left: [fresh!],
					record: fresh,
				});
			} else if (heldRetry) {
				// The retry's own request wrote the record in the slot. The run that waited for that request may
				// not move its record: the retry has the workspace it made, and the waiting run is told so.
				expect({
					left: [...made],
					record: (await readRecord())?.checkout,
					kept: await keptCheckouts(),
					removals: events.filter(event => event.startsWith("rm")),
					waiter,
				}).toEqual({
					left: [fresh!],
					record: fresh,
					kept: [old],
					removals: [],
					waiter: expect.stringContaining(`belongs to the run of agent id ${JSON.stringify(agentId)}`),
				});
			} else if (unanswered) {
				// The request ended with no answer, so what it made is unknown: its record keeps the name for
				// `omp worktree clear` outside the slot, the retry opens in a slot of its own, and no run sent
				// a removal for a name the daemon never judged.
				expect({
					left: [...made],
					record: (await readRecord())?.checkout,
					kept: await keptCheckouts(),
					removals: events.filter(event => event.startsWith("rm")),
				}).toEqual({ left: afterSettlement ? [old, fresh!] : [fresh!], record: fresh, kept: [old], removals: [] });
			} else {
				// The refusal names an older run's checkout. The retry waits for the request that holds the slot
				// instead of releasing the name in its record, which the daemon has not judged yet, so that run
				// keeps its checkout and nothing was sent to remove it.
				expect({
					left: [...made].sort(),
					record: (await readRecord())?.checkout,
					removals: events.filter(event => event.startsWith("rm")),
				}).toEqual({ left: [old, fresh!].sort(), record: fresh, removals: [] });
			}
		} finally {
			answerFirst.resolve();
			answerSecond.resolve();
			await retry?.cleanup().catch(() => {});
			vi.restoreAllMocks();
			setWorktreesDir(undefined);
			if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = savedEnv;
			for (const socket of sockets) socket.destroy();
			listener.close();
		}
	}

	it("removes the checkout a cancelled request still made", () => check("made"), 20_000);
	it("leaves the checkout an `exists` refusal names, which an older run owns", () => check("refused"), 20_000);
	it("leaves a same-id retry's checkout and its record", () => check("retried"), 20_000);
	it(
		"leaves the older checkout an `exists` refusal names when a same-id retry wants the slot",
		() => check("refused-and-retried"),
		20_000,
	);
	it(
		"keeps the record of a request that ended with no answer when a same-id retry wants the slot",
		() => check("unanswered-and-retried"),
		20_000,
	);
	it(
		"leaves an older checkout alone when the same-ID retry starts after the unknown outcome settles",
		() => check("unanswered-before-retry"),
		20_000,
	);
	it(
		"leaves the retry's record for the retry when a second run of that id waited for its request",
		() => check("waiter-while-held"),
		20_000,
	);
});
