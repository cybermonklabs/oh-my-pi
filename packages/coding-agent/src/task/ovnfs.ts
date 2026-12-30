/**
 * ovnfs checkouts as isolated subagent workspaces, used when `isolation.backend`
 * is auto and the ovnfs binary is found.
 *
 * Instead of cloning the repository, an isolated run works in an ovnfs checkout: a
 * copy-on-write view of the repository served by the ovnfs daemon, ready in
 * milliseconds once the daemon has captured the folder, with its own private git
 * dir. The checkout's capture is the state the run started from, so no baseline
 * is taken when it opens: its patch is ovnfs's `diff` against that capture, and a
 * branch commit reads its baseline from a second checkout on the same capture
 * (`new {base}`), opened only then. A repository with nested repos or
 * submodules, or a daemon without those features, gets the runner's ordinary
 * baseline instead. The checkout is removed when the run ends (or kept, like a
 * native workspace, when its changes could not be captured).
 *
 * `ovnfs start --json` makes sure the daemon runs and reports its admin
 * socket; checkouts are then opened (`new`) and removed (`rm`) over that socket
 * (protocol: {@link callSocket}).
 *
 * Each workspace keeps a record of its checkout ({@link OVNFS_CHECKOUT_FILE}) in the
 * run's task-isolation dir, beside the owner marker, so `omp worktree clear`
 * removes the checkouts of runs that crashed ({@link releaseOvnfsCheckout}).
 * The record stays until removal is confirmed: a failed removal keeps it, and
 * reusing the slot moves it aside instead of deleting it.
 *
 * @example
 * // Picked by the task runner when ovnfs is found and `isolation.backend` is auto:
 * const open = ovnfsWorkspace("/work/ovnfs/bin/ovnfs");
 * const workspace = await open(repoRoot, "AuthRefactor"); // workspace.dir: /work/.tree/agents/omp-authrefactor-1a2b3c
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { callSocket, OvnfsError, type RequestOutcome, type RequestTrack, socketFeatures } from "../ovnfs/client";
import { forgetDaemon, startDaemon } from "../ovnfs/daemon";
import { trackLateCleanup } from "../utils/late-cleanup";
import type { IsolationWorkspace, OpenWorkspace, RetainedWorkspace, WorkspaceStart } from "./isolation-runner";
import { vacateIsolationSlot } from "./isolation-runner";
import {
	captureSlot,
	confirmSlotReclaimable,
	confirmSlotUnchanged,
	ISOLATION_OWNER_FILE,
	readIsolationOwner,
	type SlotHold,
	takeIsolationSlot,
	writeIsolationOwner,
} from "./isolation-ownership";
import { captureIsolationBaseline, taskIsolationBaseDir, type WorktreeBaseline } from "./worktree";

/** Record of the checkout an isolation dir stands for. */
export const OVNFS_CHECKOUT_FILE = ".omp-ovnfs-checkout.json";

/** Contents of {@link OVNFS_CHECKOUT_FILE}. */
interface CheckoutRecord {
	/** ovnfs executable that opened the checkout (it can start the daemon again). */
	command: string;
	checkout: string;
	/** The checkout on the same capture a branch commit reads its baseline from, while it exists. */
	start?: string;
	/**
	 * The `new` request this record was written for, one value per attempt. A run of this process that waited for
	 * the attempt holding the slot ({@link SlotHold.waited}) moves a record with that attempt's token aside rather
	 * than remove its name: the request may have ended with no answer, and its name may be an older run's checkout.
	 */
	token?: string;
	/**
	 * Set once a request that ended with no answer could not move its record out of the slot. No run may then
	 * remove the name by itself: no daemon judged it, so it may be an older run's checkout. `omp worktree clear`
	 * removes what it names.
	 */
	unjudged?: boolean;
}

/** The parts of ovnfs's `new` reply used here. */
interface NewReply {
	checkout: { name: string; path: string; base: string };
	/** How the folder was captured; absent for a checkout from a snapshot. */
	capture?: { root: string; repos: string[] | null };
}

/** The part of ovnfs's `diff` reply used here. */
interface DiffReply {
	patch?: string;
	/** Set by a daemon that wrote `patch` as `git diff --binary` does. */
	binary?: boolean;
}

/** Daemon features a checkout needs to keep its own starting state (`api.Features`). */
const START_FEATURES = ["new.base", "diff.binary"];

