/**
 * Temporary subagent leases: the directories that subagents of a parent without a session file write
 * into (`<tmpdir>/omp-task-<sf>`, `omp-eval-agent-<sf>`, the vibe runtime's `omp-vibe-<sf>`). A lease
 * holds the published `<id>.md` (`agent://<id>`), the transcript (`history://<id>`, revival), tool
 * artifacts, isolation patches and nested children. Its transcripts are files in it under every
 * configured session store (`temporaryLeaseStorage` in session/session-storage.ts), so removing the
 * folder reclaims all of it.
 *
 * Nothing in omp removes a lease: a parked agent, a published result, a late write or a reader can each
 * still need it, and no signal in the process proves them all done. A lease stays until whatever cleans
 * the host's temporary directory removes it (on the devbox, the session cleaner that removes a dead
 * session's temporary root; in a pod, the pod's replacement). A lease that passes 1 GiB, and then each
 * doubling, is logged by path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent, logger, Snowflake } from "@oh-my-pi/pi-utils";
import { artifactsDirsOwnedBy, registerArtifactsDir } from "../internal-urls/registry-helpers";
import { isTemporaryLeaseName } from "../session/session-storage";

export type TemporaryLeasePrefix = "omp-task" | "omp-eval-agent" | "omp-vibe";

const CREATE_TRIES = 8;
const SIZE_CHECK_MS = 60_000;
const SIZE_THRESHOLD_BYTES = 2 ** 30;
/** Directories one size walk lists and entries it reads, across all leases; see {@link walkLeaseSizes} for where the next one starts. */
const SIZE_ENTRY_BUDGET = 20_000;
/** Entries a listing reads from the operating system at a time, where the runtime honours it (Node; not Bun 1.4.5). */
const LISTING_BUFFER_ENTRIES = 64;

interface Lease {
	readonly dir: string;
	readonly unregister: () => void;
	/** Next size, in bytes, whose crossing is logged; set by the first walk. */
	nextReport?: number;
	/** Whether its size was logged as a lower bound ({@link logLowerBound}). */
	partialLogged: boolean;
}

const leases = new Map<string, Lease>();
let sizeTimer: NodeJS.Timeout | undefined;
let sizeWalk: Promise<void> | undefined;
/** Position in {@link leases} where the next size walk starts. */
let walkCursor = 0;

