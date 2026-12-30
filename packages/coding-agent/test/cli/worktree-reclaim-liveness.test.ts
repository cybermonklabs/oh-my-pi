import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import * as client from "@oh-my-pi/pi-coding-agent/ovnfs/client";
import * as daemon from "@oh-my-pi/pi-coding-agent/ovnfs/daemon";
import * as ownership from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { OVNFS_CHECKOUT_FILE, ovnfsWorkspace } from "@oh-my-pi/pi-coding-agent/task/ovnfs";
import { cleanupIsolation, ensureIsolation, taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { setWorktreesDir, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { dateBeforeBoot, markerText, ownPidNamespace } from "../helpers/isolation-marker";

/**
 * What a run that reclaims a slot, and `omp worktree clear`, may remove of a slot whose marker names a process that
 * does not take the slot's lease (an older build, or a run that lost its lease): such a process writes there, and the
 * lease does not keep it out. The marker is judged as the snapshot the removal acts on holds it; a pid is judged only
 * in the PID namespace it is a pid of, so a marker an older build wrote, which names none, is judged only when it was
 * written before this host booted; and a slot a run holds the lease of is never removed, whatever it looks like.
 */

const work = "uncaptured work of a process that holds no lease";
const command = "/fixture/ovnfs";

/** A worktrees dir and a repository for one row; both go once the row ends. */
async function withRoot(run: (root: string, repo: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reclaim-liveness-"));
	const repo = path.join(root, "repo");
	const savedEnv = process.env.OMP_WORKTREE_DIR;
	setWorktreesDir(path.join(root, "wt"));
	delete process.env.OMP_WORKTREE_DIR;
	try {
		const init = Bun.spawnSync(["git", "init", "-q", repo]);
		if (init.exitCode !== 0) throw new Error(`fixture git init failed: ${init.stderr.toString()}`);
		await run(root, repo);
	} finally {
		vi.restoreAllMocks();
		setWorktreesDir(undefined);
		if (savedEnv !== undefined) process.env.OMP_WORKTREE_DIR = savedEnv;
		await fs.rm(root, { recursive: true, force: true });
	}
}

/** Write the slot's work file, as a process that holds no lease would, and return its path. */
async function makeWork(slot: string): Promise<string> {
	const file = path.join(slot, "m", "delta.txt");
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, work);
	return file;
}

/** A pid that has been spawned and reaped, so `kill(pid, 0)` here reports ESRCH. */
async function deadPid(): Promise<number> {
	const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	return proc.pid;
}

/** A process that runs until its stdin closes. */
function liveProcess() {
	return Bun.spawn([process.execPath, "-e", "await new Response(Bun.stdin.stream()).text()"], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "inherit",
	});
}

/** A PID namespace that is not this process's. */
async function foreignPidNamespace(): Promise<number> {
	return ((await ownPidNamespace()) ?? 4026531836) + 1;
}

/** A copy backend whose start makes the workspace dir and counts its calls. */
function copyBackend() {
	const kind = natives.IsoBackendKind.Rcopy;
	vi.spyOn(natives, "isoResolve").mockResolvedValue({ kind, candidates: [kind], fellBack: false, reason: undefined });
	return vi.spyOn(natives, "isoStart").mockImplementation(async (_kind, _repo, dir) => {
		await fs.mkdir(dir, { recursive: true });
	});
}

/** Open the workspace of agent `id` on `backend`, and report what reached the backend and what was refused. */
async function open(backend: "native" | "ovnfs", repo: string, id: string, slot: string) {
	let opened: { cleanup(): Promise<void> } | undefined;
	let error: string | undefined;
	let backendCalls = 0;
	if (backend === "native") {
		const starts = copyBackend();
		try {
			const handle = await ensureIsolation(repo, id);
			opened = { cleanup: () => cleanupIsolation(handle) };
		} catch (err) {
			error = String(err);
		}
		backendCalls = starts.mock.calls.length;
	} else {
		const ops: string[] = [];
		await Bun.write(
			path.join(slot, OVNFS_CHECKOUT_FILE),
			JSON.stringify({ command, checkout: "fixture-prior-checkout" }),
		);
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: "/fixture/ovnfs.sock", mount: "/fixture/mount" });
		vi.spyOn(client, "callSocket").mockImplementation(
			async <T>(_sock: string, op: string, args: object): Promise<T> => {
				ops.push(op);
				if (op === "rm") return {} as T;
				if (op === "new" && "name" in args) {
					return { checkout: { name: args.name, path: `/fixture/mount/${args.name}` } } as T;
				}
				throw new Error(`unexpected fixture request ${op}`);
			},
		);
		try {
			opened = await ovnfsWorkspace(command)(repo, id);
		} catch (err) {
			error = String(err);
		}
		backendCalls = ops.length;
	}
	return { opened, error, backendCalls };
}

