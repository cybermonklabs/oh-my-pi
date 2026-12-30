/**
 * The protected metadata of one physical directory (design N.4, N1): `.omp-ns/` with its registry, its append-only
 * allocation log and its established slot lease records.
 *
 * A directory the module creates exclusively is ready at once. An existing directory without a registry is read-only
 * until the offline initialization (`omp session init-file-storage --apply`). Missing, substituted or unreadable
 * metadata is `lock-domain-unavailable`, never a first use.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { activeAnchor, type ReservationBinding } from "./anchor";
import { errorCode, ioRefusal, isRefusal, type NsRefusal } from "./errors";
import { type NamePolicy, NS_DIR, nsPath, prospectiveLocalRootRefusal } from "./names";
import { type FileIdentity, journalNsNative, type NsDirectoryHandle } from "./native";

export type DirRole = "sessions" | "archive" | "replicas" | "export" | "download-staging" | "reservations";

export interface DomainStatus {
	readonly dir: string;
	readonly identity: FileIdentity;
	readonly state: "uninitialized" | "initializing" | "ready";
	readonly role?: DirRole;
	readonly namePolicy?: "exact" | "ascii-fold";
	readonly problem?: string;
}

/** `D/.omp-ns/registry`: replaced only under the directory gate, by stage-then-rename inside `.omp-ns/tmp`. */
export interface Registry {
	readonly format: typeof NS_FORMAT;
	readonly registryId: string;
	readonly dir: FileIdentity;
	readonly role: DirRole;
	readonly namePolicy: NamePolicy;
	readonly state: "initializing" | "ready";
	readonly allocationLog: FileIdentity;
	readonly customJournals: readonly string[];
	/** The host reservation anchor this directory was activated against (design N1). */
	readonly reservation: ReservationBinding;
}

/** One line of `D/.omp-ns/allocations`: the slot a key selects and its lease record `slots/<slotId>.<nonce>.lease`. */
export interface SlotRecord {
	readonly seq: number;
	readonly slotKey: string;
	readonly slotId: string;
	readonly nonce: string;
	readonly lease: FileIdentity;
}

export const NS_FORMAT = "omp-ns/1";

const DIR_ROLES: Record<DirRole, true> = {
	sessions: true,
	archive: true,
	replicas: true,
	export: true,
	"download-staging": true,
	reservations: true,
};

/** The subdirectories of `.omp-ns/`, all created with the domain (mode 0o700). */
export const NS_SUBDIRS = ["slots", "decisions", "stage", "trees", "tree-intents", "retained", "receipts", "tmp"];

export const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** The command an operator runs to make an existing directory writable. */
export function rerunCommand(dir: string): string {
	return `omp session init-file-storage --apply --session-dir ${dir}`;
}

export function identityKey(identity: FileIdentity): string {
	return `${identity.volume}:${identity.fileId}`;
}

export function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
	return a.volume === b.volume && a.fileId === b.fileId;
}

export function identityOfStat(stat: fs.BigIntStats): FileIdentity {
	return { volume: String(stat.dev), fileId: String(stat.ino) };
}

/**
 * Whether `mode` is the one a sealed file keeps: read-only to its owner and writable by nobody. Where the host
 * carries POSIX modes that is exactly `0o400`. Windows has one read-only attribute, which Node reports as `0o444`
 * (and `0o666` while the file is writable), so there the check is that no write bit is set.
 */
export function sealedMode(mode: number, platform: NodeJS.Platform = process.platform): boolean {
	const bits = mode & 0o777;
	return platform === "win32" ? (bits & 0o222) === 0 : bits === 0o400;
}

/**
 * Rename `from` onto `to`, which a publication left sealed. A POSIX host replaces a read-only file because the
 * directory's own rights govern the rename; Windows refuses it (`EPERM`), so there the destination's read-only
 * attribute is cleared first, and put back when the rename does not happen.
 */
export function renameOverSealed(from: string, to: string, platform: NodeJS.Platform = process.platform): void {
	if (platform !== "win32") {
		fs.renameSync(from, to);
		return;
	}
	const stat = fs.lstatSync(to, { bigint: true, throwIfNoEntry: false });
	const unseal = stat?.isFile() === true && sealedMode(Number(stat.mode & 0o777n), platform);
	if (unseal) fs.chmodSync(to, 0o600);
	try {
		fs.renameSync(from, to);
	} catch (error) {
		if (unseal) {
			try {
				fs.chmodSync(to, 0o400);
			} catch {
				// The destination is gone or unreadable: the rename's own error is what the caller answers.
			}
		}
		throw error;
	}
}

