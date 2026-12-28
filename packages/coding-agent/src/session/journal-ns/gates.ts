/**
 * Family resolution and the short directory gate (design N.1-N.6).
 *
 * A name's gate is the native gate of its physical parent directory, keyed by the directory handle's identity, so
 * every spelling of one directory (a link, a relative path, another case on a folding volume) is one gate. A gated
 * commit takes every named directory's gate without waiting, as one deduplicated set, revalidates each route under
 * the gates, and runs a synchronous body; contention anywhere releases everything.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type GatedDomain,
	gatePrimitiveRefusal,
	identityKey,
	loadDomain,
	readDomainUnderGate,
	rerunCommand,
	type SlotRecord,
	verifyEstablishedLease,
} from "./domain";
import { errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal, type Unknown } from "./errors";
import { asciiFold, type ClassifiedEntry, classifyEntryWith, type EntryKind, NS_DIR, slotKeyFor } from "./names";
import { type FileIdentity, journalNsNative, type NsDirectoryHandle } from "./native";

export interface FamilyRef {
	readonly __brand: "FamilyRef";
	readonly path: string;
	readonly dir: string;
	readonly dirIdentity: FileIdentity;
	readonly stem: string;
	readonly entry: EntryKind;
	readonly slotKey: string;
}

export interface GateToken {
	readonly __brand: "GateToken";
}

/**
 * Resolve `path` to its family in its physical parent directory. `"read"` resolves in any domain state.
 * `"mutate"` requires a ready domain, a name the directory's policy maps to one slot, and a provable leaf alias (a
 * dangling or unprovable one refuses); a path inside `.omp-ns/` is `protected`. Takes no lock.
 */