describe("a run that reclaims a slot whose marker names a process that holds no lease", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const backend of ["native", "ovnfs"] as const) {
		// Each mode is when the marker of a process that holds no lease is there, and whether that process runs.
		// `before-snapshot` and `after-judgement`: if this regresses, a marker such a process writes as the run reads the
		// slot, or just after it judged the marker, is not judged, and the run removes that process's work.
		for (const mode of ["live", "reused-pid", "before-snapshot", "after-judgement", "after-snapshot"] as const) {
			it.skipIf(process.platform !== "linux")(`${backend}: ${mode}`, async () => {
				await withRoot(async (_root, repo) => {
					const id = `${backend}-${mode}`;
					const slot = taskIsolationBaseDir(repo, id);
					const marker = path.join(slot, ownership.ISOLATION_OWNER_FILE);
					const file = await makeWork(slot);
					const owner = liveProcess();
					let published = false;
					try {
						const writeMarker = async () =>
							fs.writeFile(
								marker,
								await markerText({
									pid: owner.pid,
									id,
									...(mode === "reused-pid" ? { startToken: "fixture-recycled-pid" } : {}),
								}),
							);
						const publishOnce = async (dir: string) => {
							if (!published && dir === slot) {
								await writeMarker();
								published = true;
							}
						};
						if (mode === "live" || mode === "reused-pid") await writeMarker();
						if (mode === "before-snapshot") {
							const capture = ownership.captureSlot;
							vi.spyOn(ownership, "captureSlot").mockImplementation(async (dir, names) => {
								await publishOnce(dir);
								return capture(dir, names);
							});
						}
						if (mode === "after-judgement") {
							vi.spyOn(ownership.slotTestHooks, "afterSlotSnapshot").mockImplementation(publishOnce);
						}
						if (mode === "after-snapshot") {
							vi.spyOn(ownership.slotTestHooks, "beforeSlotAction").mockImplementation(publishOnce);
						}
						process.kill(owner.pid, 0);
						const { opened, error, backendCalls } = await open(backend, repo, id, slot);
						const workText = await Bun.file(file)
							.text()
							.catch(() => null);
						await opened?.cleanup();
						process.kill(owner.pid, 0);
						if (mode !== "live" && mode !== "reused-pid" && !published) {
							throw new Error(`UNKNOWN: the run never reached the point the ${mode} marker is written at`);
						}
						if (mode === "reused-pid") {
							// The marker's pid now runs another process: the slot is a dead run's, and is reclaimed.
							expect({ opened: !!opened, workText, backendCalls }).toEqual({
								opened: true,
								workText: null,
								backendCalls: backend === "native" ? 1 : 2,
							});
						} else {
							const refusal =
								mode === "after-judgement"
									? "isolation failed: the marker of the slot"
									: mode === "after-snapshot"
										? "changed after"
										: "is in use by another omp process";
							expect({ opened: !!opened, workText, backendCalls, error }).toEqual({
								opened: false,
								workText: work,
								backendCalls: 0,
								error: expect.stringContaining(refusal),
							});
							if (mode === "after-judgement") expect(error).toContain(`${slot} appeared after the run`);
						}
					} finally {
						owner.stdin.end();
						await owner.exited;
					}
				});
			});
		}

		// If this regresses, a run reclaims the slot of a live process in another PID namespace (another container, a
		// run under `unshare --pid`): there its pid answers ESRCH here, as a dead one's does, and its work is removed. A
		// marker an older build wrote names no PID namespace, so its pid may be another namespace's too: written since
		// this host booted, it is refused the same way; written before the boot, its process is gone, and the slot goes.
		// A marker of another namespace is refused however old it is: that namespace may be another kernel's, whose
		// processes this host's boot does not date. The marker that names its own PID namespace is the control: its dead
		// pid is judged, and the slot goes.
		for (const namespace of [
			"foreign",
			"foreign-before-boot",
			"own",
			"older-build-since-boot",
			"older-build-before-boot",
		] as const) {
			const foreign = namespace === "foreign" || namespace === "foreign-before-boot";
			const kept = foreign || namespace === "older-build-since-boot";
			const title = {
				foreign: "keeps by name a slot whose marker names a pid in another PID namespace",
				"foreign-before-boot":
					"keeps by name a slot whose marker names a pid in another PID namespace, written before this host booted",
				own: "reclaims a slot whose marker names a dead pid in its own PID namespace",
				"older-build-since-boot":
					"keeps by name a slot whose marker names a dead pid and no PID namespace, written since this host booted",
				"older-build-before-boot":
					"reclaims a slot whose marker names no PID namespace, written before this host booted",
			}[namespace];
			it.skipIf(process.platform !== "linux")(`${backend}: ${title}`, async () => {
				await withRoot(async (_root, repo) => {
					const id = `${backend}-${namespace}-namespace`;
					const slot = taskIsolationBaseDir(repo, id);
					const file = await makeWork(slot);
					const ownNamespace = await ownPidNamespace();
					if (!foreign && ownNamespace === undefined) {
						throw new Error("UNKNOWN: this process cannot read its PID namespace");
					}
					const pidNamespace = foreign
						? await foreignPidNamespace()
						: namespace === "own"
							? ownNamespace
							: undefined;
					const markerFile = path.join(slot, ownership.ISOLATION_OWNER_FILE);
					await Bun.write(markerFile, JSON.stringify({ pid: await deadPid(), id, pidNamespace }));
					if (namespace.endsWith("before-boot")) await dateBeforeBoot(markerFile);
					const { opened, error, backendCalls } = await open(backend, repo, id, slot);
					const workText = await Bun.file(file)
						.text()
						.catch(() => null);
					await opened?.cleanup();
					if (kept) {
						expect({ opened: !!opened, workText, backendCalls, error }).toEqual({
							opened: false,
							workText: work,
							backendCalls: 0,
							error: expect.stringContaining(
								`the slot ${slot} may be in use by another omp process, which does not hold the slot's lease (the slot's marker names the run of agent id "${id}", pid `,
							),
						});
						expect(error).toContain(
							foreign
								? `in the PID namespace ${pidNamespace}, which is not this process's`
								: "and names no PID namespace (an older build's marker, written since this host booted)",
						);
						expect(error).toContain("once that run is gone, `omp worktree clear --all` removes the slot.");
					} else {
						expect({ opened: !!opened, workText, backendCalls }).toEqual({
							opened: true,
							workText: null,
							backendCalls: backend === "native" ? 1 : 2,
						});
					}
				});
			});
		}
	}

	// If this regresses, a marker records no PID namespace, and a reader in another one judges its pid as its own.
	it.skipIf(process.platform !== "linux")(
		"records the PID namespace of the process that writes a marker",
		async () => {
			await withRoot(async root => {
				const own = await ownPidNamespace();
				if (own === undefined) throw new Error("UNKNOWN: this process cannot read its PID namespace");
				const slot = path.join(root, "slot");
				await fs.mkdir(slot, { recursive: true });
				await ownership.writeIsolationOwner(slot, "records-namespace");
				const marker = await Bun.file(path.join(slot, ownership.ISOLATION_OWNER_FILE)).json();
				expect({ pid: marker.pid, pidNamespace: marker.pidNamespace }).toEqual({
					pid: process.pid,
					pidNamespace: own,
				});
			});
		},
	);
});

