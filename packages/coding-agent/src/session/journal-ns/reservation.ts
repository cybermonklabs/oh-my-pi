/**
 * Session-ID reservation and the offline migration lock, in the host reservation anchor (design N1).
 *
 * The reservation is separate from the physical writer lease: it is keyed by the session ID alone, so a second
 * filename for a reserved ID refuses even when both physical slots are free. Each ID has one established record,
 * `A/ids/<idKey>.<nonce>.lease`, allocated once under the anchor's gate and reopened without `O_CREAT`; the holder
 * keeps a native lease on it. One process reuses its reservation with a reference count.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import {
	ANCHOR_FORMAT,
	type AnchorRegistry,
	anchorIdentity,
	anchorPath,
	anchorRefusal,
	readAnchorRegistry,
	type ReservationAnchor,
	resolveReservationAnchor,
} from "./anchor";
import {
	type AllocationLog,
	appendAllocation,
	createExclusive,
	fsyncDirectory,
	gatePrimitiveRefusal,
	identityKey,
	readAllocationLog,
	sameIdentity,
	unavailable,
	verifyLeaseRecord,
} from "./domain";
import { errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { pauseSync } from "./gates";
import { journalNsHooks } from "./hooks";
import { type FileIdentity, journalNsNative, type NsDirectoryHandle, type NsLeaseHandle } from "./native";

export interface IdReservation {
	readonly __brand: "IdReservation";
	readonly sessionId: string;
	readonly held: boolean;
	release(): void;
}

/**
 * The anchor's gate is held only for a short allocation (a registry read, a log tail read, one appended record). It
 * is polled for up to this long, with a backoff of at most `ANCHOR_GATE_MAX_DELAY_MS`. A slow disk can stretch one
 * allocation far past a fixed number of short retries, and contention on the anchor says nothing about the ID, so it
 * is never answered `busy` (D.4 keeps `busy` for an ID another process holds).
 */
const ANCHOR_GATE_WAIT_MS = 10_000;
const ANCHOR_GATE_MAX_DELAY_MS = 25;

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The record key of `sessionId`: itself when it is a safe file name, else `h-` and 16 hex of its SHA-256. */
export function idKeyFor(sessionId: string): string {
	if (SAFE_ID.test(sessionId)) return sessionId;
	return `h-${createHash("sha256").update(sessionId).digest("hex").slice(0, 16)}`;
}

function idWindowsKey(anchor: ReservationAnchor, idKey: string): string {
	return `omp-ns-id-${anchor.account}-${idKey}`;
}

function anchorLog(anchor: ReservationAnchor, identity: FileIdentity, registry: AnchorRegistry): AllocationLog {
	return {
		dir: anchor.path,
		path: anchorPath(anchor, "allocations"),
		identity: registry.allocationLog,
		registryId: registry.registryId,
		cacheKey: `anchor:${identityKey(identity)}`,
		leaseDir: anchorPath(anchor, "ids"),
		leasePath: record => anchorPath(anchor, "ids", `${record.slotKey}.${record.nonce}.lease`),
	};
}

/**
 * Run `body` under the anchor's own directory gate, whose route must still reach the directory the handle opened.
 * Contention is waited out for up to `ANCHOR_GATE_WAIT_MS`; a gate held past that is `lock-domain-unavailable`.
 */