/**
 * Remove `file`, which a publication left sealed. A POSIX host removes a read-only file because the directory's own
 * rights govern the unlink; Windows refuses one whose read-only attribute is set (`EPERM`), so there the attribute is
 * cleared first, and put back when the unlink does not happen.
 */
export function unlinkSealed(file: string, platform: NodeJS.Platform = process.platform): void {
	if (platform !== "win32") {
		fs.unlinkSync(file);
		return;
	}
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	const unseal = stat?.isFile() === true && sealedMode(Number(stat.mode & 0o777n), platform);
	if (unseal) fs.chmodSync(file, 0o600);
	try {
		fs.unlinkSync(file);
	} catch (error) {
		if (unseal) {
			try {
				fs.chmodSync(file, 0o400);
			} catch {
				// The file is gone or unreadable: the unlink's own error is what the caller answers.
			}
		}
		throw error;
	}
}

/**
 * Whether the host refuses a rename onto a name a process still holds open. Windows keeps a name claimed by every
 * open descriptor, so a replacement closes its own descriptors on the destination first; a POSIX host replaces the
 * name and leaves each open descriptor on the file it was opened at.
 */
export function renameNeedsClosedTarget(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "win32";
}

function isDirRole(value: unknown): value is DirRole {
	return typeof value === "string" && Object.hasOwn(DIR_ROLES, value);
}

export function isIdentity(value: unknown): value is FileIdentity {
	if (typeof value !== "object" || value === null || !("volume" in value) || !("fileId" in value)) return false;
	return typeof value.volume === "string" && typeof value.fileId === "string";
}

/** The registry `text` as a record, or what is wrong with it. */
function parseRegistry(text: string): Registry | string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return "the registry is not valid JSON";
	}
	if (typeof value !== "object" || value === null) return "the registry is not an object";
	const record: Partial<Record<keyof Registry, unknown>> = value;
	if (record.format !== NS_FORMAT) return `the registry format is not ${NS_FORMAT}`;
	if (typeof record.registryId !== "string" || record.registryId === "") return "the registry has no registryId";
	if (!isIdentity(record.dir)) return "the registry names no directory identity";
	if (!isDirRole(record.role)) return "the registry role is unknown";
	if (record.namePolicy !== "exact" && record.namePolicy !== "ascii-fold")
		return "the registry name policy is unknown";
	if (record.state !== "initializing" && record.state !== "ready") return "the registry state is unknown";
	if (!isIdentity(record.allocationLog)) return "the registry names no allocation log identity";
	const custom = record.customJournals;
	if (!Array.isArray(custom) || !custom.every(name => typeof name === "string")) {
		return "the registry custom journals are malformed";
	}
	const reservation = record.reservation;
	if (
		typeof reservation !== "object" ||
		reservation === null ||
		!("anchor" in reservation) ||
		!isIdentity(reservation.anchor) ||
		!("account" in reservation) ||
		typeof reservation.account !== "string"
	) {
		return "the registry names no session reservation anchor";
	}
	return {
		format: NS_FORMAT,
		registryId: record.registryId,
		dir: { volume: record.dir.volume, fileId: record.dir.fileId },
		role: record.role,
		namePolicy: record.namePolicy,
		state: record.state,
		allocationLog: { volume: record.allocationLog.volume, fileId: record.allocationLog.fileId },
		customJournals: custom,
		reservation: {
			anchor: { volume: reservation.anchor.volume, fileId: reservation.anchor.fileId },
			account: reservation.account,
		},
	};
}

/**
 * What makes `registry` not this directory's, if anything. A registry copied from another directory names that
 * directory's identity.
 */
export function registryProblem(registry: Registry, identity: FileIdentity): string | undefined {
	if (!sameIdentity(registry.dir, identity)) {
		return `the registry belongs to directory ${identityKey(registry.dir)}, not ${identityKey(identity)}`;
	}
	return undefined;
}

export interface LoadedDomain {
	readonly status: DomainStatus;
	/** Present when the registry is readable and this directory's. */
	readonly registry?: Registry;
}