/**
 * One operation on the daemon `command` manages, starting it again once if it went away. Once `signal` aborts, the
 * daemon is told to cancel the operation, and the call rejects with `signal.reason`; `track` hears when the daemon
 * ended the operation ({@link callSocket}).
 */
async function call<T>(
	command: string,
	op: string,
	args: object,
	signal?: AbortSignal,
	track?: RequestTrack,
): Promise<T> {
	const { socket } = await startDaemon(command);
	try {
		return await callSocket<T>(socket, op, args, signal, track);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "ECONNREFUSED" && code !== "ENOENT") throw err;
		forgetDaemon(command);
		return callSocket<T>((await startDaemon(command)).socket, op, args, signal, track);
	}
}

/** A checkout name ovnfs accepts (`[a-z0-9][a-z0-9._-]{0,63}`), recognisable as this agent's, unique per run. */
function checkoutName(agentId: string): string {
	const stem = agentId
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.slice(0, 40);
	const suffix = Math.floor(Math.random() * 2 ** 24)
		.toString(16)
		.padStart(6, "0");
	return `omp-${stem || "task"}-${suffix}`;
}

/** Remove a checkout; one already gone counts as removed. */
async function removeCheckout(command: string, checkout: string): Promise<void> {
	try {
		await call(command, "rm", { checkout });
	} catch (err) {
		if (!(err instanceof OvnfsError && err.code === "not_found")) throw err;
	}
}

/**
 * Remove every checkout `dir` records (`checkout` when it records none), then
 * delete `dir`. A removal that cannot be confirmed keeps `dir` and the checkout
 * record in it, so `omp worktree clear` can retry.
 */
async function releaseCheckoutRecord(dir: string, command: string, checkout: string): Promise<void> {
	try {
		if (!(await releaseOvnfsCheckout(dir))) await removeCheckout(command, checkout);
	} catch (err) {
		logger.warn("ovnfs checkout removal failed; `omp worktree clear` retries it", {
			dir,
			checkout,
			error: err instanceof Error ? err.message : String(err),
		});
		return;
	}
	await fs.rm(dir, { recursive: true, force: true });
}

/** The checkout record in `dir`, or `undefined` when there is none to read. */
async function readSlotRecord(dir: string): Promise<CheckoutRecord | undefined> {
	try {
		return (await Bun.file(path.join(dir, OVNFS_CHECKOUT_FILE)).json()) as CheckoutRecord;
	} catch {
		return undefined;
	}
}

/**
 * Record, in the slot `dir`, that the name its record holds is one no daemon judged ({@link CheckoutRecord.unjudged}),
 * while that record is still the one `token` wrote. Best effort: a write that fails leaves the record as it was.
 */