export function resolveFamily(target: string, purpose: "read" | "mutate"): FamilyRef | NsRefusal {
	const abs = path.resolve(target);
	const dir = path.dirname(abs);
	const name = path.basename(abs);
	if (dir === abs) return { kind: "unsupported", path: abs, reason: "a filesystem root names no entry" };
	const inMetadata = abs.split(path.sep).some(component => asciiFold(component) === NS_DIR);
	if (inMetadata && purpose === "mutate") return { kind: "protected", path: abs, entry: "ns-metadata" };
	const native = journalNsNative();
	let handle: NsDirectoryHandle;
	try {
		handle = native.openDirectory(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	const dirIdentity = { volume: handle.volume, fileId: handle.fileId };
	handle.close();
	const { status, registry } = loadDomain(dir, dirIdentity);
	if (purpose === "mutate" && (!registry || status.state !== "ready" || status.problem)) {
		return {
			kind: "lock-domain-unavailable",
			dir,
			reason: status.problem ?? `the directory is ${status.state}`,
			rerun: rerunCommand(dir),
		};
	}
	const policy = registry?.namePolicy ?? "exact";
	const slotKey = slotKeyFor(name, policy, abs);
	if (typeof slotKey !== "string") return slotKey;
	const entry: ClassifiedEntry | NsRefusal = inMetadata
		? { kind: "ns-metadata" }
		: classifyEntryWith(dir, name, policy, registry?.customJournals ?? []);
	if (isRefusal(entry)) return entry;
	if (purpose === "mutate") {
		let leaf: fs.Stats | undefined;
		try {
			leaf = fs.lstatSync(abs, { throwIfNoEntry: false });
		} catch (error) {
			return ioRefusal(abs, error);
		}
		if (leaf?.isSymbolicLink()) {
			const referent = native.identity(abs, true);
			if (!referent) return { kind: "unsupported", path: abs, reason: "a dangling leaf alias" };
			if (referent.kind !== "file" && referent.kind !== "directory") {
				return { kind: "unsupported", path: abs, reason: "a leaf alias that cannot be proved" };
			}
		}
	}
	return { __brand: "FamilyRef", path: abs, dir, dirIdentity, stem: entry.stem ?? name, entry: entry.kind, slotKey };
}

/** A pending multi-scope tree intent marked on a child slot's decision record (D.6 "Multi-scope commits"). */
export interface SlotMark {
	readonly operationId: string;
	readonly intentPath: string;
	readonly dirs: readonly string[];
}

/**
 * The `pendingTreeIntent` marks on an allocated slot's decision record. Decision records arrive with Task 6
 * (`decision.ts`); until then no slot has a record, so this returns no marks.
 */
function readSlotMarks(_domain: GatedDomain, _slot: SlotRecord): readonly SlotMark[] | NsRefusal {
	return [];
}

interface TokenState {
	valid: boolean;
	readonly domains: ReadonlyMap<string, GatedDomain>;
}

const tokenStates = new WeakMap<GateToken, TokenState>();

/** Above zero while a gated commit runs: a gate cannot be taken inside one. */
let commitDepth = 0;

interface DirectoryGroup {
	readonly identity: FileIdentity;
	readonly families: FamilyRef[];
}

function compareIdentity(a: FileIdentity, b: FileIdentity): number {
	const volume = BigInt(a.volume) - BigInt(b.volume);
	if (volume !== 0n) return volume < 0n ? -1 : 1;
	const fileId = BigInt(a.fileId) - BigInt(b.fileId);
	return fileId === 0n ? 0 : fileId < 0n ? -1 : 1;
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
	return a.volume === b.volume && a.fileId === b.fileId;
}

/**
 * Under the held gates, every family's route must still reach the directory it resolved to, and the handle that took
 * the gate must be that directory. A directory renamed away and replaced is not an alias.
 */
function revalidateRoutes(
	groups: readonly DirectoryGroup[],
	handles: readonly NsDirectoryHandle[],
): NsRefusal | undefined {
	const native = journalNsNative();
	for (const [index, group] of groups.entries()) {
		const handle = handles[index]!;
		for (const family of group.families) {
			const routed = native.identity(family.dir, true);
			if (!sameIdentity(handle, group.identity) || !routed || !sameIdentity(routed, group.identity)) {
				return { kind: "changed", path: family.path, reason: "the directory route changed after resolution" };
			}
		}
	}
	return undefined;
}

type GateOutcome<T> = { readonly ran: true; readonly value: T } | { readonly ran: false; readonly refusal: NsRefusal };

function gateOutcome<T>(families: readonly FamilyRef[], commit: (gates: GateToken) => T): GateOutcome<T> {
	if (commitDepth > 0) throw new JournalNsUsageError("a gate was taken inside another gate's commit");
	if (families.length === 0) throw new JournalNsUsageError("a gate needs at least one family");
	const byIdentity = new Map<string, DirectoryGroup>();
	for (const family of families) {
		const key = identityKey(family.dirIdentity);
		const group = byIdentity.get(key);
		if (group) group.families.push(family);
		else byIdentity.set(key, { identity: family.dirIdentity, families: [family] });
	}
	const groups = [...byIdentity.values()].sort((a, b) => compareIdentity(a.identity, b.identity));
	const native = journalNsNative();
	const held: NsDirectoryHandle[] = [];
	const refuse = (refusal: NsRefusal): GateOutcome<T> => ({ ran: false, refusal });
	try {
		for (const group of groups) {
			const dir = group.families[0]!.dir;
			let handle: NsDirectoryHandle;
			try {
				handle = native.openDirectory(dir);
			} catch (error) {
				const code = errorCode(error);
				if (code === "ENOENT" || code === "ENOTDIR") {
					return refuse({ kind: "changed", path: dir, reason: "the directory is gone" });
				}
				return refuse(ioRefusal(dir, error));
			}
			held.push(handle);
			let acquired: boolean;
			try {
				acquired = handle.tryLockGate();
			} catch (error) {
				return refuse(gatePrimitiveRefusal(dir, error));
			}
			if (!acquired) return refuse({ kind: "busy", path: dir });
		}
		const routeRefusal = revalidateRoutes(groups, held);
		if (routeRefusal) return refuse(routeRefusal);
		const domains = new Map<string, GatedDomain>();
		for (const [index, group] of groups.entries()) {
			const handle = held[index]!;
			const domain = readDomainUnderGate(group.families[0]!.dir, { volume: handle.volume, fileId: handle.fileId });
			if (isRefusal(domain)) return refuse(domain);
			domains.set(identityKey(group.identity), domain);
			for (const family of group.families) {
				const slot = domain.slots.get(family.slotKey);
				if (!slot) continue;
				const leaseRefusal = verifyEstablishedLease(domain, slot);
				if (leaseRefusal) return refuse(leaseRefusal);
				const marks = readSlotMarks(domain, slot);
				if (isRefusal(marks)) return refuse(marks);
				const mark = marks[0];
				if (mark) {
					return refuse({
						kind: "pending-tree-intent",
						path: family.path,
						operationId: mark.operationId,
						dirs: mark.dirs,
					});
				}
			}
		}
		const token: GateToken = Object.freeze({ __brand: "GateToken" });
		const state: TokenState = { valid: true, domains };
		tokenStates.set(token, state);
		commitDepth++;
		let value: T;
		try {
			value = commit(token);
		} finally {
			commitDepth--;
			state.valid = false;
		}
		if (isThenable(value)) {
			value.then(undefined, () => {});
			throw new JournalNsUsageError("a gated commit returned a promise; a gate body must be synchronous");
		}
		return { ran: true, value };
	} finally {
		for (const handle of held.reverse()) handle.close();
	}
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		"then" in value &&
		typeof value.then === "function"
	);
}

/**
 * Take the gates of every family's physical directory without waiting (deduplicated and ordered by identity),
 * revalidate every route under them, check each allocated slot's established lease record and decision-record mark,
 * then run `commit` synchronously and release. Contention anywhere releases all and returns `busy`. A marked record
 * returns `pending-tree-intent` without running `commit`. A commit that returns a thenable, or a gate taken inside a
 * commit, throws `JournalNsUsageError`; the gates are released either way.
 */
export function tryWithGates<T>(families: readonly FamilyRef[], commit: (gates: GateToken) => T): T | NsRefusal {
	const outcome = gateOutcome(families, commit);
	return outcome.ran ? outcome.value : outcome.refusal;
}

/**
 * `tryWithGates`, retried outside the gate while the gate is busy, at most `attempts` times (default 250) with
 * `delayMs` between them (default 2), then the last `busy`. A refusal from `commit` itself is returned as is, never
 * retried. A `pending-tree-intent` refusal is returned until tree intent resolution (`resolveTreeIntents`) joins this
 * loop; no slot carries a mark before decision records exist.
 */
export async function withGatesRetrying<T>(
	families: readonly FamilyRef[],
	commit: (gates: GateToken) => T,
	opts?: { attempts?: number; delayMs?: number },
): Promise<T | NsRefusal | Unknown> {
	const attempts = Math.max(1, opts?.attempts ?? 250);
	const delayMs = opts?.delayMs ?? 2;
	let last: NsRefusal | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await Bun.sleep(delayMs);
		const outcome = gateOutcome(families, commit);
		if (outcome.ran) return outcome.value;
		if (outcome.refusal.kind !== "busy") return outcome.refusal;
		last = outcome.refusal;
	}
	return last!;
}

/** True when `token` is live (inside its commit) and covers `family`'s physical directory. */
export function gateCovers(token: GateToken, family: FamilyRef): boolean {
	const state = tokenStates.get(token);
	return state !== undefined && state.valid && state.domains.has(identityKey(family.dirIdentity));
}

/** The domain `token` holds for `family`'s directory. A token that does not cover it is a usage error. */
export function domainUnderGate(token: GateToken, family: FamilyRef): GatedDomain {
	const state = tokenStates.get(token);
	const domain = state?.valid ? state.domains.get(identityKey(family.dirIdentity)) : undefined;
	if (!domain) throw new JournalNsUsageError(`the gate token does not cover ${family.dir}`);
	return domain;
}
