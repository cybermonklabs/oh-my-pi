import { type } from "@oh-my-pi/omptype";
import { type VibeCli } from "@oh-my-pi/pi-tui/tools/vibe";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import type { SessionReducer } from "../session/session-reducers";
/**
 * Vibe session lifecycle vocabulary: the persisted `vibe-session-lifecycle`
 * custom-entry schema and its parser, and the session reducer that folds the
 * records a resume restores workers from.
 *
 * Deliberately a leaf module — it is consumed by persisted-roster scanning
 * ([`persistedVibeChildIds`] via `registry/persisted-agents`), which sits on
 * the internal-URL resolution path. Importing `vibe/runtime` from there would
 * drag the task executor and SDK into the render-utils module cycle. Its
 * session imports are types only.
 */

/** Custom-entry type tag for persisted Vibe lifecycle events. */
export const VIBE_LIFECYCLE_CUSTOM_TYPE = "vibe-session-lifecycle";
/** Schema version for persisted Vibe lifecycle events. */
export const VIBE_LIFECYCLE_VERSION = 1;

export type VibeTombstoneReason = "explicit-kill" | "mode-exit" | "spawn-failed" | "unrecoverable";

export interface VibeLifecycleBase {
	version: typeof VIBE_LIFECYCLE_VERSION;
	id: string;
	ownerId: string;
	parentSessionId: string;
}

export interface VibeSpawnLifecycleEvent extends VibeLifecycleBase {
	action: "spawn";
	cli: VibeCli;
	agent: string;
	childSessionFile: string;
	createdAt: number;
}

export interface VibeTurnLifecycleEvent extends VibeLifecycleBase {
	action: "turn-started" | "turn-settled";
	turn: number;
}

export interface VibeTombstoneLifecycleEvent extends VibeLifecycleBase {
	action: "tombstone";
	reason: VibeTombstoneReason;
}

export interface VibeTombstoneRevocationEvent extends VibeLifecycleBase {
	action: "tombstone-revoked";
	reason: "mode-exit";
}

export type VibeLifecycleEvent =
	| VibeSpawnLifecycleEvent
	| VibeTurnLifecycleEvent
	| VibeTombstoneLifecycleEvent
	| VibeTombstoneRevocationEvent;

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

const lifecycleBase = {
	"+": "delete",
	version: type.unit(VIBE_LIFECYCLE_VERSION),
	id: "string > 0",
	ownerId: "string > 0",
	parentSessionId: "string > 0",
} as const;

const LifecycleEvent = type({
	...lifecycleBase,
	action: "'spawn'",
	cli: "'fast' | 'good'",
	agent: "string",
	childSessionFile: "string",
	createdAt: "number",
})
	.or({ ...lifecycleBase, action: "'turn-started' | 'turn-settled'", turn: "number.integer >= 1" })
	.or({
		...lifecycleBase,
		action: "'tombstone'",
		reason: "'explicit-kill' | 'mode-exit' | 'spawn-failed' | 'unrecoverable'",
	})
	.or({ ...lifecycleBase, action: "'tombstone-revoked'", reason: "'mode-exit'" });

/** Parse one persisted lifecycle payload; `undefined` for foreign/malformed data. */
export function parseLifecycleEvent(value: unknown): VibeLifecycleEvent | undefined {
	const event = LifecycleEvent(value);
	return event instanceof type.errors ? undefined : event;
}

/**
 * Whether `id` can be a Vibe child id: letters, digits, `_` and `-` only, so
 * never a dotted nested subagent id. A spawn record of any other id claims no
 * child ({@link persistedVibeChildIds}).
 */
export function isVibeChildIdForm(id: string): boolean {
	return /^[A-Za-z0-9_-]+$/.test(id);
}