/** Make `<tmpdir>/<prefix>-<sf>` exclusively: a Snowflake is not unique across processes, a failed `mkdir` is. */
function makeLeaseDir(prefix: TemporaryLeasePrefix): string {
	const root = os.tmpdir();
	for (let attempt = 0; attempt < CREATE_TRIES; attempt++) {
		const dir = path.join(root, `${prefix}-${Snowflake.next()}`);
		try {
			fs.mkdirSync(dir);
			return dir;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	throw new Error(`Could not make a temporary subagent lease in ${root}: ${CREATE_TRIES} names were taken`);
}

interface SizeWalk {
	/** Allocated bytes counted; a lower bound when `partial`. */
	bytes: number;
	/** Part of the lease was not counted: the entry budget ran out in it, or a directory or entry in it could not be read. */
	partial: boolean;
	/** The entry budget ran out in this lease. */
	spent: boolean;
}

/**
 * Allocated bytes under `dir`, by `lstat` (no symlink is followed). Each directory listed, the lease root included,
 * costs one unit of `budget.entries`, and so does each entry taken from a listing. The budget is checked before a
 * directory is opened and before each entry is taken from its iterator (`opendir`), so an empty lease costs a unit
 * and a wide directory gives no more entries than the budget has left. Bun's `Dir` lists a directory whole on its
 * first read (Bun 1.4.5), so one wide directory still costs one full listing there; Node reads it in
 * {@link LISTING_BUFFER_ENTRIES}-entry batches.
 */
async function allocatedSize(dir: string, budget: { entries: number }): Promise<SizeWalk> {
	let bytes = 0;
	let unreadable = false;
	const pending = [dir];
	while (pending.length > 0) {
		if (budget.entries <= 0) return { bytes, partial: true, spent: true };
		budget.entries--;
		const current = pending.pop() as string;
		let listing: fs.Dir;
		try {
			listing = await fs.promises.opendir(current, { bufferSize: LISTING_BUFFER_ENTRIES });
		} catch {
			unreadable = true;
			continue;
		}
		try {
			for (;;) {
				if (budget.entries <= 0) return { bytes, partial: true, spent: true };
				const entry = await listing.read();
				if (!entry) break;
				budget.entries--;
				const child = path.join(current, entry.name);
				try {
					const stat = await fs.promises.lstat(child);
					bytes += stat.blocks * 512;
					if (stat.isDirectory()) pending.push(child);
				} catch (error) {
					// An entry removed since the listing has nothing left to count; one that cannot be read stays
					// uncounted.
					if (!isEnoent(error)) unreadable = true;
				}
			}
		} catch {
			unreadable = true;
		} finally {
			await listing.close().catch(() => {});
		}
	}
	return { bytes, partial: unreadable, spent: false };
}

/**
 * The largest of `next`, `2 * next`, `4 * next`, ... that `bytes` reached, and the one after it. A lease that grew
 * past several of them between two walks is logged once, at the highest it passed; the ones below it get no line.
 */
function crossed(bytes: number, next: number): { report: number; next: number } | undefined {
	if (bytes < next) return undefined;
	let report = next;
	while (report * 2 <= bytes) report *= 2;
	return { report, next: report * 2 };
}

const formatGiB = (bytes: number): string => `${Number((bytes / 2 ** 30).toFixed(3))}`;

/** Log, once for each lease, that its size is a lower bound. */
function logLowerBound(lease: Lease, message: string, fields: Record<string, unknown>): void {
	if (lease.partialLogged) return;
	lease.partialLogged = true;
	logger.warn(message, { path: lease.dir, ...fields });
}

/**
 * Walk this thread's leases from {@link walkCursor}, logging each that crossed its next size. The entry
 * budget is shared: the walk stops in the lease that spends it, and the next walk starts at that lease, or
 * at the one after it when that lease alone takes the whole budget (its size is then a lower bound). A lease
 * with a directory or entry the walk could not read is logged as a lower bound, and the walk goes on.
 */
async function walkLeaseSizes(thresholdBytes: number, entryBudget: number): Promise<void> {
	const all = [...leases.values()];
	if (all.length === 0) return;
	const start = walkCursor % all.length;
	const budget = { entries: entryBudget };
	for (let step = 0; step < all.length; step++) {
		const index = (start + step) % all.length;
		const lease = all[index];
		const walk = await allocatedSize(lease.dir, budget);
		const hit = crossed(walk.bytes, lease.nextReport ?? thresholdBytes);
		if (hit) {
			lease.nextReport = hit.next;
			logger.warn(`Temporary subagent lease passed ${formatGiB(hit.report)} GiB`, {
				path: lease.dir,
				ownerPid: process.pid,
				bytes: walk.bytes,
			});
		} else {
			lease.nextReport ??= thresholdBytes;
		}
		if (!walk.spent) {
			if (walk.partial) {
				const message =
					"Temporary subagent lease has a directory or entry the size walk could not read; its size is a lower bound";
				logLowerBound(lease, message, {});
			}
			continue;
		}
		if (step > 0) {
			walkCursor = index;
			return;
		}
		logLowerBound(
			lease,
			"Temporary subagent lease size walk stopped at its entry budget; its size is a lower bound",
			{
				entryBudget,
			},
		);
		walkCursor = index + 1;
		return;
	}
	walkCursor = 0;
}

/**
 * Log each lease of this thread that passed `thresholdBytes` (1 GiB), then each doubling, by its path.
 * Only a log line: it never removes or holds. One walk at a time; a call during a walk joins it.
 */
export function reportLeaseSizes(options: { thresholdBytes?: number; entryBudget?: number } = {}): Promise<void> {
	sizeWalk ??= walkLeaseSizes(options.thresholdBytes ?? SIZE_THRESHOLD_BYTES, options.entryBudget ?? SIZE_ENTRY_BUDGET)
		.catch(error => logger.warn("Temporary subagent lease size walk failed", { error: String(error) }))
		.finally(() => {
			sizeWalk = undefined;
		});
	return sizeWalk;
}

/**
 * Make a temporary lease under the system temporary directory, registered for `agent://` and `history://`
 * lookups for the life of the process. `ownerSessionId` is the session that leased it, whose lookups search
 * it first.
 */
export function createTemporaryLease(prefix: TemporaryLeasePrefix, options: { ownerSessionId?: string } = {}): string {
	const dir = makeLeaseDir(prefix);
	leases.set(dir, {
		dir,
		unregister: registerArtifactsDir(dir, { ownerSessionId: options.ownerSessionId }),
		partialLogged: false,
	});
	if (!sizeTimer) {
		sizeTimer = setInterval(() => void reportLeaseSizes(), SIZE_CHECK_MS);
		sizeTimer.unref();
	}
	return dir;
}

/**
 * The temporary leases whose agents a lookup from a caller reads before any other directory's: the leases
 * its session made (`sessionId`, given only for a caller without a session file), and the lease its tree's
 * root transcript sits in (`rootSessionFile`: a subagent of such a caller, whose tree has no transcript above
 * the lease). The second is found by name, since the lease may be registered on another thread.
 */
export function callerTemporaryLeases(caller: { sessionId?: string; rootSessionFile?: string }): string[] {
	const dirs = caller.sessionId ? artifactsDirsOwnedBy(caller.sessionId) : [];
	if (caller.rootSessionFile) {
		const dir = path.dirname(path.resolve(caller.rootSessionFile));
		if (isTemporaryLeaseName(path.basename(dir)) && !dirs.includes(dir)) dirs.push(dir);
	}
	return dirs;
}

/** Tests only: forget this thread's leases and size state, without removing anything. */
export function resetTemporaryLeasesForTests(): void {
	for (const lease of leases.values()) lease.unregister();
	leases.clear();
	walkCursor = 0;
	clearInterval(sizeTimer);
	sizeTimer = undefined;
}

/** Tests only: this thread's leases. */
export function temporaryLeasesForTests(): string[] {
	return [...leases.keys()];
}
