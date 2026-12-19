/**
 * The Vibe lifecycle records of a parent session's journal, and the core session reducer the Vibe runtime reads them
 * through ({@link vibeLifecycleReducer}): a resume record keeps every worker, each stopped one compact, so restoring the
 * workers of a session read from its newest compaction on, and reserving their ids, read no entry before the cut.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { fullReadSessionReducer, pastReducerBound, type SessionReducer } from "../session/session-reducers";
import {
	parseLifecycleEvent,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeLifecycleEvent,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
} from "./lifecycle";

/**
 * Bytes of the kept scopes' sizes ({@link VibeScopeRecords.bytes}) a stored state keeps, a small part of a resume
 * record's 256 KiB: about 860 stopped workers at about 19 bytes each, or about 85 workers without a tombstone at about
 * 190 bytes each.
 */
const KEPT_BYTES = 16 * 1024;
/** Flag of a stopped worker: its newest spawn record names its transcript `<id>.jsonl`, which a restore marks killed. */
const STOPPED_SPAWNED = 1;
/** Flag of a stopped worker: its tombstone is a mode exit's, which a `tombstone-revoked` record undoes. */
const STOPPED_MODE_EXIT = 2;

/** The parent scope of a lifecycle record: the agent that owns the worker, and the session it was spawned in. */
export interface VibeLifecycleScope {
	ownerId: string;
	parentSessionId: string;
}

/** The fields of a spawn record besides those every lifecycle record holds. */
type VibeSpawnFields = Pick<VibeSpawnLifecycleEvent, "cli" | "agent" | "childSessionFile" | "createdAt">;

/** A worker as the branch's records leave it, from its newest spawn record on the branch on. */
interface VibeBranchWorker {
	spawn: VibeSpawnFields;
	/** {@link VibeLifecycleState.count} at its first spawn record on the branch. */
	at: number;
	turnCount: number;
	lastActivityAt: number;
	inFlight: boolean;
	tombstoneReason?: VibeTombstoneReason;
}

/** A worker stored whole: one without a tombstone, or one that got its tombstone since the state's last bound. */
interface VibeWorkerRecords {
	id: string;
	/** Set while its newest spawn record in the file names its transcript `<id>.jsonl`. */
	spawned?: true;
	/**
	 * Its tombstone reason after every record in the file, with {@link VibeLifecycleState.count} at the record that gave
	 * it one while it had none.
	 */
	terminal?: { reason: VibeTombstoneReason; at: number };
	branch?: VibeBranchWorker;
}

/**
 * A worker a bound stored compact because it had a tombstone: its id, and its {@link STOPPED_SPAWNED} and
 * {@link STOPPED_MODE_EXIT} flags. Its branch state is gone: a restore never reads it of a stopped worker.
 */
type VibeStoppedWorker = [id: string, flags: number];

/** The workers of one parent scope. */
interface VibeScopeRecords extends VibeLifecycleScope {
	/** Its workers stored whole, in the order of their first records. */
	workers: VibeWorkerRecords[];
	/** Its workers stored compact, in the order they got their tombstones. */
	stopped: VibeStoppedWorker[];
	/**
	 * Its size: the JSON bytes of each worker as a bound stores it, whole, or compact where it has a tombstone
	 * ({@link workerBytes}). A bound leaves it as it is, so a fold on from a bound and a fold from every entry hold the
	 * same size after each record.
	 */
	bytes: number;
	/** {@link VibeLifecycleState.count} at its newest record: the scope touched longest ago is dropped first. */
	last: number;
}

/** State of {@link vibeLifecycleReducer}. */
export interface VibeLifecycleState {
	/** Each scope a record names and no step dropped, in the order of their first records. */
	scopes: VibeScopeRecords[];
	/** The lifecycle records folded: it orders the workers' tombstones and branch spawns as the runtime reads them. */
	count: number;
	/**
	 * The scopes ({@link scopeKey}) a step dropped, sorted: touched longest ago first while the kept scopes' sizes passed
	 * {@link KEPT_BYTES}, or one a `tombstone-revoked` record brought a stopped worker back in, whose branch state its
	 * compact form dropped ({@link revived}).
	 */
	dropped: string[];
	/**
	 * In memory only, the workers of dropped scopes the state still holds, kept up to date by their later records: every
	 * dropped scope's in a fold from every entry, which a read of one answers from. A bound leaves them out, so a fold on
	 * from it holds those it drops later only.
	 */
	held?: VibeScopeRecords[];
	/**
	 * Set, in memory only, when a `tombstone-revoked` record brought a stopped worker back: a fold from every entry keeps
	 * that worker whole, so this state is not exact.
	 */
	revived?: true;
}