/** Read `dir`'s domain state for the directory whose handle reported `identity`. Never writes. */
export function loadDomain(dir: string, identity: FileIdentity): LoadedDomain {
	const base = { dir, identity };
	let nsStat: fs.Stats | undefined;
	try {
		nsStat = fs.lstatSync(path.join(dir, NS_DIR), { throwIfNoEntry: false });
	} catch (error) {
		return { status: { ...base, state: "initializing", problem: `the metadata is unreadable: ${errorCode(error)}` } };
	}
	if (!nsStat) return { status: { ...base, state: "uninitialized" } };
	if (!nsStat.isDirectory()) {
		return { status: { ...base, state: "initializing", problem: `${NS_DIR} is not a directory` } };
	}
	let text: string;
	try {
		text = fs.readFileSync(nsPath(dir, "registry"), "utf8");
	} catch (error) {
		const problem =
			errorCode(error) === "ENOENT"
				? `${NS_DIR} has no registry (an interrupted initialization)`
				: `the registry is unreadable: ${errorCode(error)}`;
		return { status: { ...base, state: "initializing", problem } };
	}
	const registry = parseRegistry(text);
	if (typeof registry === "string") return { status: { ...base, state: "initializing", problem: registry } };
	const status = { ...base, state: registry.state, role: registry.role, namePolicy: registry.namePolicy };
	const problem = registryProblem(registry, identity);
	if (problem) return { status: { ...status, problem } };
	return { status, registry };
}

/** The state of `dir`'s domain. Never writes and takes no lock. */
export function inspectDirectory(dir: string): DomainStatus | NsRefusal {
	const abs = path.resolve(dir);
	let handle: NsDirectoryHandle;
	try {
		handle = journalNsNative().openDirectory(abs);
	} catch (error) {
		return ioRefusal(abs, error);
	}
	const identity = { volume: handle.volume, fileId: handle.fileId };
	handle.close();
	return loadDomain(abs, identity).status;
}

/** The refusal for a gate primitive that threw: an unavailable primitive is `unsupported`, never a fallback. */
export function gatePrimitiveRefusal(dir: string, error: unknown): NsRefusal {
	const code = errorCode(error);
	if (code && ["ENOLCK", "EOPNOTSUPP", "ENOTSUP", "EACCES", "EPERM", "ENOSYS"].includes(code)) {
		return { kind: "unsupported", path: dir, reason: `the directory gate primitive is unavailable (${code})` };
	}
	return ioRefusal(dir, error);
}