/** Child ids claimed by valid Vibe spawn records from untrusted persisted JSON. */
export function persistedVibeChildIds(entries: Iterable<unknown>): Set<string> {
	const ids = new Set<string>();
	for (const value of entries) {
		const entry = objectRecord(value);
		if (entry?.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
		const event = parseLifecycleEvent(entry.data);
		if (event?.action === "spawn" && isVibeChildIdForm(event.id) && event.childSessionFile === `${event.id}.jsonl`) {
			ids.add(event.id);
		}
	}
	return ids;
}

/** A worker as the branch's records leave it, from its newest spawn record there: what a restore resumes. */
export interface VibeBranchWorker {
	spawn: VibeSpawnLifecycleEvent;
	/** The newest turn the branch started or settled. */
	turnCount: number;
	/** Unix ms of the worker's newest record on the branch: its entry's timestamp, else the spawn's `createdAt`. */
	lastActivityAt: number;
	/** Whether that turn started and never settled. */
	inFlight: boolean;
	/** The tombstone the branch's records leave in force. */
	tombstoneReason?: VibeTombstoneReason;
}

/** What the records of one owner scope leave of one worker. */
interface VibeWorkerFacts {
	id: string;
	/** The newest spawn record in the file, on any branch. */
	spawn?: VibeSpawnLifecycleEvent;
	/** The tombstone in force on any branch: a tombstone sets it; a revocation of a `mode-exit` one clears it. */
	tombstone?: VibeTombstoneReason;
	onBranch?: VibeBranchWorker;
}

/** What one owner scope's records leave, in the orders a restore and a spawn read them in. */
interface VibeScopeFacts {
	ownerId: string;
	parentSessionId: string;
	/** Every worker a record names, on any branch, in the order of its first record. */
	workers: VibeWorkerFacts[];
	/** The workers the branch spawned, in the order of each one's first spawn on the branch. */
	branchOrder: string[];
	/** The workers a tombstone in force ends, in the order each tombstone came into force. */
	tombstoneOrder: string[];
}

/** State of {@link vibeLifecycleReducer}: every owner scope the session's lifecycle records name. */
export interface VibeLifecycleState {
	scopes: VibeScopeFacts[];
}

/** The owner scope a {@link vibeLifecycleReducer} read asks about. */
export interface VibeLifecycleScope {
	ownerId: string;
	parentSessionId: string;
}

/** What the parent session's lifecycle records leave of one owner scope's workers. */
export interface VibeLifecycleAnswer {
	/** Every worker a record names, on any branch, in the order of its first record. */
	ids: string[];
	/** Each worker's newest spawn record, on any branch. */
	spawns: Map<string, VibeSpawnLifecycleEvent>;
	/** The workers a tombstone in force on any branch ends, with its reason. */
	tombstones: Map<string, VibeTombstoneReason>;
	/** The workers the branch spawned, each as the branch's records leave it. */
	onBranch: VibeBranchWorker[];
}

/**
 * The Vibe workers a resume restores, and the ids and tombstones a spawn and a kill check, as a fold over every entry
 * of the session: a resume of a session read from its newest compaction on reads them from the record's stored state.
 */
export const vibeLifecycleReducer: SessionReducer<VibeLifecycleState, VibeLifecycleAnswer, VibeLifecycleScope> = {
	id: "core.vibe-lifecycle",
	version: 1,
	scope: "file",
	retains:
		"for each owner scope every worker its Vibe lifecycle records name, with its newest spawn record and the " +
		"tombstone in force on any branch, and its turns and tombstone on the branch from its newest spawn there",
	init: () => ({ scopes: [] }),
	step(state, entry: SessionEntry, { onPath }) {
		if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) return;
		const event = parseLifecycleEvent(entry.data);
		if (!event) return;
		let scope = state.scopes.find(
			item => item.ownerId === event.ownerId && item.parentSessionId === event.parentSessionId,
		);
		if (!scope) {
			scope = {
				ownerId: event.ownerId,
				parentSessionId: event.parentSessionId,
				workers: [],
				branchOrder: [],
				tombstoneOrder: [],
			};
			state.scopes.push(scope);
		}
		let worker = scope.workers.find(item => item.id === event.id);
		if (!worker) {
			worker = { id: event.id };
			scope.workers.push(worker);
		}
		if (event.action === "spawn") worker.spawn = event;
		else if (event.action === "tombstone") {
			if (worker.tombstone === undefined) scope.tombstoneOrder.push(event.id);
			worker.tombstone = event.reason;
		} else if (event.action === "tombstone-revoked" && worker.tombstone === "mode-exit") {
			delete worker.tombstone;
			scope.tombstoneOrder = scope.tombstoneOrder.filter(id => id !== event.id);
		}
		if (!onPath) return;
		const eventTime = Date.parse(entry.timestamp);
		if (event.action === "spawn") {
			if (!worker.onBranch) scope.branchOrder.push(event.id);
			worker.onBranch = {
				spawn: event,
				turnCount: 0,
				lastActivityAt: Number.isFinite(eventTime) ? eventTime : event.createdAt,
				inFlight: false,
			};
			return;
		}
		const candidate = worker.onBranch;
		if (!candidate) return;
		if (Number.isFinite(eventTime)) candidate.lastActivityAt = eventTime;
		if (event.action === "turn-started" && event.turn >= candidate.turnCount) {
			candidate.turnCount = event.turn;
			candidate.inFlight = true;
		} else if (event.action === "turn-settled" && event.turn >= candidate.turnCount) {
			candidate.turnCount = event.turn;
			candidate.inFlight = false;
		} else if (event.action === "tombstone") {
			candidate.tombstoneReason = event.reason;
		} else if (event.action === "tombstone-revoked" && candidate.tombstoneReason === "mode-exit") {
			delete candidate.tombstoneReason;
		}
	},
	read(state, _now, query) {
		const scope = state.scopes.find(
			item => item.ownerId === query.ownerId && item.parentSessionId === query.parentSessionId,
		);
		if (!scope) return { ids: [], spawns: new Map(), tombstones: new Map(), onBranch: [] };
		const byId = new Map(scope.workers.map(worker => [worker.id, worker]));
		const spawns = new Map<string, VibeSpawnLifecycleEvent>();
		for (const worker of scope.workers) if (worker.spawn) spawns.set(worker.id, worker.spawn);
		return {
			ids: scope.workers.map(worker => worker.id),
			spawns,
			tombstones: new Map(scope.tombstoneOrder.map(id => [id, byId.get(id)!.tombstone!])),
			onBranch: scope.branchOrder.map(id => ({ ...byId.get(id)!.onBranch! })),
		};
	},
	validate: (state): state is VibeLifecycleState => isRecord(state) && validScopes(state.scopes),
};