/** A worker spawned on the branch, as its records there leave it. */
export interface VibeRestoreCandidate {
	spawn: VibeSpawnLifecycleEvent;
	turnCount: number;
	lastActivityAt: number;
	inFlight: boolean;
	tombstoneReason?: VibeTombstoneReason;
}

/** The workers of one parent scope as its lifecycle records leave them: what a restore, a spawn and a kill read. */
export interface VibeLifecycle {
	/** Every worker id a record of the scope names, sorted. */
	ids: string[];
	/**
	 * The workers with a tombstone after every record of the file, in the order they got one; `spawned` where their
	 * newest spawn record names their transcript `<id>.jsonl`.
	 */
	terminal: { id: string; spawned: boolean }[];
	/** The workers spawned on the branch and without a tombstone, in the order of their first spawn record on it. */
	candidates: VibeRestoreCandidate[];
}

function scopeKey(scope: VibeLifecycleScope): string {
	return `${scope.ownerId}\u0000${scope.parentSessionId}`;
}

/** The flags `worker`, stored whole with a tombstone of `reason`, takes when a bound stores it compact. */
function stoppedFlags(worker: VibeWorkerRecords, reason: VibeTombstoneReason): number {
	return (worker.spawned ? STOPPED_SPAWNED : 0) | (reason === "mode-exit" ? STOPPED_MODE_EXIT : 0);
}

/** The bytes `worker` adds to its scope's {@link VibeScopeRecords.bytes}: as a bound stores it. */
function workerBytes(worker: VibeWorkerRecords): number {
	const stored = worker.terminal ? [worker.id, stoppedFlags(worker, worker.terminal.reason)] : worker;
	return Buffer.byteLength(JSON.stringify(stored));
}

/** {@link vibeLifecycleReducer}'s step of `event` (of the entry written at `timestamp`) on a worker stored whole. */
function foldWorker(
	worker: VibeWorkerRecords,
	event: VibeLifecycleEvent,
	timestamp: string,
	onPath: boolean,
	count: number,
): void {
	let spawn: VibeSpawnFields | undefined;
	if (event.action === "spawn") {
		const { cli, agent, childSessionFile, createdAt } = event;
		spawn = { cli, agent, childSessionFile, createdAt };
		if (childSessionFile === `${event.id}.jsonl`) worker.spawned = true;
		else delete worker.spawned;
	} else if (event.action === "tombstone") {
		worker.terminal = { reason: event.reason, at: worker.terminal?.at ?? count };
	} else if (event.action === "tombstone-revoked" && worker.terminal?.reason === "mode-exit") {
		delete worker.terminal;
	}
	if (!onPath) return;
	const time = Date.parse(timestamp);
	if (spawn) {
		worker.branch = {
			spawn,
			at: worker.branch?.at ?? count,
			turnCount: 0,
			lastActivityAt: Number.isFinite(time) ? time : spawn.createdAt,
			inFlight: false,
		};
		return;
	}
	const branch = worker.branch;
	if (!branch) return;
	if (Number.isFinite(time)) branch.lastActivityAt = time;
	if (event.action === "turn-started" && event.turn >= branch.turnCount) {
		branch.turnCount = event.turn;
		branch.inFlight = true;
	} else if (event.action === "turn-settled" && event.turn >= branch.turnCount) {
		branch.turnCount = event.turn;
		branch.inFlight = false;
	} else if (event.action === "tombstone") {
		branch.tombstoneReason = event.reason;
	} else if (event.action === "tombstone-revoked" && branch.tombstoneReason === "mode-exit") {
		delete branch.tombstoneReason;
	}
}

function isWorkerRecords(value: unknown): value is VibeWorkerRecords {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		(value.spawned === undefined || value.spawned === true) &&
		(value.terminal === undefined ||
			(isRecord(value.terminal) &&
				typeof value.terminal.reason === "string" &&
				Number.isSafeInteger(value.terminal.at))) &&
		(value.branch === undefined ||
			(isRecord(value.branch) &&
				isRecord(value.branch.spawn) &&
				Number.isSafeInteger(value.branch.at) &&
				typeof value.branch.turnCount === "number" &&
				typeof value.branch.lastActivityAt === "number" &&
				typeof value.branch.inFlight === "boolean"))
	);
}

function isScopeRecords(value: unknown): value is VibeScopeRecords {
	return (
		isRecord(value) &&
		typeof value.ownerId === "string" &&
		typeof value.parentSessionId === "string" &&
		Array.isArray(value.workers) &&
		value.workers.every(isWorkerRecords) &&
		Array.isArray(value.stopped) &&
		value.stopped.every(
			worker =>
				Array.isArray(worker) &&
				worker.length === 2 &&
				typeof worker[0] === "string" &&
				Number.isSafeInteger(worker[1]),
		) &&
		Number.isSafeInteger(value.bytes) &&
		Number.isSafeInteger(value.last)
	);
}