export function fsyncDirectory(dir: string): void {
	// Windows cannot open a directory for fsync; its metadata writes are ordered by the filesystem.
	if (process.platform === "win32") return;
	const fd = fs.openSync(dir, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Create `file` exclusively with `content`, flushed; returns its identity. */
export function createExclusive(file: string, content: string): FileIdentity {
	const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW, 0o600);
	try {
		if (content.length > 0) fs.writeSync(fd, content);
		fs.fsyncSync(fd);
		return identityOfStat(fs.fstatSync(fd, { bigint: true }));
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The name policy of a directory whose `.omp-ns` exists: `ascii-fold` when the native identity of `.OMP-NS` is the
 * identity of `.omp-ns` (the volume folds case), else `exact`.
 */
export function probeNamePolicy(dir: string): NamePolicy {
	const native = journalNsNative();
	const exact = native.identity(path.join(dir, NS_DIR), false);
	const alias = native.identity(path.join(dir, NS_DIR.toUpperCase()), false);
	return exact && alias && sameIdentity(exact, alias) ? "ascii-fold" : "exact";
}

/**
 * Create `dir` (its parent must exist) and make it a ready domain under its own gate: `.omp-ns/` (mode 0o700) with its
 * subdirectories, an empty allocation log and a registry naming the directory's identity, its probed name policy and
 * the activated reservation anchor. An existing directory is `occupied` and is not initialized. A directory that is, or
 * lies inside, a local root is `protected` `local-root` (D.2), and nothing is made. Without a usable, activated anchor
 * nothing is created.
 */
export function createInitializedDirectory(dir: string, role: DirRole, mode = 0o777): DomainStatus | NsRefusal {
	const abs = path.resolve(dir);
	const unit = prospectiveLocalRootRefusal(path.dirname(abs), path.basename(abs), abs);
	if (unit) return unit;
	const anchor = activeAnchor();
	if ("kind" in anchor) return anchor;
	try {
		fs.mkdirSync(abs, { mode });
	} catch (error) {
		if (errorCode(error) === "EEXIST") return { kind: "occupied", path: abs };
		return ioRefusal(abs, error);
	}
	const native = journalNsNative();
	let handle: NsDirectoryHandle;
	try {
		handle = native.openDirectory(abs);
	} catch (error) {
		return ioRefusal(abs, error);
	}
	try {
		let acquired: boolean;
		try {
			acquired = handle.tryLockGate();
		} catch (error) {
			return gatePrimitiveRefusal(abs, error);
		}
		if (!acquired) return { kind: "busy", path: abs };
		const identity = { volume: handle.volume, fileId: handle.fileId };
		const routed = native.identity(abs, true);
		if (!routed || !sameIdentity(routed, identity)) {
			return { kind: "changed", path: abs, reason: "the new directory was replaced before its initialization" };
		}
		const nsDir = path.join(abs, NS_DIR);
		fs.mkdirSync(nsDir, { mode: 0o700 });
		for (const sub of NS_SUBDIRS) fs.mkdirSync(path.join(nsDir, sub), { mode: 0o700 });
		const namePolicy = probeNamePolicy(abs);
		const allocationLog = createExclusive(nsPath(abs, "allocations"), "");
		const registry: Registry = {
			format: NS_FORMAT,
			registryId: randomBytes(16).toString("hex"),
			dir: identity,
			role,
			namePolicy,
			state: "ready",
			allocationLog,
			customJournals: [],
			reservation: { anchor: anchor.identity, account: anchor.anchor.account },
		};
		const staged = nsPath(abs, "tmp", `registry.${randomBytes(8).toString("hex")}`);
		createExclusive(staged, `${JSON.stringify(registry)}\n`);
		native.renameNoReplace(staged, nsPath(abs, "registry"));
		fsyncDirectory(nsDir);
		fsyncDirectory(abs);
		fsyncDirectory(path.dirname(abs));
		return { dir: abs, identity, state: "ready", role, namePolicy };
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS") {
			return { kind: "unsupported", path: abs, reason: `a primitive the namespace needs is unavailable (${code})` };
		}
		return ioRefusal(abs, error);
	} finally {
		handle.close();
	}
}

/** The allocation log as this process last read it under its gate. */
interface AllocationCache {
	readonly key: string;
	offset: number;
	seq: number;
	readonly slots: Map<string, SlotRecord>;
	readonly slotIds: Set<string>;
}

const allocationCaches = new Map<string, AllocationCache>();

/**
 * An append-only allocation log and the lease records its lines register: a directory's `.omp-ns/allocations` with
 * `slots/`, or the reservation anchor's `allocations` with `ids/`.
 */
export interface AllocationLog {
	/** The directory a refusal names. */
	readonly dir: string;
	readonly path: string;
	/** The log's registered identity. */
	readonly identity: FileIdentity;
	/** The registry the log belongs to: a new registry starts a new cache. */
	readonly registryId: string;
	/** One cache per physical directory. */
	readonly cacheKey: string;
	readonly leaseDir: string;
	leasePath(record: { readonly slotKey: string; readonly slotId: string; readonly nonce: string }): string;
}

/** A log read under its held gate. */
export interface AllocationView {
	readonly log: AllocationLog;
	readonly slots: ReadonlyMap<string, SlotRecord>;
}

/** A domain read under its held gate: only gate code builds one, and only a covering token hands it out. */
export interface GatedDomain extends AllocationView {
	readonly dir: string;
	readonly identity: FileIdentity;
	readonly registry: Registry;
}

export function unavailable(dir: string, reason: string): NsRefusal {
	return { kind: "lock-domain-unavailable", dir, reason };
}

function parseSlotLine(line: string): SlotRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const record: Partial<Record<keyof SlotRecord, unknown>> = value;
	if (typeof record.seq !== "number" || typeof record.slotKey !== "string") return undefined;
	if (typeof record.slotId !== "string" || !/^[0-9a-f]{16}$/.test(record.slotId)) return undefined;
	if (typeof record.nonce !== "string" || !/^[0-9a-f]{16}$/.test(record.nonce)) return undefined;
	if (!isIdentity(record.lease)) return undefined;
	return {
		seq: record.seq,
		slotKey: record.slotKey,
		slotId: record.slotId,
		nonce: record.nonce,
		lease: { volume: record.lease.volume, fileId: record.lease.fileId },
	};
}

/**
 * Read the allocation log's bytes after `cache.offset` and fold its complete lines into the cache. The log only
 * grows, one whole line per write under the gate: a shrink, a torn tail or a line out of sequence is
 * `lock-domain-unavailable`. The cache changes only when the whole tail is valid.
 */
function readAllocationTail(dir: string, cache: AllocationCache, fd: number, size: number): NsRefusal | undefined {
	if (size < cache.offset) return unavailable(dir, "the allocation log shrank");
	if (size === cache.offset) return undefined;
	const tail = new Uint8Array(size - cache.offset);
	let read = 0;
	while (read < tail.length) {
		const got = journalNsNative().readSync(fd, tail, read, tail.length - read, cache.offset + read);
		if (got === 0) return unavailable(dir, "the allocation log ended while it was read");
		read += got;
	}
	if (tail[tail.length - 1] !== 0x0a) return unavailable(dir, "the allocation log has a torn tail");
	const lines = new TextDecoder().decode(tail).split("\n");
	lines.pop();
	const added: SlotRecord[] = [];
	let seq = cache.seq;
	for (const line of lines) {
		const record = parseSlotLine(line);
		if (!record || record.seq !== seq + 1) return unavailable(dir, "the allocation log holds an unreadable line");
		const slotKeyTaken = cache.slots.has(record.slotKey) || added.some(other => other.slotKey === record.slotKey);
		const slotIdTaken = cache.slotIds.has(record.slotId) || added.some(other => other.slotId === record.slotId);
		if (slotKeyTaken || slotIdTaken) return unavailable(dir, "the allocation log allocates one slot twice");
		added.push(record);
		seq = record.seq;
	}
	for (const record of added) {
		cache.slots.set(record.slotKey, record);
		cache.slotIds.add(record.slotId);
	}
	cache.seq = seq;
	cache.offset = size;
	return undefined;
}

/** Read `log` under its held gate: once in full, then only its new tail. */
export function readAllocationLog(log: AllocationLog): AllocationView | NsRefusal {
	let fd: number;
	try {
		fd = fs.openSync(log.path, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return unavailable(log.dir, `the allocation log cannot be opened: ${errorCode(error) ?? "error"}`);
	}
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		const logIdentity = identityOfStat(stat);
		if (!sameIdentity(logIdentity, log.identity)) {
			return unavailable(log.dir, "the allocation log is not the registered one");
		}
		const key = `${log.registryId}:${identityKey(logIdentity)}`;
		let cache = allocationCaches.get(log.cacheKey);
		if (!cache || cache.key !== key) {
			cache = { key, offset: 0, seq: 0, slots: new Map(), slotIds: new Set() };
			allocationCaches.set(log.cacheKey, cache);
		}
		const refusal = readAllocationTail(log.dir, cache, fd, Number(stat.size));
		if (refusal) return refusal;
		return { log, slots: cache.slots };
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The slot keys of `log`'s complete lines, from one read without its gate (a scan outside every commit that covers the
 * directory): bytes after the last newline are a write in progress and are not read. More than `limit` lines, an
 * unreadable line or a substituted log is `lock-domain-unavailable`.
 */
export function readCompleteSlotKeys(log: AllocationLog, limit: number): readonly string[] | NsRefusal {
	let fd: number;
	try {
		fd = fs.openSync(log.path, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return unavailable(log.dir, `the allocation log cannot be opened: ${errorCode(error) ?? "error"}`);
	}
	try {
		if (!sameIdentity(identityOfStat(fs.fstatSync(fd, { bigint: true })), log.identity)) {
			return unavailable(log.dir, "the allocation log is not the registered one");
		}
		const text = fs.readFileSync(fd, "utf8");
		const complete = text.slice(0, text.lastIndexOf("\n") + 1);
		const lines = complete === "" ? [] : complete.slice(0, -1).split("\n");
		if (lines.length > limit) return unavailable(log.dir, "the allocation log is too long to read in this walk");
		const keys: string[] = [];
		for (const line of lines) {
			const record = parseSlotLine(line);
			if (!record) return unavailable(log.dir, "the allocation log holds an unreadable line");
			keys.push(record.slotKey);
		}
		return keys;
	} catch (error) {
		return ioRefusal(log.path, error);
	} finally {
		fs.closeSync(fd);
	}
}

/** The allocation log of `dir`'s domain. */
export function domainLog(dir: string, identity: FileIdentity, registry: Registry): AllocationLog {
	return {
		dir,
		path: nsPath(dir, "allocations"),
		identity: registry.allocationLog,
		registryId: registry.registryId,
		cacheKey: identityKey(identity),
		leaseDir: nsPath(dir, "slots"),
		leasePath: record => nsPath(dir, "slots", `${record.slotId}.${record.nonce}.lease`),
	};
}

/**
 * Under `dir`'s held gate (the handle reported `identity`): the registry, which must be ready and this directory's,
 * and the allocation log, read once and then only its new tail.
 */
export function readDomainUnderGate(dir: string, identity: FileIdentity): GatedDomain | NsRefusal {
	const { status, registry } = loadDomain(dir, identity);
	if (!registry || status.state !== "ready" || status.problem) {
		const reason = status.problem ?? `the directory is ${status.state}`;
		return { kind: "lock-domain-unavailable", dir, reason, rerun: rerunCommand(dir) };
	}
	const view = readAllocationLog(domainLog(dir, identity, registry));
	if (isRefusal(view)) return view;
	return { ...view, dir, identity, registry };
}

/** The lease record path of an allocated slot. */
export function leaseRecordPath(dir: string, slot: SlotRecord): string {
	return nsPath(dir, "slots", `${slot.slotId}.${slot.nonce}.lease`);
}

/**
 * An established lease record must still be the file its allocation registered. A missing or substituted record is
 * `lock-domain-unavailable`: it is never recreated, and the key is never allocated again.
 */
export function verifyLeaseRecord(log: AllocationLog, record: SlotRecord): NsRefusal | undefined {
	const found = journalNsNative().identity(log.leasePath(record), false);
	if (!found) return unavailable(log.dir, `the established lease record of ${record.slotId} is missing`);
	if (found.kind !== "file" || !sameIdentity(found, record.lease)) {
		return unavailable(log.dir, `the established lease record of ${record.slotId} was substituted`);
	}
	return undefined;
}

/** {@link verifyLeaseRecord} for a slot of a gated domain. */
export function verifyEstablishedLease(domain: GatedDomain, slot: SlotRecord): NsRefusal | undefined {
	return verifyLeaseRecord(domain.log, slot);
}

/**
 * Register `key` in a log read under its held gate: create its lease record exclusively, flush it, run `prepare`
 * (records that must exist before the key is registered), then append one allocation line in one write. `occupied`
 * when the log already registers the key.
 */
export function appendAllocation(
	view: AllocationView,
	key: string,
	prepare?: (record: SlotRecord) => void,
): SlotRecord | NsRefusal {
	const { log } = view;
	const cache = allocationCaches.get(log.cacheKey);
	if (!cache || cache.slots !== view.slots) return unavailable(log.dir, "the log was not read under this gate");
	if (cache.slots.has(key)) return { kind: "occupied", path: path.join(log.dir, key) };
	const slotId = randomBytes(8).toString("hex");
	const nonce = randomBytes(8).toString("hex");
	const leasePath = log.leasePath({ slotKey: key, slotId, nonce });
	try {
		const lease = createExclusive(leasePath, "");
		fsyncDirectory(log.leaseDir);
		const record: SlotRecord = { seq: cache.seq + 1, slotKey: key, slotId, nonce, lease };
		prepare?.(record);
		const line = Buffer.from(`${JSON.stringify(record)}\n`);
		const fd = fs.openSync(log.path, fs.constants.O_WRONLY | fs.constants.O_APPEND | O_NOFOLLOW);
		try {
			const stat = fs.fstatSync(fd, { bigint: true });
			if (!sameIdentity(identityOfStat(stat), log.identity) || Number(stat.size) !== cache.offset) {
				return unavailable(log.dir, "the allocation log changed under the gate");
			}
			const written = fs.writeSync(fd, line);
			if (written !== line.length) return unavailable(log.dir, "a short write tore the allocation log");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		cache.slots.set(key, record);
		cache.slotIds.add(slotId);
		cache.seq = record.seq;
		cache.offset += line.length;
		return record;
	} catch (error) {
		return ioRefusal(leasePath, error);
	}
}
