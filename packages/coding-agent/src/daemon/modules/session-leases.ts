import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { errorMessage, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	type MoveControl,
	type ProjectKeyMove,
	type ProjectPathMove,
	remapMovePath,
	remapOwnerFile,
	SESSION_LEASES_CAPABILITY,
	SESSION_LEASES_KIND,
	type SessionOwnerInfo,
	type SessionOwnerReservation,
} from "../../session/move-control";
import { isSameProcess, processStartTime } from "../children";
import type { DaemonModule, ModuleClient, ModuleContext, ModuleOpen, ModuleTunnel, ModuleUnit } from "../module";
import {
	DAEMON_RESUME_LEASE_GRACE_ENV,
	DAEMON_RESUME_LEASE_GRACE_MS,
	graceMsFromEnv,
	type UnitPolicy,
} from "../protocol";

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };
const ACK_TIMEOUT_MS = 30_000;
/** Claims handed from one daemon image to the next, in the module's state dir. */
const CLAIMS_FILE = "claims.json";
/** The move authority's saved state in a sessions directory's host-state directory. */
const AUTHORITY_FILE = ".move-authority.json";
/** The lock one daemon holds, from its first scoped request until it exits, to be a sessions directory's move authority. */
const AUTHORITY_LOCK = ".move-authority.lock";
/** The marker `omp mv` keeps in the sessions directory until the move it names is settled. */
const MOVE_MARKER = ".project-move-incomplete.json";
/** A durable move's writer whose connection is gone waits under this key prefix for its process to come back. */
const UNBOUND = "unbound:";
const INTERRUPTED = "A previous OMP project move was interrupted; run omp mv --recover";
/** The requests that name a sessions directory (`profile`). */
const PROFILE_METHODS: Record<string, true> = {
	beginMove: true,
	resumeMove: true,
	confirmMove: true,
	claim: true,
	release: true,
	probe: true,
	updateOwner: true,
	reserveOwnerFile: true,
	settleOwnerFile: true,
};

interface Lease {
	/** Connection holding the claim; undefined while the claim waits for its process (an orphan). */
	owner: string | undefined;
	/** The claiming process: only it takes an orphan back, and only while it is the same process. */
	pid: number;
	startedAt: number | undefined;
	/** When an orphan is released for good (ms since epoch). */
	until?: number;
	profile: string;
	refs: number;
	session?: SessionOwnerInfo;
	/** The last rename reservation a settle applied, so a retried settle of it is answered `already`. */
	settled?: SessionOwnerReservation;
	/** A scoped registration (a SQL store's claim): the host-state directory whose move authority saves it. */
	authority?: string;
}

interface Participant {
	pid: number;
	startedAt: number | undefined;
	ids: Set<string>;
	adopted: boolean;
	/** The writer lost its connection during the move and came back on another one. */
	returned?: boolean;
}

interface Move {
	token: string;
	profile: string;
	/** Other spellings of the profile that the move fences too. */
	also: string[];
	coordinator: string;
	/** The coordinator's process: any connection of it may confirm the move. */
	coordinatorPid: number;
	coordinatorStartedAt: number | undefined;
	phase: "preparing" | "aborted" | "publishing" | "committed";
	/** Keyed by connection, or by {@link UNBOUND} and pid while a durable move's writer reconnects. */
	participants: Map<string, Participant>;
	reserved: Set<string>;
	paths?: ProjectPathMove[];
	keys?: ProjectKeyMove[];
	/** A durable move: the host-state directory whose move authority saves it. */
	authority?: string;
	busy: boolean;
	/** A writer came back while the move was busy: its thaw, or the move's recovery, runs once the move is free. */
	again?: boolean;
	orphan: boolean;
	failure?: string;
}

/** A durable move that ended, kept so `omp mv --recover` can learn its outcome while the marker names it. */
interface Tombstone {
	token: string;
	profile: string;
	also: string[];
	state: "finished" | "aborted";
	authority: string;
}

interface Authority {
	dir: string;
	file: string;
	lock: FileLock;
	/** The last write of the state file; writes run one at a time. */
	saving: Promise<void>;
}

interface Listener {
	client: ModuleClient;
	invitation?: string;
	tunnel?: ModuleTunnel;
	pending: Map<string, (error?: string) => void>;
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(nonempty);
}

function optionalNumber(value: unknown): value is number | undefined {
	return value === undefined || typeof value === "number";
}

function reservation(value: unknown): value is SessionOwnerReservation {
	return isRecord(value) && nonempty(value.file) && nonempty(value.reservation);
}

function sessionInfo(value: unknown, key: string): value is SessionOwnerInfo {
	return (
		isRecord(value) &&
		nonempty(value.id) &&
		key === `session:${value.id}` &&
		nonempty(value.file) &&
		(value.cwd === undefined || nonempty(value.cwd)) &&
		(value.directories === undefined || strings(value.directories)) &&
		(value.store === undefined || nonempty(value.store)) &&
		(value.scope === undefined || nonempty(value.scope)) &&
		(value.pending === undefined || reservation(value.pending))
	);
}

/** A writer's owner information as the daemon keeps it: only the daemon sets `pending`, and a new copy keeps it. */
function ownerInfo(next: SessionOwnerInfo, current: SessionOwnerInfo | undefined): SessionOwnerInfo {
	const { pending: _ignored, ...info } = next;
	return current?.pending ? { ...info, pending: current.pending } : info;
}

/** An existing writer may reenter during the fence but not invalidate the coordinator's owner snapshot. */
function sameOwnerInfo(current: SessionOwnerInfo | undefined, next: SessionOwnerInfo): boolean {
	return (
		current !== undefined &&
		current.file === next.file &&
		current.cwd === next.cwd &&
		current.store === next.store &&
		current.scope === next.scope &&
		(current.directories?.length ?? 0) === (next.directories?.length ?? 0) &&
		(current.directories?.every((dir, index) => next.directories?.[index] === dir) ?? true)
	);
}

function movePaths(value: unknown): value is ProjectPathMove[] {
	return (
		Array.isArray(value) &&
		value.every(
			p => isRecord(p) && nonempty(p.from) && path.isAbsolute(p.from) && nonempty(p.to) && path.isAbsolute(p.to),
		)
	);
}

function moveKeys(value: unknown): value is ProjectKeyMove[] {
	return Array.isArray(value) && value.every(k => isRecord(k) && nonempty(k.from) && nonempty(k.to));
}