/**
 * {@link vibeLifecycleReducer}'s step of `event` (of `entry`) on `scope`'s workers, its size and its newest record;
 * false, changing nothing, where it is a revoke of a stopped worker's mode-exit tombstone, which brings back a worker
 * whose branch state its compact form dropped.
 */
function foldScope(
	scope: VibeScopeRecords,
	event: VibeLifecycleEvent,
	entry: SessionEntry,
	onPath: boolean,
	count: number,
): boolean {
	const worker = scope.workers.find(item => item.id === event.id);
	let delta: number;
	if (worker) {
		const before = workerBytes(worker);
		foldWorker(worker, event, entry.timestamp, onPath, count);
		delta = workerBytes(worker) - before;
	} else {
		const at = scope.stopped.findIndex(([id]) => id === event.id);
		if (at < 0) {
			const added: VibeWorkerRecords = { id: event.id };
			scope.workers.push(added);
			foldWorker(added, event, entry.timestamp, onPath, count);
			delta = workerBytes(added);
		} else {
			const before = scope.stopped[at]!;
			let flags = before[1];
			if (event.action === "spawn") {
				const spawned = event.childSessionFile === `${event.id}.jsonl`;
				flags = spawned ? flags | STOPPED_SPAWNED : flags & ~STOPPED_SPAWNED;
			} else if (event.action === "tombstone") {
				flags = event.reason === "mode-exit" ? flags | STOPPED_MODE_EXIT : flags & ~STOPPED_MODE_EXIT;
			} else if (event.action === "tombstone-revoked" && (flags & STOPPED_MODE_EXIT) !== 0) {
				return false;
			}
			const after: VibeStoppedWorker = [event.id, flags];
			scope.stopped[at] = after;
			delta = Buffer.byteLength(JSON.stringify(after)) - Buffer.byteLength(JSON.stringify(before));
		}
	}
	scope.bytes += delta;
	scope.last = count;
	return true;
}

/**
 * The Vibe lifecycle records of the file, by scope and worker: each worker's tombstone across the file and whether its
 * newest spawn record names its transcript, and how the branch's records leave a worker without a tombstone, as
 * `VibeSessionRegistry.rehydrate`, a spawn's id reservation and a kill's tombstone check read them. A stored state
 * keeps each worker with a tombstone compact (its id and two flags), and the others whole. When a record takes the kept
 * scopes' sizes past {@link KEPT_BYTES}, its step drops the scopes touched longest ago until they fit, so a scope in use
 * stays. A stored state holds no dropped scope, and a fold on from it counts a dropped scope's later records in `count`
 * only and reads it past the bound; a fold from every entry still holds the dropped scopes in memory ({@link
 * VibeLifecycleState.held}) and answers for them. A state folded on from a bound stores as the state a fold from every
 * entry stores, but where a record brought a compact worker back (a `tombstone-revoked` record of its mode-exit
 * tombstone): that drops its scope and is not exact.
 */