describe("omp worktree clear and a slot whose lease a run holds or whose owner it cannot judge", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// If this regresses, `clear --all` removes a slot a run holds the lease of when the slot holds a `.git` file: it is
	// taken for a PR checkout and removed outside the lease.
	for (const kind of ["slot", "checkout-shaped"] as const) {
		for (const held of [true, false]) {
			it(`${held ? "refuses" : "removes"} with --all a ${kind} slot ${held ? "a run holds the lease of" : "no run holds the lease of"}`, async () => {
				await withRoot(async (_root, repo) => {
					const slot = taskIsolationBaseDir(repo, `${kind}-${held}`);
					const file = await makeWork(slot);
					if (kind === "checkout-shaped") {
						await Bun.write(path.join(slot, ".git"), "gitdir: /fixture/prior-registration\n");
					}
					const lease = held ? tryAcquireFileLock(slot, { removeOnRelease: true }) : null;
					if (held && lease === null) throw new Error("UNKNOWN: the fixture could not take the slot's lease");
					vi.spyOn(console, "log").mockImplementation(() => {});
					try {
						const result = await clearWorktrees({ all: true, dryRun: false, json: true });
						const workText = await Bun.file(file)
							.text()
							.catch(() => null);
						expect({ result, workText }).toEqual(
							held
								? { result: { removed: 0, failed: 1 }, workText: work }
								: { result: { removed: 1, failed: 0 }, workText: null },
						);
					} finally {
						lease?.release();
					}
				});
			});
		}
	}

	// If this regresses, `clear --all --dry-run` lists a slot a run holds the lease of as one it would remove, which the
	// real clear refuses.
	it("leaves out of a dry run's removals a slot a run holds the lease of, and names it as refused", async () => {
		await withRoot(async (_root, repo) => {
			const free = taskIsolationBaseDir(repo, "dry-run-free");
			const held = taskIsolationBaseDir(repo, "dry-run-held");
			await makeWork(free);
			await makeWork(held);
			const lease = tryAcquireFileLock(held, { removeOnRelease: true });
			if (lease === null) throw new Error("UNKNOWN: the fixture could not take the slot's lease");
			const messages: string[] = [];
			vi.spyOn(console, "log").mockImplementation(message => {
				messages.push(String(message));
			});
			try {
				await clearWorktrees({ all: true, dryRun: true, json: true });
				const dry = JSON.parse(messages.at(-1) ?? "{}");
				const real = await clearWorktrees({ all: true, dryRun: false, json: true });
				expect({ wouldRemove: dry.wouldRemove, wouldRefuse: dry.wouldRefuse, real }).toEqual({
					wouldRemove: [free],
					wouldRefuse: [held],
					real: { removed: 1, failed: 1 },
				});
			} finally {
				lease.release();
			}
		});
	});

	// If this regresses, `clear` removes the work of a live process in another PID namespace, whose pid answers ESRCH
	// here as a dead one's does, however old its marker is, or of one an older build's marker names with no PID
	// namespace since this host booted, whose pid may be another namespace's. An older build's marker from before the
	// boot names a process that is gone.
	for (const marker of [
		"foreign",
		"foreign-before-boot",
		"own",
		"older-build-since-boot",
		"older-build-before-boot",
	] as const) {
		const foreign = marker === "foreign" || marker === "foreign-before-boot";
		const kept = foreign || marker === "older-build-since-boot";
		const named = {
			foreign: "in another PID namespace",
			"foreign-before-boot": "in another PID namespace, written before this host booted",
			own: "in its own PID namespace",
			"older-build-since-boot": "with no PID namespace, written since this host booted",
			"older-build-before-boot": "with no PID namespace, written before this host booted",
		}[marker];
		it.skipIf(process.platform !== "linux")(
			`${kept ? "keeps by name" : "removes"} a slot whose marker names a pid that answers ESRCH ${named}`,
			async () => {
				await withRoot(async (_root, repo) => {
					const owner = liveProcess();
					const slot = taskIsolationBaseDir(repo, `esrch-${marker}`);
					const leased = taskIsolationBaseDir(repo, `esrch-${marker}-leased`);
					const kill = process.kill.bind(process);
					const messages: string[] = [];
					try {
						const ownNamespace = await ownPidNamespace();
						if (!foreign && ownNamespace === undefined) {
							throw new Error("UNKNOWN: this process cannot read its PID namespace");
						}
						const pidNamespace = foreign
							? await foreignPidNamespace()
							: marker === "own"
								? ownNamespace
								: undefined;
						const slotWork = await makeWork(slot);
						const leasedWork = await makeWork(leased);
						for (const dir of [slot, leased]) {
							const markerFile = path.join(dir, ownership.ISOLATION_OWNER_FILE);
							await Bun.write(
								markerFile,
								JSON.stringify({ pid: owner.pid, id: path.basename(dir), pidNamespace }),
							);
							if (marker.endsWith("before-boot")) await dateBeforeBoot(markerFile);
						}
						const lease = tryAcquireFileLock(leased, { removeOnRelease: true });
						if (lease === null) throw new Error("UNKNOWN: the fixture could not take the slot's lease");
						try {
							// The owner's pid, as a process in another PID namespace sees it: no such process.
							vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
								if (pid !== owner.pid || signal !== 0) return kill(pid, signal);
								throw Object.assign(new Error("the owner's pid is not one of this namespace's"), {
									code: "ESRCH",
								});
							});
							vi.spyOn(console, "log").mockImplementation(message => {
								messages.push(String(message));
							});
							const result = await clearWorktrees({ all: false, dryRun: false, json: true });
							kill(owner.pid, 0);
							const read = (file: string) =>
								Bun.file(file)
									.text()
									.catch(() => null);
							const printed = JSON.parse(messages.at(-1) ?? "{}");
							expect({ result, slot: await read(slotWork), leased: await read(leasedWork) }).toEqual({
								result: kept ? { removed: 0, failed: 0 } : { removed: 1, failed: 0 },
								slot: kept ? work : null,
								leased: work,
							});
							expect(printed.livenessUnknown).toEqual(
								kept
									? [
											{
												path: slot,
												reason: expect.stringContaining(
													foreign
														? `in the PID namespace ${pidNamespace}`
														: "and names no PID namespace (an older build's marker, written since this host booted)",
												),
											},
										]
									: undefined,
							);
							if (kept)
								expect(printed.livenessUnknown[0].reason).toContain("`omp worktree clear --all` removes it");
						} finally {
							lease.release();
						}
					} finally {
						owner.stdin.end();
						await owner.exited;
					}
				});
			},
		);
	}

	// The case a pod meets: a live process in a nested PID namespace (`unshare --pid`) runs `clear` over slots this
	// process marked. Where the host refuses `unshare` (a sandbox without user namespaces), the row does not run.
	const canUnshare =
		process.platform === "linux" &&
		Bun.spawnSync(["unshare", "--user", "--map-root-user", "--pid", "--fork", "true"], {
			stdout: "ignore",
			stderr: "ignore",
		}).exitCode === 0;
	it.skipIf(!canUnshare)(
		"keeps, from a nested PID namespace, a slot whose marker names a live process outside it",
		async () => {
			await withRoot(async (_root, repo) => {
				const marked = taskIsolationBaseDir(repo, "outer-namespace-marker");
				const leased = taskIsolationBaseDir(repo, "outer-namespace-lease");
				const markedWork = await makeWork(marked);
				const leasedWork = await makeWork(leased);
				await ownership.writeIsolationOwner(marked, "outer-namespace-marker");
				await ownership.writeIsolationOwner(leased, "outer-namespace-lease");
				const lease = tryAcquireFileLock(leased, { removeOnRelease: true });
				if (lease === null) throw new Error("UNKNOWN: the fixture could not take the slot's lease");
				try {
					const moduleName = JSON.stringify(
						Bun.resolveSync("@oh-my-pi/pi-coding-agent/cli/worktree-cli", import.meta.dir),
					);
					const source = `
						import { clearWorktrees } from ${moduleName};
						const outside = Number(process.env.OMP_TEST_OUTER_PID);
						let seen = "visible";
						try { process.kill(outside, 0); } catch (err) { seen = err.code; }
						const result = await clearWorktrees({ all: false, dryRun: false, json: true });
						console.error("namespace-witness " + JSON.stringify({ localPid: process.pid, outside: seen, result }));
					`;
					const child = Bun.spawnSync(
						["unshare", "--user", "--map-root-user", "--pid", "--fork", process.execPath, "-e", source],
						{
							env: {
								...process.env,
								OMP_WORKTREE_DIR: path.dirname(marked),
								OMP_TEST_OUTER_PID: String(process.pid),
							},
						},
					);
					const stderr = child.stderr.toString();
					const reading = stderr.split("\n").find(line => line.startsWith("namespace-witness "));
					if (child.exitCode !== 0 || reading === undefined) {
						throw new Error(`UNKNOWN: the nested namespace run did not report (${child.exitCode}): ${stderr}`);
					}
					const read = (file: string) =>
						Bun.file(file)
							.text()
							.catch(() => null);
					expect({
						witness: JSON.parse(reading.slice("namespace-witness ".length)),
						marked: await read(markedWork),
						leased: await read(leasedWork),
					}).toEqual({
						witness: { localPid: 1, outside: "ESRCH", result: { removed: 0, failed: 0 } },
						marked: work,
						leased: work,
					});
				} finally {
					lease.release();
				}
			});
		},
		// A second bun loads the command's module graph cold in the nested namespace.
		60_000,
	);
});