const TOMBSTONE_REASONS: Record<VibeTombstoneReason, true> = {
	"explicit-kill": true,
	"mode-exit": true,
	"spawn-failed": true,
	unrecoverable: true,
};

function isTombstoneReason(value: unknown): value is VibeTombstoneReason {
	return typeof value === "string" && Object.hasOwn(TOMBSTONE_REASONS, value);
}

/** Whether `value` is a spawn record of worker `id` of the owner scope `scope`, as the fold keeps one. */
function validSpawn(value: unknown, id: string, scope: { ownerId: unknown; parentSessionId: unknown }): boolean {
	const event = parseLifecycleEvent(value);
	return (
		event?.action === "spawn" &&
		event.id === id &&
		event.ownerId === scope.ownerId &&
		event.parentSessionId === scope.parentSessionId
	);
}

/** Whether `value` is worker `id` as the branch leaves it ({@link VibeBranchWorker}), every field a restore reads. */
function validBranchWorker(value: unknown, id: string, scope: { ownerId: unknown; parentSessionId: unknown }): boolean {
	if (!isRecord(value)) return false;
	const { spawn, turnCount, lastActivityAt, inFlight, tombstoneReason } = value;
	return (
		validSpawn(spawn, id, scope) &&
		Number.isSafeInteger(turnCount) &&
		(turnCount as number) >= 0 &&
		Number.isFinite(lastActivityAt) &&
		typeof inFlight === "boolean" &&
		(tombstoneReason === undefined || isTombstoneReason(tombstoneReason))
	);
}

/**
 * Whether `value` is every owner scope's facts, as the fold leaves them: each scope well formed, and each owner scope
 * named once. The read answers from the first scope of its owner and parent session, and the fold makes that the only
 * one, so a state holding two of them could answer from one that holds none of the other's workers.
 */
function validScopes(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	const seen = new Set<string>();
	for (const scope of value) {
		if (!validScopeFacts(scope)) return false;
		const facts = scope as { ownerId: string; parentSessionId: string };
		const key = JSON.stringify([facts.ownerId, facts.parentSessionId]);
		if (seen.has(key)) return false;
		seen.add(key);
	}
	return true;
}

/**
 * Whether `value` is one owner scope's facts ({@link VibeScopeFacts}) that {@link vibeLifecycleReducer}'s read can
 * answer from: at least one worker, since a record of this scope made it; each worker once, with its fields well
 * formed; and each order naming, once each, exactly the workers that hold what it orders (a branch state; a
 * tombstone). A stored state that fails is refused at admission, so the session is read whole on every resume until
 * its next compaction writes a record this build reads.
 */
function validScopeFacts(value: unknown): boolean {
	if (!isRecord(value) || typeof value.ownerId !== "string" || typeof value.parentSessionId !== "string") return false;
	const { workers, branchOrder, tombstoneOrder } = value;
	if (!Array.isArray(workers) || workers.length === 0) return false;
	if (!Array.isArray(branchOrder) || !Array.isArray(tombstoneOrder)) return false;
	const scope = { ownerId: value.ownerId, parentSessionId: value.parentSessionId };
	const byId = new Map<string, Record<string, unknown>>();
	for (const worker of workers) {
		if (!isRecord(worker) || typeof worker.id !== "string" || byId.has(worker.id)) return false;
		if (worker.spawn !== undefined && !validSpawn(worker.spawn, worker.id, scope)) return false;
		if (worker.tombstone !== undefined && !isTombstoneReason(worker.tombstone)) return false;
		if (worker.onBranch !== undefined && !validBranchWorker(worker.onBranch, worker.id, scope)) return false;
		byId.set(worker.id, worker);
	}
	const orders = (order: unknown[], holds: (worker: Record<string, unknown>) => boolean): boolean =>
		new Set(order).size === order.length &&
		order.length === [...byId.values()].filter(holds).length &&
		order.every(id => {
			const worker = typeof id === "string" ? byId.get(id) : undefined;
			return worker !== undefined && holds(worker);
		});
	return (
		orders(branchOrder, worker => worker.onBranch !== undefined) &&
		orders(tombstoneOrder, worker => worker.tombstone !== undefined)
	);
}