/** The same `{ from, to }` pairs in the same order; an absent list is an empty one. */
function samePairs(
	left: readonly { from: string; to: string }[] | undefined,
	right: readonly { from: string; to: string }[] | undefined,
): boolean {
	const a = left ?? [];
	const b = right ?? [];
	return a.length === b.length && a.every((pair, index) => pair.from === b[index].from && pair.to === b[index].to);
}

/** Never start undo while another recipient's freeze is still in flight. */
async function allReplies(work: Iterable<Promise<void>>): Promise<void> {
	for (const result of await Promise.allSettled(work)) {
		if (result.status === "rejected") throw result.reason;
	}
}

/** The sessions directory `profile` by its real path, or as given when it cannot be resolved. */
function canonicalProfile(profile: string): string {
	try {
		return fsSync.realpathSync(profile);
	} catch {
		return profile;
	}
}

/**
 * The host-state directory of the sessions directory `canonical`: the directory itself, or `OMP_TEST_HOST_STATE_DIR`
 * when set (a test stands in for another machine's disk with it). This must be the rule of `hostStateDir` in
 * `session/move-scope.ts`, which gives writers their per-host files in the same directory.
 */
function hostStateDir(canonical: string): string {
	return process.env.OMP_TEST_HOST_STATE_DIR || canonical;
}

/**
 * Whether the incomplete-move marker in the sessions directory `profile` names the move `token`. A marker that cannot
 * be read, or that names no token, counts as naming it: only no marker, or a readable marker of another move, frees it.
 */
function markerNames(profile: string, token: string): boolean {
	let text: string;
	try {
		text = fsSync.readFileSync(path.join(profile, MOVE_MARKER), "utf8");
	} catch (error) {
		return !isEnoent(error);
	}
	try {
		const marker: unknown = JSON.parse(text);
		return !isRecord(marker) || typeof marker.token !== "string" || marker.token === token;
	} catch {
		return true;
	}
}

function savedParticipant(
	value: unknown,
): value is { pid: number; startedAt?: number; ids: string[]; adopted: boolean } {
	return (
		isRecord(value) &&
		typeof value.pid === "number" &&
		optionalNumber(value.startedAt) &&
		strings(value.ids) &&
		typeof value.adopted === "boolean"
	);
}

/**
 * Claims and fences belong to RPC connections, not to the room lease, tunnel, or advertised session
 * id. A claim outlives its connection as an orphan when the connection closes while its process
 * lives, or when the daemon is replaced: until the grace ends, only that process can claim the key
 * again (on any connection), so a writer that reconnects keeps its journal.
 *
 * A SQL store's claims (scoped registrations) and a SQL move (a durable move) are also saved in the
 * sessions directory's move authority file, under a lock one daemon holds, so a daemon that starts
 * after a crash restores them: a move that may have published keeps its fence and frozen writers
 * until `omp mv --recover` resumes it.
 */
export class SessionLeasesModule implements DaemonModule {
	readonly kind = SESSION_LEASES_KIND;
	readonly version = SESSION_LEASES_CAPABILITY.version;
	// Two profiles can open the same external journal. Claims and selected ids are
	// machine-wide; only the initial barrier against *new* sessions is profile-scoped.
	readonly #claims = new Map<string, Lease>();
	readonly #fences = new Map<string, Move>();
	readonly #reservations = new Map<string, Move>();
	readonly #moves = new Map<string, Move>();
	readonly #tombstones = new Map<string, Tombstone>();
	readonly #authorities = new Map<string, Authority>();
	readonly #listeners = new Map<string, Listener>();
	readonly #invitations = new Map<string, Listener>();
	readonly #ackTimeoutMs: number;
	readonly #graceMs: number;
	#stateFile: string | undefined;

	constructor({
		ackTimeoutMs = ACK_TIMEOUT_MS,
		graceMs = graceMsFromEnv(DAEMON_RESUME_LEASE_GRACE_ENV, DAEMON_RESUME_LEASE_GRACE_MS),
	}: { ackTimeoutMs?: number; graceMs?: number } = {}) {
		this.#ackTimeoutMs = ackTimeoutMs;
		this.#graceMs = graceMs;
	}

	/** Claims cross a re-exec as orphans; a project move's frozen writers and fence do not. */
	upgradeBlocker(): string | undefined {
		return this.#moves.size !== 0 ? "a project move is in progress" : undefined;
	}