async function markRecordUnjudged(dir: string, token: string): Promise<void> {
	const record = await readSlotRecord(dir);
	if (record?.token !== token) return;
	try {
		await Bun.write(path.join(dir, OVNFS_CHECKOUT_FILE), JSON.stringify({ ...record, unjudged: true }));
	} catch (err) {
		logger.warn("could not mark an unanswered checkout record; `omp worktree clear` removes what it names", {
			dir,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Clean up after a `new` request whose launch was cancelled, once the daemon ended it.
 *
 * A daemon that read the cancel too late still made the checkout and answered: that one is this attempt's, and it
 * goes. A daemon that refused the request (`exists` names an older run's checkout, `canceled` its own stop) made
 * nothing for this attempt, so nothing is removed — a removal by name here would take a checkout that is someone
 * else's. A request cut off with no answer leaves what it made unknown, so its record keeps the name for `omp
 * worktree clear` — beside the slot, not in it: a later run of this id would find that name there and release it,
 * and a name no daemon judged may be an older run's checkout. The slot goes, or the record moves out of it, only
 * while it still stands for this request (`token`): a retry of the same agent id records a token of its own,
 * which this cleanup must leave whole.
 */
async function releaseCancelledCheckout(
	dir: string,
	command: string,
	checkout: string,
	token: string,
	outcome: RequestOutcome | undefined,
): Promise<void> {
	const answered = outcome !== undefined && "reply" in outcome;
	const refused = outcome !== undefined && "error" in outcome && outcome.error instanceof OvnfsError;
	if (!answered && !refused) {
		const mine = await recordsToken(dir, token);
		const preserved = mine ? await vacateIsolationSlot(dir) : undefined;
		// A record that could not leave the slot stays there as one no daemon judged: the next run of this id
		// refuses the slot by name rather than removing what may be an older run's checkout.
		if (mine && preserved === undefined) await markRecordUnjudged(dir, token);
		logger.warn("ovnfs checkout request ended with no answer; `omp worktree clear` removes what it left", {
			dir,
			checkout,
			...(preserved === undefined ? {} : { preserved }),
			...(mine && preserved === undefined ? { unjudged: true } : {}),
		});
		return;
	}
	try {
		if (answered) await removeCheckout(command, checkout);
	} catch (err) {
		logger.warn("ovnfs checkout removal failed; `omp worktree clear` retries it", {
			dir,
			checkout,
			error: err instanceof Error ? err.message : String(err),
		});
		return;
	}
	if (await recordsToken(dir, token)) await fs.rm(dir, { recursive: true, force: true });
}

/**
 * Whether `dir`'s checkout record still stands for the `new` request `token` names: a slot another attempt has
 * taken over records that attempt's own token, and a record without one was written before this field existed.
 */
async function recordsToken(dir: string, token: string): Promise<boolean> {
	try {
		const record = (await Bun.file(path.join(dir, OVNFS_CHECKOUT_FILE)).json()) as CheckoutRecord;
		return record.token === token;
	} catch {
		return false;
	}
}

/** Remove the checkouts `record` names: the start checkout a branch baseline opened, then the checkout itself. */
async function removeRecordedCheckouts(record: CheckoutRecord): Promise<void> {
	if (record.start) await removeCheckout(record.command, record.start);
	await removeCheckout(record.command, record.checkout);
}

/**
 * Remove the ovnfs checkouts a task-isolation dir records and report whether it
 * recorded one. Throws, naming the checkout, when one cannot be removed (the
 * record then stays for a later retry); `omp worktree clear` calls this before
 * deleting the dir, and keeps the dir when it throws.
 */
export async function releaseOvnfsCheckout(dir: string): Promise<boolean> {
	const record = await readSlotRecord(dir);
	if (record === undefined) return false;
	try {
		await removeRecordedCheckouts(record);
	} catch (err) {
		throw new Error(
			`could not remove the ovnfs checkout ${record.checkout}${record.start ? ` or its start checkout ${record.start}` : ""} that ${dir} records: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	return true;
}

/** Whether paths `a` and `b` name the same folder (case-insensitively on Windows). */
function sameFolder(a: string, b: string): boolean {
	const [x, y] = [path.resolve(a), path.resolve(b)];
	return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** An open ovnfs checkout and the isolation dir recording it. */
class OvnfsWorkspace implements IsolationWorkspace {
	readonly start?: WorkspaceStart;

	constructor(
		readonly dir: string,
		/** The task-isolation dir recording the checkout; {@link retain} moves it. */
		public baseDir: string,
		private readonly agentId: string,
		private readonly command: string,
		private readonly checkout: string,
		/** The `new` request this checkout came from; it stays in the record the slot keeps ({@link CheckoutRecord}). */
		private readonly token: string,
		/** The checkout's capture when it is the run's starting state; then no baseline is taken at start. */
		capture: { base: string; repoRoot: string } | undefined,
		/** The slot's lease, held while the workspace is open. */
		private readonly hold: SlotHold,
	) {
		if (capture) {
			this.start = {
				rootPatch: () => this.#rootPatch(),
				baseline: () => this.#baseline(capture.base, capture.repoRoot),
			};
		}
	}

	/**
	 * The checkout's changes since its capture, as `git diff --binary` writes them;
	 * `undefined` when ovnfs leaves storing them to git (a filter, ident or encoding).
	 */
	async #rootPatch(): Promise<string | undefined> {
		let reply: DiffReply;
		try {
			reply = await call<DiffReply>(this.command, "diff", { checkout: this.checkout, binary: true });
		} catch (err) {
			if (err instanceof OvnfsError && err.code === "unsupported") return undefined;
			throw err;
		}
		if (!reply.binary) throw new Error("ovnfs diff did not return a git patch");
		return reply.patch ?? "";
	}

	/**
	 * Read the baseline the run started from in a second checkout on the same
	 * capture, recorded beside the first until it is removed again.
	 */
	async #baseline(base: string, repoRoot: string): Promise<WorktreeBaseline> {
		const start = `${this.checkout}-start`;
		const recordPath = path.join(this.baseDir, OVNFS_CHECKOUT_FILE);
		const record: CheckoutRecord = { command: this.command, checkout: this.checkout, token: this.token };
		await Bun.write(recordPath, JSON.stringify({ ...record, start }));
		// A start checkout an earlier, interrupted call left behind.
		await removeCheckout(this.command, start);
		try {
			const reply = await call<NewReply>(this.command, "new", { base, name: start });
			return await captureIsolationBaseline(reply.checkout.path, repoRoot);
		} finally {
			try {
				await removeCheckout(this.command, start);
				await Bun.write(recordPath, JSON.stringify(record));
			} catch (err) {
				logger.warn("ovnfs start checkout removal failed; `omp worktree clear` retries it", {
					checkout: start,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	/**
	 * The checkout stays where it is; its record leaves the deterministic slot so a later run with this id keeps it. A
	 * record that cannot leave stays, and the next run of this id removes the checkout: the run's error says so.
	 */
	async retain(): Promise<RetainedWorkspace> {
		const slot = this.baseDir;
		let preserved: string | undefined;
		try {
			preserved = await vacateIsolationSlot(slot);
			if (preserved === undefined) {
				logger.warn(
					"a retained ovnfs workspace's record could not be moved out of its slot; the next run of its agent id removes its checkout",
					{ dir: slot, agentId: this.agentId, checkout: this.checkout },
				);
			}
			this.baseDir = preserved ?? slot;
		} finally {
			// This run works in the retained dir now, and no longer in the slot: a later run with this id takes it.
			this.hold.release();
		}
		return { dir: this.dir, sidecarOk: true, ...(preserved === undefined ? { leftInSlot: true } : {}) };
	}

	/**
	 * Remove the checkouts, then their record; a checkout that cannot be removed keeps the record for `omp worktree
	 * clear`. A record that is no longer this run's (a process that does not take the slot's lease wrote it) names
	 * another run's checkout: this run then removes its own checkout by name and leaves the slot as it is.
	 */
	async cleanup(): Promise<void> {
		try {
			if (await recordsToken(this.baseDir, this.token)) {
				await releaseCheckoutRecord(this.baseDir, this.command, this.checkout);
				return;
			}
			logger.warn("an ovnfs workspace's slot records another run's checkout; this run removes only its own", {
				dir: this.baseDir,
				agentId: this.agentId,
				checkout: this.checkout,
			});
			await removeCheckout(this.command, this.checkout);
		} finally {
			this.hold.release();
		}
	}
}

/**
 * The checkout's capture when the run can start from it without a baseline: the
 * daemon serves the needed features, and the capture is of exactly `repoRoot`,
 * one repository without nested repos or submodules (their changes need patches
 * of their own).
 */
async function startingCapture(
	command: string,
	repoRoot: string,
	reply: NewReply,
): Promise<{ base: string; repoRoot: string } | undefined> {
	const capture = reply.capture;
	if (!capture || !sameFolder(capture.root, repoRoot)) return undefined;
	if (capture.repos?.length !== 1 || capture.repos[0] !== "") return undefined;
	const features = await socketFeatures((await startDaemon(command)).socket);
	if (!START_FEATURES.every(feature => features.has(feature))) return undefined;
	return { base: reply.checkout.base, repoRoot };
}

/**
 * Create task-isolation dir `baseDir` and report true, or report false when it
 * already exists (a previous run's slot, to release and empty first). One
 * `mkdir` in the usual case, where no run used the slot before.
 */
async function claimFreeSlot(baseDir: string): Promise<boolean> {
	try {
		await fs.mkdir(baseDir);
		return true;
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code === "EEXIST") return false;
		throw err;
	}
}

/**
 * Make the slot `baseDir` again after this run moved or removed what it held. A slot that is back already was made
 * by a process that does not take the slot's lease: this run takes none of it.
 */
async function remakeSlot(baseDir: string, agentId: string): Promise<void> {
	if (await claimFreeSlot(baseDir)) return;
	throw new Error(
		`ovnfs isolation failed: the slot ${baseDir} came back after the run of agent id ${JSON.stringify(agentId)} cleared it under the slot's lease, so a process that does not take the lease made it; this run takes none of it (set isolation.backend to a native backend to bypass ovnfs)`,
	);
}

/**
 * Make `baseDir` this run's own empty slot, once the run of agent `agentId` holds the slot's lease
 * ({@link takeIsolationSlot}). What another run left in it is read once, and each move or removal acts only on that
 * and checks first that it is still there ({@link confirmSlotUnchanged}). The marker is judged as read: one that names
 * another process that runs, or one in another PID namespace, refuses the slot before anything moves or goes, as does
 * a marker that appeared or changed since that read ({@link confirmSlotReclaimable}).
 *
 * A record of the request of the run this one waited for (`waited`) moves aside: that request may have ended with no
 * answer, and the name it holds may be an older run's checkout. A record of a name no daemon judged
 * ({@link CheckoutRecord.unjudged}) is refused by name. Any other record is a run's that no longer holds the slot:
 * its checkout is removed by name, and reported, or its record moves aside when that removal fails.
 */
async function takeSlot(baseDir: string, agentId: string, waited: string | undefined): Promise<void> {
	if (await claimFreeSlot(baseDir)) return;
	const captured = await captureSlot(baseDir, [ISOLATION_OWNER_FILE, OVNFS_CHECKOUT_FILE]);
	await confirmSlotReclaimable(baseDir, agentId, captured);
	const recordText = captured[OVNFS_CHECKOUT_FILE];
	let record: CheckoutRecord | undefined;
	try {
		record = recordText === undefined ? undefined : (JSON.parse(recordText) as CheckoutRecord);
	} catch {
		record = undefined;
	}
	const moveAside = async (why: string, error?: string): Promise<void> => {
		await confirmSlotUnchanged(baseDir, agentId, captured, "move");
		const preserved = await vacateIsolationSlot(baseDir);
		if (preserved === undefined) {
			throw new Error(
				`ovnfs isolation failed: the slot ${baseDir} of agent id ${JSON.stringify(agentId)} holds the record of the previous checkout ${record?.checkout}, which ${why}${error === undefined ? "" : ` (${error})`}, and that record could not be moved aside; \`omp worktree clear\` removes what it names (set isolation.backend to a native backend to bypass ovnfs)`,
			);
		}
		logger.warn("moved an ovnfs checkout record out of the slot this run takes", {
			dir: baseDir,
			agentId,
			checkout: record?.checkout,
			preserved,
			reason: why,
			...(error === undefined ? {} : { error }),
		});
		await remakeSlot(baseDir, agentId);
	};
	if (record !== undefined && waited !== undefined && record.token === waited) {
		await moveAside("the run this one waited for left there after its request ended");
		return;
	}
	if (record?.unjudged === true) {
		throw new Error(
			`ovnfs isolation failed: the slot ${baseDir} of agent id ${JSON.stringify(agentId)} holds the name ${record.checkout} of a checkout request that ended with no answer and could not be moved aside, so no run may remove it by name; \`omp worktree clear\` removes what it names (set isolation.backend to a native backend to bypass ovnfs)`,
		);
	}
	if (record !== undefined) {
		const owner = await readIsolationOwner(path.join(baseDir, ISOLATION_OWNER_FILE));
		logger.warn("reclaiming an isolation slot a run left behind; its checkout is removed", {
			dir: baseDir,
			agentId,
			checkout: record.checkout,
			...(owner === undefined ? {} : { ownerId: owner.id, ownerPid: owner.pid }),
		});
		await confirmSlotUnchanged(baseDir, agentId, captured, "remove-checkout");
		let failure: string | undefined;
		try {
			await removeRecordedCheckouts(record);
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		}
		if (failure !== undefined) {
			await moveAside("a run that no longer holds the slot left there and whose removal failed", failure);
			return;
		}
	}
	await confirmSlotUnchanged(baseDir, agentId, captured, "remove");
	await fs.rm(baseDir, { recursive: true, force: true });
	await remakeSlot(baseDir, agentId);
}

/**
 * Workspaces that are ovnfs checkouts of the repository, opened through the ovnfs
 * executable `command`. Failures say what is wrong with ovnfs; there is no
 * silent fallback to native isolation. The launch's signal cancels the checkout
 * request: the daemon is told to stop it, and the open rejects at once. The
 * daemon may still finish that checkout before it reads the cancel, so its
 * removal waits for the daemon's answer to the request, after the open. Each
 * attempt holds the slot's lease ({@link takeIsolationSlot}) from before it
 * looks at the slot until its workspace is torn down or retained, or until
 * that late removal has run, so no run removes a checkout another request may own.
 */
export function ovnfsWorkspace(command: string): OpenWorkspace {
	return async (repoRoot, agentId, signal) => {
		const baseDir = taskIsolationBaseDir(repoRoot, agentId);
		const hold = await takeIsolationSlot(baseDir, agentId);
		/** Who gives the slot back once this open returns: the workspace, or the late cleanup of a cancelled request. */
		let handedOff = false;
		try {
			await takeSlot(baseDir, agentId, hold.waited);
			await writeIsolationOwner(baseDir, agentId);
			const checkout = checkoutName(agentId);
			/** This attempt's own name for the slot, which outlives the open in the record. */
			const token = crypto.randomUUID();
			hold.recordRequest(token);
			// The record is written once the daemon is reachable and before `new`
			// returns, so a crash or a lost reply still names the checkout. It is
			// deleted only after removal is confirmed.
			let recorded = false;
			/** The `new` request's life at the daemon ({@link RequestTrack}). */
			const request = { sent: false, ended: Promise.withResolvers<void>() };
			/** How the daemon ended the `new` request, once it did. */
			let outcome: RequestOutcome | undefined;
			const track: RequestTrack = {
				sent: () => {
					request.sent = true;
				},
				ended: ended => {
					outcome = ended;
					request.ended.resolve();
				},
			};
			try {
				await startDaemon(command);
				const record: CheckoutRecord = { command, checkout, token };
				await Bun.write(path.join(baseDir, OVNFS_CHECKOUT_FILE), JSON.stringify(record));
				recorded = true;
				const reply = await call<NewReply>(command, "new", { dir: repoRoot, name: checkout }, signal, track);
				const capture = await startingCapture(command, repoRoot, reply);
				// The slot is this run's while its workspace is open: a sibling session with this id is refused it.
				hold.markOpen();
				handedOff = true;
				return new OvnfsWorkspace(reply.checkout.path, baseDir, agentId, command, checkout, token, capture, hold);
			} catch (err) {
				// `exists` refused the name: that checkout predates this attempt, so
				// only the new local record goes — removing the checkout would
				// delete the older run's work. The slot goes with it while it is
				// still this attempt's.
				const refusedExisting = err instanceof OvnfsError && err.code === "exists";
				if (!recorded) {
					await fs.rm(baseDir, { recursive: true, force: true });
				} else if (refusedExisting) {
					if (await recordsToken(baseDir, token)) await fs.rm(baseDir, { recursive: true, force: true });
				} else if (request.sent && signal?.aborted) {
					// A removal sent now could find nothing and the daemon then finish the
					// checkout: the record stays until the daemon answered `new`, and what
					// the removal may touch follows that answer ({@link releaseCancelledCheckout}).
					// The slot's lease stays with this attempt until then.
					handedOff = true;
					const late = request.ended.promise
						.then(() => releaseCancelledCheckout(baseDir, command, checkout, token, outcome))
						.finally(() => hold.release());
					trackLateCleanup(late, { dir: baseDir, checkout });
				} else if (!(err instanceof OvnfsError)) {
					// The daemon read the request and no answer judged it: a removal by name could take an older run's
					// checkout under the same name, so the record leaves the slot for `omp worktree clear` instead.
					const preserved = (await recordsToken(baseDir, token)) ? await vacateIsolationSlot(baseDir) : undefined;
					if (preserved === undefined) await markRecordUnjudged(baseDir, token);
					logger.warn("ovnfs checkout request lost its reply; `omp worktree clear` removes what it left", {
						dir: baseDir,
						checkout,
						...(preserved === undefined ? { unjudged: true } : { preserved }),
					});
				} else {
					await releaseCheckoutRecord(baseDir, command, checkout);
				}
				throw new Error(
					`ovnfs isolation failed: ${err instanceof Error ? err.message : String(err)} (set isolation.backend to a native backend to bypass ovnfs)`,
				);
			}
		} finally {
			if (!handedOff) hold.release();
		}
	};
}