function withAnchorGate<T>(anchor: ReservationAnchor, body: (identity: FileIdentity) => T | NsRefusal): T | NsRefusal {
	const native = journalNsNative();
	let handle: NsDirectoryHandle;
	try {
		handle = native.openDirectory(anchor.path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return anchorRefusal({ ...anchor, state: "missing" });
		return ioRefusal(anchor.path, error);
	}
	try {
		const waitMs = journalNsHooks().anchorGateWaitMs?.() ?? ANCHOR_GATE_WAIT_MS;
		const deadline = performance.now() + waitMs;
		let delay = 1;
		for (;;) {
			let acquired: boolean;
			try {
				acquired = handle.tryLockGate();
			} catch (error) {
				return gatePrimitiveRefusal(anchor.path, error);
			}
			if (acquired) break;
			if (performance.now() >= deadline) {
				const reason = `the reservation anchor's gate stayed held for ${waitMs} ms; the ID's state is unknown`;
				return unavailable(anchor.path, reason);
			}
			pauseSync(delay);
			delay = Math.min(delay * 2, ANCHOR_GATE_MAX_DELAY_MS);
		}
		const identity = { volume: handle.volume, fileId: handle.fileId };
		const routed = anchorIdentity(anchor);
		if (isRefusal(routed)) return routed;
		if (!sameIdentity(routed, identity)) {
			return anchorRefusal(anchor, "the session reservation anchor was replaced");
		}
		return body(identity);
	} finally {
		handle.close();
	}
}

/** Open an established lease record without creating it, verify it is the registered file, and try its lease. */
function takeLease(
	dir: string,
	file: string,
	windowsKey: string,
	expected: FileIdentity,
): NsLeaseHandle | { readonly contended: true } | NsRefusal {
	let lease: NsLeaseHandle;
	try {
		lease = journalNsNative().openLease(file, windowsKey);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return unavailable(dir, `the established lease record ${file} is missing`);
		return ioRefusal(file, error);
	}
	if (!sameIdentity(lease, expected)) {
		lease.close();
		return unavailable(dir, `the established lease record ${file} was substituted`);
	}
	let acquired: boolean;
	try {
		acquired = lease.tryLock();
	} catch (error) {
		lease.close();
		return gatePrimitiveRefusal(file, error);
	}
	if (!acquired) {
		lease.close();
		return { contended: true };
	}
	return lease;
}

interface HeldId {
	readonly lease: NsLeaseHandle;
	refs: number;
}

/** The reservations this process holds, by session ID; each handle counts one reference. */
const heldIds = new Map<string, HeldId>();
const liveReservations = new WeakSet<IdReservation>();

function reservationHandle(sessionId: string, held: HeldId): IdReservation {
	let released = false;
	const handle: IdReservation = {
		__brand: "IdReservation",
		sessionId,
		get held() {
			return !released;
		},
		release() {
			if (released) return;
			released = true;
			held.refs--;
			if (held.refs > 0) return;
			heldIds.delete(sessionId);
			held.lease.unlock();
			held.lease.close();
		},
	};
	liveReservations.add(handle);
	return handle;
}

/** True when `reservation` is a handle this module issued, still held, for `sessionId`. */
export function holdsReservation(reservation: IdReservation, sessionId: string): boolean {
	return liveReservations.has(reservation) && reservation.held && reservation.sessionId === sessionId;
}

/** The anchor this process uses, activated; never created here. */
function usableAnchor(): { readonly anchor: ReservationAnchor } | NsRefusal {
	const anchor = resolveReservationAnchor();
	if (anchor.state !== "ok") return anchorRefusal(anchor);
	return { anchor };
}

/**
 * Acquire or reuse (same process, reference counted) the host reservation for `sessionId`. A missing, replaced,
 * insecure or unactivated anchor is `lock-domain-unavailable` with the provisioning command; another process holding
 * the ID is `busy`. A missing or substituted established record is `lock-domain-unavailable`, never a new first use.
 */
export function reserveSessionId(sessionId: string): IdReservation | NsRefusal {
	if (sessionId === "") throw new JournalNsUsageError("a session ID reservation needs a session ID");
	const reused = heldIds.get(sessionId);
	if (reused) {
		reused.refs++;
		return reservationHandle(sessionId, reused);
	}
	const usable = usableAnchor();
	if (isRefusal(usable)) return usable;
	const { anchor } = usable;
	const idKey = idKeyFor(sessionId);
	const located = withAnchorGate(anchor, identity => {
		const registry = readAnchorRegistry(anchor, identity);
		if (registry === undefined) return anchorRefusal(anchor, "the session reservation anchor is not activated");
		if (isRefusal(registry)) return registry;
		const log = anchorLog(anchor, identity, registry);
		const view = readAllocationLog(log);
		if (isRefusal(view)) return view;
		const established = view.slots.get(idKey);
		if (!established) {
			const record = appendAllocation(view, idKey);
			return isRefusal(record) ? record : { log, record };
		}
		const refusal = verifyLeaseRecord(log, established);
		return refusal ?? { log, record: established };
	});
	if (isRefusal(located)) return located;
	const { log, record } = located;
	const file = log.leasePath(record);
	const lease = takeLease(anchor.path, file, idWindowsKey(anchor, idKey), record.lease);
	if (isRefusal(lease)) return lease;
	if ("contended" in lease) return { kind: "busy", path: file };
	const held: HeldId = { lease, refs: 1 };
	heldIds.set(sessionId, held);
	return reservationHandle(sessionId, held);
}

/**
 * `held` for a confirmed holder; `free` only when the anchor proves the ID was never allocated or its established
 * record is not held; `unknown` for anything it cannot determine (a missing or insecure anchor, an unreadable log,
 * an established record now missing). Never scans session paths and never takes the reservation.
 */
export function probeSessionId(sessionId: string): "held" | "free" | "unknown" {
	if (heldIds.has(sessionId)) return "held";
	const usable = usableAnchor();
	if (isRefusal(usable)) return "unknown";
	const { anchor } = usable;
	const identity = anchorIdentity(anchor);
	if (isRefusal(identity)) return "unknown";
	const registry = readAnchorRegistry(anchor, identity);
	if (registry === undefined || isRefusal(registry)) return "unknown";
	const log = anchorLog(anchor, identity, registry);
	const view = readAllocationLog(log);
	if (isRefusal(view)) return "unknown";
	const idKey = idKeyFor(sessionId);
	const record = view.slots.get(idKey);
	if (!record) return "free";
	let probed: "held" | "free" | "absent";
	try {
		probed = journalNsNative().probeLease(log.leasePath(record), idWindowsKey(anchor, idKey));
	} catch {
		return "unknown";
	}
	if (probed === "held") return "held";
	if (probed === "absent" || verifyLeaseRecord(log, record)) return "unknown";
	return "free";
}

export interface OfflineMigration {
	readonly __brand: "OfflineMigration";
	release(): void;
}

const liveMigrations = new WeakSet<OfflineMigration>();

/** True while `migration` is a held lock this module issued. */
export function isLiveMigration(migration: OfflineMigration): boolean {
	return liveMigrations.has(migration);
}

/**
 * First activation of a provisioned anchor, offline under its gate: the ID directory, the empty allocation log, the
 * migration lease record and then the registry, published without replacement. Parts left by an interrupted
 * activation are adopted only while no registry exists and only when they are what activation writes.
 */
function activateAnchor(anchor: ReservationAnchor, identity: FileIdentity): AnchorRegistry | NsRefusal {
	const ids = anchorPath(anchor, "ids");
	try {
		fs.mkdirSync(ids, { mode: 0o700 });
	} catch (error) {
		if (errorCode(error) !== "EEXIST") return ioRefusal(ids, error);
		if (fs.readdirSync(ids).length > 0)
			return anchorRefusal(anchor, "the unactivated anchor already holds ID records");
	}
	const adoptEmpty = (file: string): FileIdentity | NsRefusal => {
		try {
			return createExclusive(file, "");
		} catch (error) {
			if (errorCode(error) !== "EEXIST") return ioRefusal(file, error);
			const stat = fs.lstatSync(file, { bigint: true });
			if (!stat.isFile() || stat.size !== 0n) {
				return anchorRefusal(anchor, `the unactivated anchor holds a foreign ${file}`);
			}
			return { volume: String(stat.dev), fileId: String(stat.ino) };
		}
	};
	const allocationLog = adoptEmpty(anchorPath(anchor, "allocations"));
	if (isRefusal(allocationLog)) return allocationLog;
	const migrationLease = adoptEmpty(anchorPath(anchor, "migration.lease"));
	if (isRefusal(migrationLease)) return migrationLease;
	const registry: AnchorRegistry = {
		format: ANCHOR_FORMAT,
		registryId: randomBytes(16).toString("hex"),
		dir: identity,
		role: "reservations",
		account: anchor.account,
		allocationLog,
		migrationLease,
	};
	const staged = anchorPath(anchor, `registry.${randomBytes(8).toString("hex")}.tmp`);
	try {
		createExclusive(staged, `${JSON.stringify(registry)}\n`);
		journalNsNative().renameNoReplace(staged, anchorPath(anchor, "registry"));
		fsyncDirectory(anchor.path);
	} catch (error) {
		fs.rmSync(staged, { force: true });
		return ioRefusal(anchorPath(anchor, "registry"), error);
	}
	return registry;
}

/**
 * Take the offline migration lock (`A/migration.lease`) of the anchor this process uses. The first call on a
 * provisioned anchor activates it. Another holder is `busy`; an unusable anchor refuses with the provisioning
 * command. The online path never calls this.
 */
export function acquireOfflineMigration(): OfflineMigration | NsRefusal {
	const usable = usableAnchor();
	if (isRefusal(usable)) return usable;
	const { anchor } = usable;
	const registry = withAnchorGate(anchor, identity => {
		const existing = readAnchorRegistry(anchor, identity);
		return existing ?? activateAnchor(anchor, identity);
	});
	if (isRefusal(registry)) return registry;
	const file = anchorPath(anchor, "migration.lease");
	const lease = takeLease(anchor.path, file, `omp-ns-migration-${anchor.account}`, registry.migrationLease);
	if (isRefusal(lease)) return lease;
	if ("contended" in lease) return { kind: "busy", path: file };
	let released = false;
	const migration: OfflineMigration = {
		__brand: "OfflineMigration",
		release() {
			if (released) return;
			released = true;
			liveMigrations.delete(migration);
			lease.unlock();
			lease.close();
		},
	};
	liveMigrations.add(migration);
	return migration;
}