	/** Take over the previous image's claims (see {@link dispose}) as orphans. */
	async init(context: ModuleContext): Promise<void> {
		const file = path.join(context.stateDir, CLAIMS_FILE);
		this.#stateFile = file;
		let saved: unknown;
		try {
			saved = await Bun.file(file).json();
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("Dropped the previous daemon's unreadable session claims", { error: errorMessage(error) });
			}
			return;
		} finally {
			await fs.rm(file, { force: true });
		}
		const now = Date.now();
		const claims = isRecord(saved) && Array.isArray(saved.claims) ? saved.claims : [];
		for (const claim of claims) {
			if (
				!isRecord(claim) ||
				!nonempty(claim.key) ||
				!nonempty(claim.profile) ||
				typeof claim.pid !== "number" ||
				typeof claim.until !== "number" ||
				claim.until <= now ||
				(claim.startedAt !== undefined && typeof claim.startedAt !== "number") ||
				(claim.session !== undefined && !sessionInfo(claim.session, claim.key)) ||
				(claim.settled !== undefined && !reservation(claim.settled))
			) {
				continue;
			}
			this.#claims.set(claim.key, {
				owner: undefined,
				pid: claim.pid,
				startedAt: claim.startedAt,
				until: claim.until,
				profile: claim.profile,
				refs: 0,
				session: claim.session,
				settled: claim.settled,
			});
		}
	}

	/**
	 * Hand every live claim to the next daemon image as an orphan its process can take back. Scoped registrations
	 * are in their move authority file already; its lock is let go for the next daemon.
	 */
	async dispose(): Promise<void> {
		for (const authority of this.#authorities.values()) {
			await authority.saving;
			authority.lock.release();
		}
		this.#authorities.clear();
		if (!this.#stateFile) return;
		const until = Date.now() + this.#graceMs;
		const claims = [];
		for (const key of this.#claims.keys()) {
			const lease = this.#lease(key);
			if (!lease || lease.authority) continue;
			const { pid, startedAt, profile, session, settled } = lease;
			claims.push({ key, pid, startedAt, profile, session, settled, until: lease.until ?? until });
		}
		if (claims.length) await Bun.write(this.#stateFile, JSON.stringify({ claims }));
	}

	/** The claim on `key`, dropping an orphan whose grace ended or whose process is gone. */
	#lease(key: string): Lease | undefined {
		const lease = this.#claims.get(key);
		if (!lease || lease.owner !== undefined) return lease;
		if (Date.now() < (lease.until ?? 0) && isSameProcess(lease.pid, lease.startedAt)) return lease;
		this.#claims.delete(key);
		return undefined;
	}

	policy(): UnitPolicy {
		return POLICY;
	}

	open(_context: ModuleContext, request: ModuleOpen): ModuleUnit {
		if (request.scope.kind !== "global" || request.key !== "room") {
			throw new Error("Expected global session-leases room");
		}
		const exit = Promise.withResolvers<{ reason: string }>();
		const tunnels = new Set<ModuleTunnel>();
		return {
			label: "session leases",
			pids: () => [],
			ready: Promise.resolve(),
			exited: exit.promise,
			busy: () => {
				for (const listener of this.#listeners.values()) if (listener.pending.size) return true;
				return false;
			},
			attach: (tunnel, channel) => {
				// The tunnel has its own authenticated daemon connection. Only this one-shot bearer
				// capability can associate it with the RPC connection which owns the claims and ACKs.
				const listener = channel && this.#invitations.get(channel);
				if (!listener || listener.client.pid !== tunnel.client.pid)
					throw new Error("Invalid session listener channel");
				this.#invitations.delete(channel);
				listener.invitation = undefined;
				const old = listener.tunnel;
				listener.tunnel = tunnel;
				old?.close();
				tunnels.add(tunnel);
				tunnel.start(
					() => tunnel.close(), // No client-to-daemon operations on the notification stream.
					() => {
						tunnels.delete(tunnel);
						if (listener.tunnel !== tunnel) return;
						listener.tunnel = undefined;
						this.#lostListener(listener);
					},
				);
				for (const move of this.#moves.values()) {
					if (move.orphan && move.phase !== "publishing" && move.participants.has(listener.client.connectionId)) {
						void this.#recover(move);
					}
				}
			},
			stop: async reason => {
				for (const tunnel of tunnels) tunnel.close();
				exit.resolve({ reason });
			},
		};
	}

	async call(_ctx: ModuleContext, method: string, raw: unknown, client: ModuleClient): Promise<unknown> {
		if (!isRecord(raw)) throw new Error(`Invalid ${this.kind}.${method} parameters`);
		const owner = client.connectionId;
		if (method === "listen") {
			let listener = this.#listeners.get(owner);
			if (!listener) {
				listener = { client, pending: new Map() };
				this.#listeners.set(owner, listener);
			}
			if (listener.invitation) this.#invitations.delete(listener.invitation);
			listener.invitation = crypto.randomUUID();
			this.#invitations.set(listener.invitation, listener);
			return listener.invitation;
		}
		if (method === "ack") {
			if (!nonempty(raw.id) || (raw.error !== undefined && typeof raw.error !== "string")) {
				throw new Error("Invalid move ACK");
			}
			const settle = this.#listeners.get(owner)?.pending.get(raw.id);
			if (!settle) throw new Error("Unknown or expired ACK for this connection");
			settle(raw.error);
			return;
		}
		if (PROFILE_METHODS[method] === true) {
			const { profile, key } = raw;
			if (!nonempty(profile)) throw new Error("Missing session profile");
			const scoped =
				(method === "claim" && raw.scoped === true) ||
				(method === "beginMove" && raw.durable === true) ||
				method === "resumeMove";
			const authority = this.#authority(profile, scoped);
			const fence = this.#fences.get(profile);
			if (method === "probe") {
				if (!Array.isArray(raw.ids) || !raw.ids.every(id => typeof id === "string")) {
					throw new Error("Invalid session ids");
				}
				return raw.ids.map(
					id => this.#lease(`session:${id}`) !== undefined || this.#reservations.has(`session:${id}`),
				);
			}
			if (method === "confirmMove") {
				if (!nonempty(raw.token)) throw new Error("Invalid move token");
				// Only the coordinator's process may send the move's own request to a SQL store.
				return (
					fence?.token === raw.token &&
					fence.phase === "publishing" &&
					!fence.orphan &&
					fence.coordinatorPid === client.pid
				);
			}
			if (method === "resumeMove") {
				if (!authority) throw new Error(`No project move authority for ${profile}`);
				return this.#resumeMove(authority, profile, raw.token, client);
			}
			if (method === "beginMove") return this.#beginMove(authority, profile, raw, client);
			if (typeof key !== "string") throw new Error("Invalid session lease key");
			const sessionKey = key.startsWith("session:") && key.length > 8;
			if (!sessionKey && !(key.startsWith("publish:") && path.isAbsolute(key.slice(8)))) {
				throw new Error("Invalid session lease key");
			}
			const lease = this.#lease(key);
			const reentrant = lease?.owner === owner && lease.profile === profile;
			if (method === "release") {
				if (reentrant && --lease.refs === 0) {
					this.#claims.delete(key);
					if (lease.authority) {
						await this.#saveFor(lease.authority).catch(error =>
							logger.warn("Could not save a released session registration", { error: errorMessage(error) }),
						);
					}
				}
				return;
			}
			if (method === "reserveOwnerFile" || method === "settleOwnerFile") {
				if (!nonempty(raw.file) || !nonempty(raw.reservation)) throw new Error("Invalid session owner reservation");
				if (!sessionKey || !reentrant || !lease.session) {
					throw new Error("No such session owner on this connection and profile");
				}
				const request = { file: raw.file, reservation: raw.reservation };
				const before = { session: lease.session, settled: lease.settled };
				const answer =
					method === "reserveOwnerFile"
						? this.#reserveOwnerFile(lease, request)
						: this.#settleOwnerFile(lease, request);
				const changed = lease.session !== before.session || lease.settled !== before.settled;
				if (changed && lease.authority) {
					// The answer promises the daemon keeps the reservation, or the settle, across a restart.
					try {
						await this.#saveFor(lease.authority);
					} catch (error) {
						lease.session = before.session;
						lease.settled = before.settled;
						throw error;
					}
				}
				return answer;
			}
			if (raw.session !== undefined && !sessionInfo(raw.session, key)) {
				throw new Error("Invalid session owner information");
			}
			if (method === "updateOwner") {
				if (!raw.session || !reentrant) throw new Error("No such session owner on this connection and profile");
				if (this.#fences.size) throw new Error("Cannot update session owner information during a project move");
				const before = lease.session;
				lease.session = ownerInfo(raw.session, lease.session);
				if (lease.authority) {
					try {
						await this.#saveFor(lease.authority);
					} catch (error) {
						lease.session = before;
						throw error;
					}
				}
				return;
			}
			// The claiming process takes its orphan back as a writer reentering on a new connection.
			const resumed = lease?.owner === undefined && lease?.pid === client.pid && lease.profile === profile;
			// A durable move's frozen writer whose claim was not saved (a file journal's) comes back past the fence.
			const rejoins = sessionKey && !lease && this.#keptBy(key.slice(8), client);
			if (sessionKey && !reentrant && !resumed && !rejoins) {
				if (fence && fence.coordinator !== owner) throw this.#fenceError(fence);
				const reserved = this.#reservations.get(key);
				if (reserved && (reserved.coordinator !== owner || reserved.profile !== profile)) {
					throw this.#fenceError(reserved);
				}
			}
			// A scoped registration is saved before it is granted (`authority` is set: the request was scoped).
			const registers = raw.scoped === true ? authority : undefined;
			if (lease) {
				if (!reentrant && !resumed) return false;
				if (raw.session && this.#fences.size && !sameOwnerInfo(lease.session, raw.session)) {
					throw new Error("Cannot update session owner information during a project move");
				}
				const before = { ...lease };
				const saved = lease.authority && JSON.stringify([lease.session, lease.settled]);
				if (resumed) {
					lease.owner = owner;
					lease.until = undefined;
					lease.refs = 1;
				} else {
					lease.refs++;
				}
				if (raw.session) lease.session = ownerInfo(raw.session, lease.session);
				if (registers) lease.authority = registers.dir;
				if (lease.authority && (!saved || saved !== JSON.stringify([lease.session, lease.settled]))) {
					try {
						await this.#saveFor(lease.authority);
					} catch (error) {
						Object.assign(lease, before);
						throw error;
					}
				}
				if (resumed) this.#rebind(lease, owner);
			} else {
				const created: Lease = {
					owner,
					pid: client.pid,
					startedAt: processStartTime(client.pid),
					profile,
					refs: 1,
					session: raw.session && ownerInfo(raw.session, undefined),
					authority: registers?.dir,
				};
				this.#claims.set(key, created);
				if (registers) {
					try {
						await this.#save(registers);
					} catch (error) {
						if (this.#claims.get(key) === created) this.#claims.delete(key);
						throw error;
					}
				}
				if (rejoins) this.#rebind(created, owner);
			}
			return true;
		}
		const move = nonempty(raw.token) && this.#moves.get(raw.token);
		if (!move || move.coordinator !== owner || move.orphan) throw new Error("No such move on this connection");
		if (move.busy) throw new Error("Another move operation is awaiting writer ACKs");
		switch (method) {
			case "freeze": {
				const ids = raw.ids;
				if (!strings(ids)) throw new Error("Invalid session ids");
				if (move.phase !== "preparing") throw this.#phaseError(move);
				return this.#run(move, () => this.#freeze(move, ids));
			}
			case "publishing":
				if (move.phase !== "preparing") throw this.#phaseError(move);
				move.phase = "publishing";
				return this.#run(move, async () => {
					if (!move.authority) return;
					try {
						await this.#saveFor(move.authority);
					} catch (error) {
						move.phase = "preparing";
						throw error;
					}
				});
			case "moved": {
				if (!movePaths(raw.paths)) throw new Error("Invalid committed move paths");
				if (raw.keys !== undefined && !moveKeys(raw.keys)) throw new Error("Invalid committed move keys");
				const paths = raw.paths;
				const keys = raw.keys;
				const committing = move.phase === "publishing";
				if (committing) {
					move.phase = "committed";
					move.paths = paths;
					move.keys = keys;
				} else if (move.phase !== "committed" || !samePairs(move.paths, paths) || !samePairs(move.keys, keys)) {
					// Only the same maps may be sent again: they reach the writers that have not adopted them yet.
					throw this.#phaseError(move);
				}
				return this.#run(move, async () => {
					if (committing && move.authority) {
						try {
							await this.#saveFor(move.authority);
						} catch (error) {
							move.phase = "publishing";
							move.paths = undefined;
							move.keys = undefined;
							throw error;
						}
					}
					await this.#adopt(move);
					if (move.failure) throw this.#phaseError(move);
				});
			}
			case "endMove":
				if (move.phase === "committed") {
					if (move.failure) throw this.#phaseError(move);
					for (const p of move.participants.values()) {
						if (!p.adopted)
							throw new Error("Cannot thaw: committed move paths have not been adopted by every writer");
					}
				} else {
					// The coordinator confirmed no publication or a successful rollback. Even if it
					// disconnects while awaiting thaw, recovery now knows the old paths are safe.
					move.phase = "aborted";
				}
				return this.#run(move, () => this.#finish(move));
			default:
				throw new Error(`Unknown session-leases method: ${method}`);
		}
	}

	/**
	 * Begin a move of the sessions directory `profile`, fencing every spelling in `also` with it. A durable move (a
	 * SQL move) is saved before the answer, and is refused while the marker names a move that ended: that move's
	 * outcome is for `omp mv --recover` to settle first.
	 */
	async #beginMove(
		authority: Authority | undefined,
		profile: string,
		raw: Record<string, unknown>,
		client: ModuleClient,
	): Promise<{ token: string; owners: SessionOwnerInfo[] }> {
		if (raw.durable !== undefined && typeof raw.durable !== "boolean") throw new Error("Invalid durable move flag");
		if (raw.also !== undefined && !strings(raw.also)) throw new Error("Invalid session profile spellings");
		const spellings = new Set([profile, ...(raw.also ?? [])]);
		for (const spelling of spellings) {
			const fence = this.#fences.get(spelling);
			if (fence) throw this.#fenceError(fence);
		}
		const pruned = authority !== undefined && this.#pruneTombstones(authority);
		if (authority) {
			for (const tombstone of this.#tombstones.values()) {
				if (tombstone.authority !== authority.dir) continue;
				if (![tombstone.profile, ...tombstone.also].some(spelling => spellings.has(spelling))) continue;
				if (pruned) await this.#save(authority);
				throw new Error(INTERRUPTED);
			}
		}
		const move: Move = {
			token: crypto.randomUUID(),
			profile,
			also: [...spellings].slice(1),
			coordinator: client.connectionId,
			coordinatorPid: client.pid,
			coordinatorStartedAt: processStartTime(client.pid),
			phase: "preparing",
			participants: new Map(),
			reserved: new Set(),
			authority: raw.durable === true ? authority?.dir : undefined,
			busy: false,
			orphan: false,
		};
		this.#moves.set(move.token, move);
		for (const spelling of spellings) this.#fences.set(spelling, move);
		const owners: SessionOwnerInfo[] = [];
		for (const key of this.#claims.keys()) {
			const session = this.#lease(key)?.session;
			if (session) owners.push(session);
		}
		if (authority && (move.authority || pruned)) {
			try {
				await this.#save(authority);
			} catch (error) {
				if (!move.authority) {
					logger.warn("Could not save the project move authority", { error: errorMessage(error) });
				} else {
					this.#moves.delete(move.token);
					for (const spelling of spellings) if (this.#fences.get(spelling) === move) this.#fences.delete(spelling);
					throw error;
				}
			}
		}
		return { token: move.token, owners };
	}

	/**
	 * Hand a durable move whose coordinator is gone to the caller: `{ phase }` makes the caller its coordinator;
	 * `finished` or `aborted` is the outcome of a move that ended; `unknown` when the daemon knows no such move.
	 */
	async #resumeMove(
		authority: Authority,
		profile: string,
		token: unknown,
		client: ModuleClient,
	): Promise<{ phase: Move["phase"] } | { state: "finished" | "aborted" | "unknown" }> {
		if (!nonempty(token)) throw new Error("Invalid move token");
		const move = this.#moves.get(token);
		if (move?.authority === authority.dir && [move.profile, ...move.also].includes(profile)) {
			if (!move.orphan) throw new Error(`Project move ${token} has a connected coordinator`);
			if (isSameProcess(move.coordinatorPid, move.coordinatorStartedAt)) {
				throw new Error(`Project move ${token} is still running as process ${move.coordinatorPid}`);
			}
			// A move the daemon is aborting thaws its writers as they come back.
			if (!this.#retained(move)) return { state: "aborted" };
			const before = { ...move };
			move.coordinator = client.connectionId;
			move.coordinatorPid = client.pid;
			move.coordinatorStartedAt = processStartTime(client.pid);
			move.orphan = false;
			try {
				await this.#save(authority);
			} catch (error) {
				Object.assign(move, before);
				throw error;
			}
			return { phase: move.phase };
		}
		const tombstone = this.#tombstones.get(token);
		if (tombstone?.authority === authority.dir && [tombstone.profile, ...tombstone.also].includes(profile)) {
			return { state: tombstone.state };
		}
		return { state: "unknown" };
	}

	/**
	 * The move authority of the sessions directory `profile`, with its saved state loaded the first time. A scoped
	 * request (a SQL registration, a durable move, a resume) takes the authority lock and is refused while another
	 * daemon holds it; any other request loads saved state only when there is some and the lock is free.
	 */
	#authority(profile: string, scoped: boolean): Authority | undefined {
		const dir = hostStateDir(canonicalProfile(profile));
		const held = this.#authorities.get(dir);
		if (held) return held;
		const file = path.join(dir, AUTHORITY_FILE);
		if (!scoped && !fsSync.existsSync(file)) return undefined;
		fsSync.mkdirSync(dir, { recursive: true });
		const lock = FileLock.tryAcquire(path.join(dir, AUTHORITY_LOCK));
		if (!lock.acquired) {
			if (scoped) throw new Error(`Another OMP daemon is the project move authority for ${profile}`);
			return undefined;
		}
		const authority: Authority = { dir, file, lock, saving: Promise.resolve() };
		this.#authorities.set(dir, authority);
		try {
			this.#load(authority);
		} catch (error) {
			this.#authorities.delete(dir);
			lock.release();
			const failure = `Cannot read the project move state ${file}: ${errorMessage(error)}`;
			if (scoped) throw new Error(failure);
			logger.warn(failure);
			return undefined;
		}
		return authority;
	}

	/**
	 * Restore the authority's saved state: registrations as orphans of their process (dropped once it is gone), moves
	 * as moves whose coordinator is lost, and tombstones the marker still names.
	 */
	#load(authority: Authority): void {
		let text: string;
		try {
			text = fsSync.readFileSync(authority.file, "utf8");
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
		const saved: unknown = JSON.parse(text);
		if (!isRecord(saved)) throw new Error("not a project move state");
		let dropped = false;
		for (const entry of Array.isArray(saved.registrations) ? saved.registrations : []) {
			if (
				!isRecord(entry) ||
				!nonempty(entry.key) ||
				!nonempty(entry.profile) ||
				typeof entry.pid !== "number" ||
				!optionalNumber(entry.startedAt) ||
				(entry.session !== undefined && !sessionInfo(entry.session, entry.key)) ||
				(entry.settled !== undefined && !reservation(entry.settled)) ||
				this.#claims.has(entry.key) ||
				!isSameProcess(entry.pid, entry.startedAt)
			) {
				dropped = true;
				continue;
			}
			this.#claims.set(entry.key, {
				owner: undefined,
				pid: entry.pid,
				startedAt: entry.startedAt,
				until: Number.MAX_SAFE_INTEGER,
				profile: entry.profile,
				refs: 0,
				session: entry.session,
				settled: entry.settled,
				authority: authority.dir,
			});
		}
		const restored: Move[] = [];
		for (const entry of Array.isArray(saved.moves) ? saved.moves : []) {
			if (!isRecord(entry) || !nonempty(entry.token) || !nonempty(entry.profile) || !strings(entry.also)) {
				dropped = true;
				continue;
			}
			const { token, profile, also } = entry;
			if (entry.state === "finished" || entry.state === "aborted") {
				if (markerNames(profile, token)) {
					this.#tombstones.set(token, { token, profile, also, state: entry.state, authority: authority.dir });
				} else {
					dropped = true;
				}
				continue;
			}
			const { phase, coordinator } = entry;
			if (
				(phase !== "preparing" && phase !== "aborted" && phase !== "publishing" && phase !== "committed") ||
				!isRecord(coordinator) ||
				typeof coordinator.pid !== "number" ||
				!optionalNumber(coordinator.startedAt) ||
				!Array.isArray(entry.participants) ||
				!entry.participants.every(savedParticipant) ||
				!strings(entry.reserved) ||
				(entry.paths !== undefined && !movePaths(entry.paths)) ||
				(entry.keys !== undefined && !moveKeys(entry.keys))
			) {
				dropped = true;
				continue;
			}
			const spellings = [profile, ...also];
			if (
				this.#moves.has(token) ||
				spellings.some(spelling => this.#fences.has(spelling)) ||
				entry.reserved.some(key => this.#reservations.has(key))
			) {
				logger.error("A saved project move conflicts with a move in progress; it was not restored", { token });
				continue;
			}
			const move: Move = {
				token,
				profile,
				also,
				coordinator: "",
				coordinatorPid: coordinator.pid,
				coordinatorStartedAt: coordinator.startedAt,
				phase,
				participants: new Map(),
				reserved: new Set(entry.reserved),
				paths: entry.paths,
				keys: entry.keys,
				authority: authority.dir,
				busy: false,
				orphan: true,
			};
			for (const p of entry.participants) {
				// A writer that exited has nothing left to thaw.
				if (!isSameProcess(p.pid, p.startedAt)) {
					dropped = true;
					continue;
				}
				this.#unbind(move, { pid: p.pid, startedAt: p.startedAt, ids: new Set(p.ids), adopted: p.adopted });
			}
			for (const key of move.reserved) this.#reservations.set(key, move);
			for (const spelling of spellings) this.#fences.set(spelling, move);
			this.#moves.set(token, move);
			restored.push(move);
		}
		if (dropped) {
			void this.#save(authority).catch(error =>
				logger.warn("Could not save the project move authority", { error: errorMessage(error) }),
			);
		}
		for (const move of restored) void this.#recover(move);
	}

	/** Save the authority of the host-state directory `dir`. */
	#saveFor(dir: string): Promise<void> {
		const authority = this.#authorities.get(dir);
		return authority ? this.#save(authority) : Promise.resolve();
	}

	/** Write the authority's whole state, one write at a time: each write holds every change made before it starts. */
	#save(authority: Authority): Promise<void> {
		const write = authority.saving.then(() => this.#write(authority));
		authority.saving = write.catch(() => {});
		return write;
	}

	/** A temporary file, synced, renamed over the state file, then the directory synced. */
	async #write(authority: Authority): Promise<void> {
		const temporary = `${authority.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(this.#snapshot(authority.dir))}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
		try {
			await fs.rename(temporary, authority.file);
		} catch (error) {
			await fs.rm(temporary, { force: true });
			throw error;
		}
		// Windows cannot open a directory to sync it.
		if (process.platform === "win32") return;
		const directory = await fs.open(authority.dir, "r");
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
	}

	#snapshot(dir: string): { registrations: object[]; moves: object[] } {
		const registrations = [];
		for (const key of this.#claims.keys()) {
			const lease = this.#lease(key);
			if (lease?.authority !== dir) continue;
			const { profile, pid, startedAt, session, settled } = lease;
			registrations.push({ key, profile, pid, startedAt, session, settled });
		}
		const moves: object[] = [];
		for (const move of this.#moves.values()) {
			if (move.authority !== dir) continue;
			moves.push({
				token: move.token,
				profile: move.profile,
				also: move.also,
				phase: move.phase,
				coordinator: { pid: move.coordinatorPid, startedAt: move.coordinatorStartedAt },
				participants: Array.from(move.participants.values(), p => ({
					pid: p.pid,
					startedAt: p.startedAt,
					ids: [...p.ids],
					adopted: p.adopted,
				})),
				reserved: [...move.reserved],
				paths: move.paths,
				keys: move.keys,
			});
		}
		for (const { token, profile, also, state, authority } of this.#tombstones.values()) {
			if (authority === dir) moves.push({ token, profile, also, state });
		}
		return { registrations, moves };
	}

	/** Drop the authority's tombstones that no marker names any more; true when one was dropped. */
	#pruneTombstones(authority: Authority): boolean {
		let pruned = false;
		for (const [token, tombstone] of this.#tombstones) {
			if (tombstone.authority !== authority.dir || markerNames(tombstone.profile, token)) continue;
			this.#tombstones.delete(token);
			pruned = true;
		}
		return pruned;
	}

	/**
	 * A durable move whose coordinator is lost keeps its fence and frozen writers until `resumeMove` once it may have
	 * published, and while the marker names it: the marker is written just before the first published step.
	 */
	#retained(move: Move): boolean {
		if (!move.authority) return false;
		if (move.phase === "publishing" || move.phase === "committed") return true;
		return move.phase === "preparing" && markerNames(move.profile, move.token);
	}

	/** Keep a durable move's writer whose connection is gone, for its process to take back. */
	#unbind(move: Move, participant: Participant): void {
		const key = `${UNBOUND}${participant.pid}`;
		const kept = move.participants.get(key);
		if (!kept) {
			move.participants.set(key, participant);
			return;
		}
		for (const id of participant.ids) kept.ids.add(id);
		kept.adopted &&= participant.adopted;
	}

	/**
	 * Whether a durable move keeps session `id` frozen for the process of `client`, reconnecting or back already on
	 * this connection.
	 */
	#keptBy(id: string, client: ModuleClient): boolean {
		for (const move of this.#moves.values()) {
			if (!move.authority) continue;
			const back = move.participants.get(client.connectionId);
			const participant = move.participants.get(`${UNBOUND}${client.pid}`) ?? (back?.returned ? back : undefined);
			if (participant?.ids.has(id) && isSameProcess(client.pid, participant.startedAt)) return true;
		}
		return false;
	}

	/**
	 * The writer process of `lease` took it back on the connection `owner`: it is again the participant of each
	 * durable move that kept it. A kept move leaves it frozen until the move is resumed; one being aborted thaws it.
	 */
	#rebind(lease: Lease, owner: string): void {
		const key = `${UNBOUND}${lease.pid}`;
		for (const move of this.#moves.values()) {
			const participant = move.participants.get(key);
			if (!participant) continue;
			if (
				participant.startedAt !== undefined &&
				lease.startedAt !== undefined &&
				participant.startedAt !== lease.startedAt
			) {
				continue;
			}
			move.participants.delete(key);
			const bound = move.participants.get(owner);
			if (bound) {
				for (const id of participant.ids) bound.ids.add(id);
				bound.adopted &&= participant.adopted;
				bound.returned = true;
			} else {
				move.participants.set(owner, { ...participant, returned: true });
			}
			move.again = true;
			this.#resumeWaiting(move);
		}
	}

	/** Thaw a writer that came back to a move being aborted, or recover a move whose coordinator is gone. */
	#resumeWaiting(move: Move): void {
		if (!move.again || move.busy || !this.#moves.has(move.token)) return;
		move.again = false;
		if (move.orphan) {
			void this.#recover(move);
		} else if (move.phase === "aborted") {
			void this.#run(move, () => this.#thaw(move)).catch(error =>
				logger.warn("Could not undo freeze", { error: errorMessage(error) }),
			);
		}
	}

	#phaseError(move: Move): Error {
		return new Error(move.failure ?? `Move is already ${move.phase}`);
	}

	#fenceError(move: Move): Error {
		if (move.orphan && move.phase !== "preparing" && move.phase !== "aborted") {
			return new Error(
				`Project move is indeterminate: inspect the incomplete move and paused writers for ${move.profile}`,
			);
		}
		return new Error(`Another project move is in progress for ${move.profile}; retry after its writers thaw`);
	}

	/**
	 * Reserve a rename's destination for a claim: the destination is listed beside the current file until a settle of
	 * this reservation decides which one stays. No reservation starts while a move fences, or while another
	 * reservation of the claim is pending, so no move plans around an undecided rename.
	 */
	#reserveOwnerFile(lease: Lease, request: SessionOwnerReservation): boolean {
		const session = lease.session!;
		if (this.#fences.size) throw new Error("Cannot reserve a session file during a project move");
		if (lease.settled?.reservation === request.reservation) {
			throw new Error(`Rename reservation ${request.reservation} of session ${session.id} is already settled`);
		}
		const pending = session.pending;
		if (pending?.reservation === request.reservation && pending.file === request.file) return true;
		if (pending) throw new Error(`Session ${session.id} already has a pending rename reservation`);
		lease.session = { ...session, pending: request };
		return true;
	}

	/**
	 * Decide a reservation: `file` is its destination when the rename committed, else the current file. Only the
	 * pending reservation's id applies; a repeat of the last settled one is answered `already`, and any other id is
	 * `stale` and changes nothing, so a late retry never clears a newer reservation.
	 */
	#settleOwnerFile(lease: Lease, request: SessionOwnerReservation): "applied" | "already" | "stale" {
		const { pending, ...session } = lease.session!;
		if (pending?.reservation === request.reservation) {
			if (request.file !== pending.file && request.file !== session.file) {
				throw new Error("A rename settles to its reserved destination or to the current file");
			}
			lease.session = { ...session, file: request.file };
			lease.settled = request;
			return "applied";
		}
		const settled = lease.settled;
		return settled?.reservation === request.reservation && settled.file === request.file ? "already" : "stale";
	}

	async #run(move: Move, operation: () => Promise<void>): Promise<void> {
		move.busy = true;
		try {
			await operation();
		} finally {
			move.busy = false;
			if (move.orphan && this.#moves.has(move.token)) void this.#recover(move);
			else this.#resumeWaiting(move);
		}
	}

	#notify(owner: string, control: MoveControl): Promise<void> {
		const listener = this.#listeners.get(owner);
		const tunnel = listener?.tunnel;
		if (!listener || !tunnel) throw new Error(`No live listener for writer ${owner} to ACK ${control.phase}`);
		const id = crypto.randomUUID();
		const reply = Promise.withResolvers<void>();
		const timer = setTimeout(
			() => settle(`ACK timed out after ${this.#ackTimeoutMs} ms; inspect the writer`),
			this.#ackTimeoutMs,
		);
		timer.unref();
		const settle = (error?: string) => {
			clearTimeout(timer);
			listener.pending.delete(id);
			if (error === undefined) reply.resolve();
			else reply.reject(new Error(`Writer ${listener.client.pid} did not ACK ${control.phase}: ${error}`));
		};
		listener.pending.set(id, settle);
		try {
			tunnel.send(`${JSON.stringify({ id, control })}\n`);
		} catch (error) {
			settle(errorMessage(error));
		}
		return reply.promise;
	}

	async #freeze(move: Move, ids: string[]): Promise<void> {
		try {
			const sends = new Map<string, Participant>();
			for (const id of ids) {
				const key = `session:${id}`;
				const lease = this.#lease(key);
				if (lease && lease.profile !== move.profile && !move.also.includes(lease.profile)) {
					throw new Error(`Cannot freeze session ${id}: it is owned by profile ${lease.profile}`);
				}
				const reserved = this.#reservations.get(key);
				if (reserved && reserved !== move) throw this.#fenceError(reserved);
				if (!reserved) {
					this.#reservations.set(key, move);
					move.reserved.add(key);
				}
				// Unclaimed ids are fenced even against other profiles; the coordinator can hold its own temporary keys.
				if (!lease || (lease.owner === move.coordinator && !lease.session)) continue;
				// An orphan's writer is reconnecting: it cannot ACK a freeze.
				if (!lease.session || lease.owner === undefined || !this.#listeners.get(lease.owner)?.tunnel) {
					throw new Error(`Cannot freeze session ${id}: writer has no move listener`);
				}
				if (move.participants.get(lease.owner)?.ids.has(id)) continue;
				let batch = sends.get(lease.owner);
				if (!batch) {
					batch = { pid: lease.pid, startedAt: lease.startedAt, ids: new Set(), adopted: false };
					sends.set(lease.owner, batch);
				}
				batch.ids.add(id);
			}
			const joined = new Set<string>();
			for (const [owner, batch] of sends) {
				let p = move.participants.get(owner);
				if (!p) {
					move.participants.set(owner, (p = { ...batch, ids: new Set() }));
					joined.add(owner);
				}
				for (const id of batch.ids) p.ids.add(id);
			}
			// A durable move saves each writer before the writer freezes: a restart keeps it frozen.
			if (move.authority && sends.size) {
				try {
					await this.#saveFor(move.authority);
				} catch (error) {
					for (const [owner, batch] of sends) {
						if (joined.has(owner)) move.participants.delete(owner);
						else for (const id of batch.ids) move.participants.get(owner)?.ids.delete(id);
					}
					throw error;
				}
			}
			await allReplies(
				Array.from(sends, ([owner, batch]) =>
					this.#notify(owner, {
						phase: "freeze",
						token: move.token,
						ids: [...batch.ids],
						...(move.authority !== undefined && { recover: true as const }),
					}),
				),
			);
			if (move.failure) throw this.#phaseError(move);
		} catch (error) {
			move.phase = "aborted";
			move.failure = errorMessage(error);
			try {
				await this.#thaw(move);
			} catch (undoError) {
				throw new Error(`${move.failure}; could not undo freeze: ${errorMessage(undoError)}`);
			}
			throw error;
		}
	}

	async #adopt(move: Move): Promise<void> {
		const paths = move.paths!;
		const control: MoveControl = { phase: "moved", token: move.token, paths, ...(move.keys && { keys: move.keys }) };
		let failure: unknown;
		try {
			await allReplies(
				Array.from(move.participants, async ([owner, p]) => {
					if (p.adopted) return;
					try {
						await this.#notify(owner, control);
					} catch (error) {
						// Orphan recovery waits for every surviving control connection; dead ones lost their grants.
						if (move.orphan && !move.participants.has(owner)) return;
						throw error;
					}
					p.adopted = true;
					for (const id of p.ids) {
						const lease = this.#claims.get(`session:${id}`);
						if (lease?.owner !== owner || !lease.session) continue;
						const s = lease.session;
						lease.session = {
							...s,
							file: remapOwnerFile(s, move.keys, paths),
							cwd: s.cwd && remapMovePath(s.cwd, paths),
							directories: s.directories?.map(d => remapMovePath(d, paths)),
						};
					}
				}),
			);
		} catch (error) {
			failure = error;
		}
		if (move.authority) {
			try {
				await this.#saveFor(move.authority);
			} catch (error) {
				if (failure === undefined) throw error;
				logger.warn("Could not save the project move authority", { error: errorMessage(error) });
			}
		}
		if (failure !== undefined) throw failure;
	}

	async #thaw(move: Move): Promise<void> {
		await allReplies(
			Array.from(move.participants.keys(), async owner => {
				if (owner.startsWith(UNBOUND)) return;
				try {
					await this.#notify(owner, { phase: "thaw", token: move.token });
				} catch (error) {
					if (!move.orphan || move.participants.has(owner)) throw error;
				}
				move.participants.delete(owner);
			}),
		);
		// A durable move's writer whose connection is gone stays frozen until its process comes back or exits.
		for (const [owner, p] of move.participants) {
			if (owner.startsWith(UNBOUND) && !isSameProcess(p.pid, p.startedAt)) move.participants.delete(owner);
		}
		const waiting = Array.from(move.participants.values(), p => p.pid);
		if (waiting.length) throw new Error(`Cannot thaw: writer ${waiting.join(", ")} has not reconnected`);
	}

	async #finish(move: Move): Promise<void> {
		await this.#thaw(move);
		for (const key of move.reserved) this.#reservations.delete(key);
		for (const spelling of [move.profile, ...move.also]) {
			if (this.#fences.get(spelling) === move) this.#fences.delete(spelling);
		}
		this.#moves.delete(move.token);
		if (!move.authority) return;
		const { token, profile, also, authority } = move;
		const state = move.phase === "committed" ? "finished" : "aborted";
		this.#tombstones.set(token, { token, profile, also, state, authority });
		await this.#saveFor(authority);
	}

	/**
	 * Disconnect during publication is not proof of rollback. Only a known committed map can be adopted, and only for
	 * a move `omp mv --recover` cannot finish: a durable move that may have published waits for `resumeMove`.
	 */
	async #recover(move: Move): Promise<void> {
		if (move.busy) {
			move.again = true;
			return;
		}
		if (this.#retained(move)) {
			logger.warn("Project move fence kept for omp mv --recover", { profile: move.profile, phase: move.phase });
			return;
		}
		move.busy = true;
		try {
			if (move.phase === "publishing") throw this.#fenceError(move);
			if (move.phase === "committed") await this.#adopt(move);
			// A durable move the marker does not name published nothing.
			if (move.authority) move.phase = "aborted";
			await this.#finish(move);
		} catch (error) {
			logger.warn("Project move fence retained after coordinator disconnect", {
				profile: move.profile,
				error: errorMessage(error),
			});
		} finally {
			move.busy = false;
			this.#resumeWaiting(move);
		}
	}

	#lostListener(listener: Listener): void {
		for (const settle of listener.pending.values()) settle("writer disconnected");
		for (const move of this.#moves.values()) {
			if (move.participants.has(listener.client.connectionId)) this.#participantLost(move, listener.client);
		}
	}

	#participantLost(move: Move, client: ModuleClient): void {
		if (move.phase !== "preparing") return;
		move.failure = `Cannot publish: frozen writer ${client.pid} disconnected`;
		move.phase = "aborted";
		if (!move.busy) {
			void this.#run(move, () => this.#thaw(move)).catch(error =>
				logger.warn("Could not undo freeze", { error: errorMessage(error) }),
			);
		}
	}

	disconnected(client: ModuleClient): void {
		const owner = client.connectionId;
		const listener = this.#listeners.get(owner);
		if (listener) {
			this.#listeners.delete(owner);
			if (listener.invitation) this.#invitations.delete(listener.invitation);
			for (const settle of listener.pending.values()) settle("writer disconnected");
			const tunnel = listener.tunnel;
			listener.tunnel = undefined;
			tunnel?.close();
		}
		// A live process gets its claims back on a new connection (`resumed`); an exited one never comes back.
		const until = Date.now() + this.#graceMs;
		const released = new Set<string>();
		for (const [key, lease] of this.#claims) {
			if (lease.owner !== owner) {
				this.#lease(key);
			} else if (isSameProcess(lease.pid, lease.startedAt)) {
				lease.owner = undefined;
				lease.until = until;
			} else {
				this.#claims.delete(key);
				if (lease.authority) released.add(lease.authority);
			}
		}
		for (const dir of released) {
			void this.#saveFor(dir).catch(error =>
				logger.warn("Could not save released session registrations", { error: errorMessage(error) }),
			);
		}
		for (const move of this.#moves.values()) {
			const participant = move.participants.get(owner);
			if (participant) {
				move.participants.delete(owner);
				if (move.authority && isSameProcess(participant.pid, participant.startedAt)) {
					// A durable move keeps the writer: its client stays frozen until the daemon thaws it.
					this.#unbind(move, participant);
					if (move.phase === "preparing") this.#participantLost(move, client);
				} else if ((move.phase === "publishing" || move.phase === "committed") && !participant.adopted) {
					move.failure = `Writer ${client.pid} disconnected before confirming its committed paths`;
				} else {
					this.#participantLost(move, client);
				}
			}
			if (move.coordinator === owner) move.orphan = true;
			if (move.orphan && (move.coordinator === owner || participant)) void this.#recover(move);
		}
	}
}

export const sessionLeasesModule = new SessionLeasesModule();