export const vibeLifecycleReducer: SessionReducer<VibeLifecycleState, VibeLifecycle, VibeLifecycleScope> = {
	id: "core.vibe-lifecycle",
	version: 4,
	scope: "file",
	retains:
		"per scope, each worker with a tombstone as its id, whether its newest spawn record names its transcript and " +
		"whether the tombstone is a mode exit's, in tombstone order, each other worker's newest spawn naming, tombstone " +
		"and branch state, the scope's size and the place of its newest record; when a record takes the kept scopes' " +
		`sizes past ${KEPT_BYTES} bytes the scopes touched longest ago are dropped until they fit, and the keys of the ` +
		"dropped scopes",
	init: () => ({ scopes: [], count: 0, dropped: [] }),
	step(state, entry, { onPath }) {
		if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) return;
		const event = parseLifecycleEvent(entry.data);
		if (!event) return;
		state.count++;
		const key = scopeKey(event);
		let scope = state.scopes.find(item => scopeKey(item) === key);
		if (!scope && state.dropped.includes(key)) {
			const held = state.held?.find(item => scopeKey(item) === key);
			if (held && !foldScope(held, event, entry, onPath, state.count))
				state.held!.splice(state.held!.indexOf(held), 1);
			return;
		}
		if (!scope) {
			scope = {
				ownerId: event.ownerId,
				parentSessionId: event.parentSessionId,
				workers: [],
				stopped: [],
				bytes: 0,
				last: 0,
			};
			state.scopes.push(scope);
		}
		if (!foldScope(scope, event, entry, onPath, state.count)) {
			state.scopes.splice(state.scopes.indexOf(scope), 1);
			state.dropped.push(key);
			state.dropped.sort();
			state.revived = true;
			return;
		}
		// Decided at every step, not in `bound`: a fold on from a bound and a fold from every entry pass through the same
		// states, so they drop the same scopes, and a record built on the previous one equals the build from every entry.
		let kept = state.scopes.reduce((sum, item) => sum + item.bytes, 0);
		if (kept <= KEPT_BYTES) return;
		while (kept > KEPT_BYTES) {
			const oldest = state.scopes.reduce((a, b) => (b.last < a.last ? b : a));
			state.scopes.splice(state.scopes.indexOf(oldest), 1);
			state.dropped.push(scopeKey(oldest));
			(state.held ??= []).push(oldest);
			kept -= oldest.bytes;
		}
		state.dropped.sort();
	},
	bound(state) {
		return {
			scopes: state.scopes.map((scope): VibeScopeRecords => {
				const tombstoned = scope.workers
					.flatMap(worker => (worker.terminal ? [{ worker, terminal: worker.terminal }] : []))
					.sort((a, b) => a.terminal.at - b.terminal.at);
				return {
					ownerId: scope.ownerId,
					parentSessionId: scope.parentSessionId,
					workers: scope.workers.filter(worker => !worker.terminal),
					stopped: [
						...scope.stopped,
						...tombstoned.map(({ worker, terminal }): VibeStoppedWorker => [
							worker.id,
							stoppedFlags(worker, terminal.reason),
						]),
					],
					bytes: scope.bytes,
					last: scope.last,
				};
			}),
			count: state.count,
			dropped: [...state.dropped],
		};
	},
	exact: state => state.revived !== true,
	read(state, _now, scope) {
		const key = scopeKey(scope);
		const records =
			state.scopes.find(item => scopeKey(item) === key) ?? state.held?.find(item => scopeKey(item) === key);
		if (!records) {
			if (!state.dropped.includes(key)) return { ids: [], terminal: [], candidates: [] };
			throw pastReducerBound(
				vibeLifecycleReducer,
				`the workers of ${scope.ownerId} in session ${scope.parentSessionId}, a scope the state dropped`,
			);
		}
		const tombstoned = records.workers
			.flatMap(worker => (worker.terminal ? [{ worker, at: worker.terminal.at }] : []))
			.sort((a, b) => a.at - b.at);
		const live = records.workers
			.flatMap(worker => (!worker.terminal && worker.branch ? [{ id: worker.id, branch: worker.branch }] : []))
			.sort((a, b) => a.branch.at - b.branch.at);
		return {
			ids: [...records.stopped.map(([id]) => id), ...records.workers.map(worker => worker.id)].sort(),
			terminal: [
				...records.stopped.map(([id, flags]) => ({ id, spawned: (flags & STOPPED_SPAWNED) !== 0 })),
				...tombstoned.map(({ worker }) => ({ id: worker.id, spawned: worker.spawned === true })),
			],
			candidates: live.map(({ id, branch }) => ({
				spawn: {
					version: VIBE_LIFECYCLE_VERSION,
					id,
					ownerId: records.ownerId,
					parentSessionId: records.parentSessionId,
					action: "spawn",
					...branch.spawn,
				},
				turnCount: branch.turnCount,
				lastActivityAt: branch.lastActivityAt,
				inFlight: branch.inFlight,
				...(branch.tombstoneReason && { tombstoneReason: branch.tombstoneReason }),
			})),
		};
	},
	validate: (state): state is VibeLifecycleState =>
		isRecord(state) &&
		Array.isArray(state.scopes) &&
		state.scopes.every(isScopeRecords) &&
		Number.isSafeInteger(state.count) &&
		Array.isArray(state.dropped) &&
		state.dropped.every(scope => typeof scope === "string") &&
		(state.revived === undefined || state.revived === true),
};

/** A parent session's journal, as the Vibe runtime reads its lifecycle records. */
export type VibeJournal = Pick<SessionManager, "getEntries" | "getBranch"> &
	Partial<Pick<SessionManager, "readReducer" | "withHistory">>;

/** Whether `journal` reads session reducers: a session manager, which may hold the journal from a cut on. */
function readsReducers(
	journal: VibeJournal,
): journal is VibeJournal & Pick<SessionManager, "readReducer" | "withHistory"> {
	return journal.readReducer !== undefined && journal.withHistory !== undefined;
}

/**
 * The lifecycle records of `scope` in `journal`, through {@link vibeLifecycleReducer}: of a journal read from its newest
 * compaction's cut on, from the resume record's state and the entries from the cut on, and from every entry only where
 * that read reaches past the bound, a load counted by the read's reason. A journal that reads no reducer holds every
 * entry, and they are folded.
 */
export async function readVibeLifecycle(journal: VibeJournal, scope: VibeLifecycleScope): Promise<VibeLifecycle> {
	if (readsReducers(journal)) return journal.withHistory(() => journal.readReducer(vibeLifecycleReducer, scope));
	return fullReadSessionReducer(vibeLifecycleReducer, journal.getEntries(), journal.getBranch(), Date.now(), scope);
}
