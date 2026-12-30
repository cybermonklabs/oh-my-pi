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
import { anchorBindingRefusal } from "./anchor";
import { readSlotMarks } from "./decision-record";
import {
	type GatedDomain,
	gatePrimitiveRefusal,
	identityKey,
	type LoadedDomain,
	loadDomain,
	readDomainUnderGate,
	rerunCommand,
	sameIdentity,
	verifyEstablishedLease,
} from "./domain";
import {
	describeRefusal,
	errorCode,
	ioRefusal,
	isRefusal,
	JournalNsUsageError,
	type NsRefusal,
	type Unknown,
} from "./errors";
import { journalNsHooks } from "./hooks";
import {
	asciiFold,
	type ClassifiedEntry,
	classifyEntryWith,
	classifyName,
	type EntryKind,
	isFamilyKind,
	isLocalStemName,
	isProtected,
	LOCAL_ROOT_FOLDER,
	localRootRefusal,
	prospectiveLocalRootRefusal,
	NS_DIR,
	slotKeyFor,
} from "./names";
import { type FileIdentity, journalNsNative, type NsDirectoryHandle } from "./native";
import { resolvePendingIntent } from "./tree/file-store";

export interface FamilyRef {
	readonly __brand: "FamilyRef";
	readonly path: string;
	readonly dir: string;
	readonly dirIdentity: FileIdentity;
	readonly stem: string;
	readonly entry: EntryKind;
	readonly slotKey: string;
}

/**
 * A directory as a container: its own gate, with no slot (the subtree gate of a recursive removal or copy).
 * `gateOnly`: an uninitialized directory under a ready domain, which is a gate target only.
 */
export interface DirectoryRef {
	readonly __brand: "DirectoryRef";
	readonly path: string;
	readonly dirIdentity: FileIdentity;
	readonly gateOnly: boolean;
}

/** What a gated call names. A `DirectoryRef` contributes its directory's gate and no decision record. */
export type GateTarget = FamilyRef | DirectoryRef;

export interface GateToken {
	readonly __brand: "GateToken";
}

/** The directory whose gate `target` needs: a family's parent, or the directory a ref names. */
export function gateDirOf(target: GateTarget): string {
	return target.__brand === "FamilyRef" ? target.dir : target.path;
}

function inMetadata(abs: string): boolean {
	return abs.split(path.sep).some(component => asciiFold(component) === NS_DIR);
}

/** Open `dir` by handle for its identity, then read its domain (without its gate). */
function openDomain(dir: string): { readonly identity: FileIdentity; readonly loaded: LoadedDomain } | NsRefusal {
	let handle: NsDirectoryHandle;
	try {
		handle = journalNsNative().openDirectory(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	const identity = { volume: handle.volume, fileId: handle.fileId };
	handle.close();
	journalNsHooks().ungatedDomainRead?.(dir);
	return { identity, loaded: loadDomain(dir, identity) };
}

/**
 * For mutation: a ready domain whose registry is this directory's and whose reservation anchor is the one this
 * process uses. Anything else refuses with the directory and the command that makes it writable.
 */
function mutationRefusal(dir: string, { status, registry }: LoadedDomain): NsRefusal | undefined {
	if (!registry || status.state !== "ready" || status.problem) {
		return {
			kind: "lock-domain-unavailable",
			dir,
			reason: status.problem ?? `the directory is ${status.state}`,
			rerun: rerunCommand(dir),
		};
	}
	return anchorBindingRefusal(dir, registry.reservation);
}

/**
 * Resolve `path` to its family in its physical parent directory. `"read"` resolves in any domain state.
 * `"mutate"` requires a ready domain whose reservation anchor matches, a name the directory's policy maps to one
 * slot, and a provable leaf alias (a dangling or unprovable one refuses); a path inside `.omp-ns/` is `protected`.
 * A path at or under a local root is `protected` `local-root` for both purposes, and a local-stem name refuses for
 * `"mutate"` ({@link localStemRefusal}). Every other entry kind resolves: the primitives that publish, replace or
 * retire enforce protection. Takes no lock.
 */
export function resolveFamily(target: string, purpose: "read" | "mutate"): FamilyRef | NsRefusal {
	const abs = path.resolve(target);
	const dir = path.dirname(abs);
	const name = path.basename(abs);
	if (dir === abs) return { kind: "unsupported", path: abs, reason: "a filesystem root names no entry" };
	const metadata = inMetadata(abs);
	if (metadata && purpose === "mutate") return { kind: "protected", path: abs, entry: "ns-metadata" };
	const opened = openDomain(dir);
	if (isRefusal(opened)) return opened;
	const { identity: dirIdentity, loaded } = opened;
	const { registry } = loaded;
	const policy = registry?.namePolicy ?? "exact";
	const entry: ClassifiedEntry | NsRefusal = metadata
		? { kind: "ns-metadata" }
		: classifyEntryWith(dir, name, policy, registry?.customJournals ?? []);
	if (isRefusal(entry)) return entry;
	if (purpose === "mutate") {
		const refusal = mutationRefusal(dir, loaded);
		if (refusal) return refusal;
	}
	const slotKey = slotKeyFor(name, policy, abs);
	if (typeof slotKey !== "string") return slotKey;
	const stem = entry.stem ?? name;
	if (purpose === "mutate") {
		const local = localStemRefusal(abs, dir, entry.kind, stem);
		if (local) return local;
		let leaf: fs.Stats | undefined;
		try {
			leaf = fs.lstatSync(abs, { throwIfNoEntry: false });
		} catch (error) {
			return ioRefusal(abs, error);
		}
		if (leaf?.isSymbolicLink()) {
			const referent = journalNsNative().identity(abs, true);
			if (!referent) return { kind: "unsupported", path: abs, reason: "a dangling leaf alias" };
			if (referent.kind !== "file" && referent.kind !== "directory") {
				return { kind: "unsupported", path: abs, reason: "a leaf alias that cannot be proved" };
			}
		}
	}
	return { __brand: "FamilyRef", path: abs, dir, dirIdentity, stem, entry: entry.kind, slotKey };
}

/** True when the nearest initialized ancestor of `dir`'s physical path is a ready domain; false when there is none. */
function readyAbove(dir: string): boolean | NsRefusal {
	let physical: string;
	try {
		physical = fs.realpathSync(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	for (let parent = path.dirname(physical); ; parent = path.dirname(parent)) {
		const opened = openDomain(parent);
		if (isRefusal(opened)) return opened;
		const { status } = opened.loaded;
		if (status.state !== "uninitialized") return status.state === "ready" && !status.problem;
		if (path.dirname(parent) === parent) return false;
	}
}

/**
 * D.2 "Local-stem names in an artifact directory": a journal-family name whose stem folds to `local`, in a directory
 * whose nearest initialized ancestor is a ready domain, cannot be published. `protected` while no local-stem entry is
 * present there; `needs-recovery` naming the present ones otherwise (a legacy child named `local`). By name and the
 * ancestor's state only: no owner check and no gate of the parent. `resolveFamily` for `"mutate"` and `publishAbsent`
 * under its gates both apply it.
 */
export function localStemRefusal(file: string, dir: string, kind: EntryKind, stem: string): NsRefusal | undefined {
	if (!isFamilyKind(kind) || asciiFold(stem) !== LOCAL_ROOT_FOLDER) return undefined;
	const ready = readyAbove(dir);
	if (isRefusal(ready)) return ready;
	if (!ready) return undefined;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	const present = names.filter(isLocalStemName).map(entry => path.join(dir, entry));
	if (present.length === 0) return { kind: "protected", path: file, entry: kind };
	return {
		kind: "needs-recovery",
		path: file,
		reason: "a legacy local-stem entry of this directory claims its local:// folder",
		evidence: present.sort(),
	};
}

/** The nearest initialized ancestor a gate-only ref was resolved under: rechecked under the gate. */
interface GateOnlyAncestor {
	readonly dir: string;
	readonly identity: FileIdentity;
	readonly registryId: string;
}

const gateOnlyAncestors = new WeakMap<DirectoryRef, GateOnlyAncestor>();

/**
 * The nearest initialized ancestor of `dir` when it is a ready domain this process may mutate; anything else (an
 * ancestor that is initializing, foreign or bound to another anchor, or no initialized ancestor at all) refuses.
 * `covered`: a running commit's gated view of a directory; reaching that directory (by identity) takes the view, never
 * a second read of its domain without the gate (D.3).
 */
function readyAncestor(dir: string, uninitialized: NsRefusal, covered?: GatedDomain): GateOnlyAncestor | NsRefusal {
	for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
		if (covered) {
			const routed = journalNsNative().identity(parent, true);
			if (routed && sameIdentity(routed, covered.identity)) {
				const refusal = anchorBindingRefusal(parent, covered.registry.reservation);
				return refusal ?? { dir: parent, identity: covered.identity, registryId: covered.registry.registryId };
			}
		}
		const opened = openDomain(parent);
		if (isRefusal(opened)) return opened;
		const { loaded } = opened;
		if (loaded.status.state !== "uninitialized") {
			const refusal = mutationRefusal(parent, loaded);
			if (refusal || !loaded.registry) return refusal ?? uninitialized;
			return { dir: parent, identity: opened.identity, registryId: loaded.registry.registryId };
		}
		if (path.dirname(parent) === parent) return uninitialized;
	}
}

/**
 * The first protected entry a listing of `dir` holds, or a refusal when it cannot be listed. A local folder that is a
 * local root (D.2: `dir` is an artifact directory whose owner is present) is protected too.
 */
function protectedEntry(dir: string): string | undefined | NsRefusal {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		return ioRefusal(dir, error);
	}
	for (const entry of entries) {
		const name = entry.name;
		if (isProtected(classifyName(name).kind) || isProtected(classifyName(asciiFold(name)).kind)) return name;
		if (entry.isDirectory() && asciiFold(name) === LOCAL_ROOT_FOLDER) {
			const unit = prospectiveLocalRootRefusal(dir, name, path.join(dir, name));
			if (unit) return unit.kind === "protected" ? name : unit;
		}
	}
	return undefined;
}

/**
 * Resolve `dir` as a container whose own gate a gated call takes (the C3 bridge's subtree gate, also of an empty
 * directory). `"read"` resolves in any state. `"mutate"` requires what `resolveFamily` requires of a directory (a
 * ready domain whose reservation anchor matches), or resolves an uninitialized directory as a gate-only ref when its
 * nearest initialized ancestor is such a domain and a listing of it holds no protected entry (an uninitialized
 * directory holds no module state, and no journal can be published into it). A directory inside `.omp-ns` is
 * `protected`; so is a local root or a directory under one (`local-root`, both purposes). Takes no lock.
 */
export function resolveDirectory(dir: string, purpose: "read" | "mutate"): DirectoryRef | NsRefusal {
	const abs = path.resolve(dir);
	if (purpose === "mutate" && inMetadata(abs)) return { kind: "protected", path: abs, entry: "ns-metadata" };
	const unit = localRootRefusal(abs, abs);
	if (unit) return unit;
	const opened = openDomain(abs);
	if (isRefusal(opened)) return opened;
	const ref = (gateOnly: boolean): DirectoryRef => ({
		__brand: "DirectoryRef",
		path: abs,
		dirIdentity: opened.identity,
		gateOnly,
	});
	if (purpose === "read") return ref(false);
	const refusal = mutationRefusal(abs, opened.loaded);
	if (!refusal) return ref(false);
	if (opened.loaded.status.state !== "uninitialized") return refusal;
	const ancestor = readyAncestor(abs, refusal);
	if (isRefusal(ancestor)) return ancestor;
	const found = protectedEntry(abs);
	if (isRefusal(found)) return initRefusal(abs, `the directory cannot be listed (${describeRefusal(found)})`);
	if (found !== undefined) return initRefusal(abs, `the uninitialized directory holds the protected entry ${found}`);
	const gateOnly = ref(true);
	gateOnlyAncestors.set(gateOnly, ancestor);
	return gateOnly;
}

/**
 * Under the held gate of a gate-only ref (design N.6), after every ready view of the commit was read and checked
 * (D.3): the directory is still uninitialized, its nearest initialized ancestor is still the same ready domain, and a
 * fresh listing holds no protected entry. When the token also covers that ancestor, the comparison uses its gated view.
 */
function recheckGateOnly(ref: DirectoryRef, domains: ReadonlyMap<string, GatedDomain>): NsRefusal | undefined {
	journalNsHooks().gatedStep?.("gate-only-recheck", ref.path);
	const ancestor = gateOnlyAncestors.get(ref);
	const refusal = (reason: string): NsRefusal => initRefusal(ref.path, reason);
	if (!ancestor) return refusal("the gate-only ref was not issued by resolveDirectory");
	const { status } = loadDomain(ref.path, ref.dirIdentity);
	if (status.state !== "uninitialized") return refusal(`the gate-only directory became ${status.state}`);
	const covered = domains.get(identityKey(ancestor.identity));
	const current = readyAncestor(ref.path, refusal("the directory is uninitialized"), covered);
	if (isRefusal(current)) return current;
	if (!sameIdentity(current.identity, ancestor.identity) || current.registryId !== ancestor.registryId) {
		return refusal("the gate-only directory's ready ancestor changed");
	}
	const found = protectedEntry(ref.path);
	if (isRefusal(found)) return refusal(`the gate-only directory cannot be listed (${describeRefusal(found)})`);
	if (found !== undefined) return refusal(`the gate-only directory now holds the protected entry ${found}`);
	return undefined;
}

/** `lock-domain-unavailable` for `dir`, with the command that initializes it. */
function initRefusal(dir: string, reason: string): NsRefusal {
	return { kind: "lock-domain-unavailable", dir, reason, rerun: rerunCommand(dir) };
}

function isGateOnly(target: GateTarget): boolean {
	return target.__brand === "DirectoryRef" && target.gateOnly;
}

interface TokenState {
	valid: boolean;
	/** The identity keys of every directory whose gate the token holds. */
	readonly covered: ReadonlySet<string>;
	/** The domains of the covered directories that are ready (a gate-only directory has none). */
	readonly domains: ReadonlyMap<string, GatedDomain>;
}

const tokenStates = new WeakMap<GateToken, TokenState>();

/** Above zero while a gated commit runs: a gate cannot be taken inside one. */
let commitDepth = 0;

/** The token of the commit running on this synchronous call stack, if any. */
let ambientToken: GateToken | undefined;

/**
 * The running commit's token: the ambient token of this synchronous call stack (D.3). A writer called inside a
 * commit uses it and never takes a second gate; outside every commit there is none.
 */
export function ambientGateToken(): GateToken | undefined {
	return ambientToken;
}

interface DirectoryGroup {
	readonly identity: FileIdentity;
	readonly dir: string;
	readonly targets: GateTarget[];
}

function compareIdentity(a: FileIdentity, b: FileIdentity): number {
	const volume = BigInt(a.volume) - BigInt(b.volume);
	if (volume !== 0n) return volume < 0n ? -1 : 1;
	const fileId = BigInt(a.fileId) - BigInt(b.fileId);
	return fileId === 0n ? 0 : fileId < 0n ? -1 : 1;
}

/**
 * Under the held gates, every target's route must still reach the directory it resolved to, and the handle that took
 * the gate must be that directory. A directory renamed away and replaced is not an alias.
 */
function revalidateRoutes(
	groups: readonly DirectoryGroup[],
	handles: readonly NsDirectoryHandle[],
): NsRefusal | undefined {
	const native = journalNsNative();
	for (const [index, group] of groups.entries()) {
		const handle = handles[index]!;
		for (const target of group.targets) {
			const routed = native.identity(gateDirOf(target), true);
			if (!sameIdentity(handle, group.identity) || !routed || !sameIdentity(routed, group.identity)) {
				return { kind: "changed", path: target.path, reason: "the directory route changed after resolution" };
			}
		}
	}
	return undefined;
}

type GateOutcome<T> = { readonly ran: true; readonly value: T } | { readonly ran: false; readonly refusal: NsRefusal };

function gateOutcome<T>(targets: readonly GateTarget[], commit: (gates: GateToken) => T): GateOutcome<T> {
	if (commitDepth > 0) throw new JournalNsUsageError("a gate was taken inside another gate's commit");
	if (targets.length === 0) throw new JournalNsUsageError("a gate needs at least one target");
	const byIdentity = new Map<string, DirectoryGroup>();
	for (const target of targets) {
		const key = identityKey(target.dirIdentity);
		const group = byIdentity.get(key);
		if (group) group.targets.push(target);
		else byIdentity.set(key, { identity: target.dirIdentity, dir: gateDirOf(target), targets: [target] });
	}
	const groups = [...byIdentity.values()].sort((a, b) => compareIdentity(a.identity, b.identity));
	const native = journalNsNative();
	const held: NsDirectoryHandle[] = [];
	const refuse = (refusal: NsRefusal): GateOutcome<T> => ({ ran: false, refusal });
	try {
		for (const group of groups) {
			const dir = group.dir;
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
		const gateOnly: DirectoryRef[] = [];
		for (const [index, group] of groups.entries()) {
			const handle = held[index]!;
			if (group.targets.some(isGateOnly)) {
				for (const target of group.targets) {
					if (target.__brand !== "DirectoryRef" || !target.gateOnly) {
						return refuse(initRefusal(group.dir, "a gate-only directory holds no family or domain"));
					}
					gateOnly.push(target);
				}
				continue;
			}
			const domain = readDomainUnderGate(group.dir, { volume: handle.volume, fileId: handle.fileId });
			if (isRefusal(domain)) return refuse(domain);
			domains.set(identityKey(group.identity), domain);
			for (const target of group.targets) {
				if (target.__brand !== "FamilyRef") continue;
				const slot = domain.slots.get(target.slotKey);
				if (!slot) continue;
				const leaseRefusal = verifyEstablishedLease(domain, slot);
				if (leaseRefusal) return refuse(leaseRefusal);
				const marks = readSlotMarks(domain, slot);
				if (isRefusal(marks)) return refuse(marks);
				const mark = marks[0];
				if (mark) {
					return refuse({
						kind: "pending-tree-intent",
						path: target.path,
						operationId: mark.operationId,
						dirs: mark.dirs,
					});
				}
			}
			journalNsHooks().gatedStep?.("view", group.dir);
		}
		// The gate-only recheck is a preflight (D.3): after every ready view, before the token and the body.
		for (const ref of gateOnly) {
			const refusal = recheckGateOnly(ref, domains);
			if (refusal) return refuse(refusal);
		}
		const token: GateToken = Object.freeze({ __brand: "GateToken" });
		const covered = new Set(groups.map(group => identityKey(group.identity)));
		const state: TokenState = { valid: true, covered, domains };
		tokenStates.set(token, state);
		commitDepth++;
		ambientToken = token;
		let value: T;
		try {
			value = commit(token);
		} finally {
			ambientToken = undefined;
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
 * Take the gates of every target's physical directory without waiting (deduplicated and ordered by identity),
 * revalidate every route under them, check each allocated slot's established lease record and decision-record mark,
 * then run `commit` synchronously and release. Contention anywhere releases all and returns `busy`. A marked record
 * returns `pending-tree-intent` without running `commit`. A commit that returns a thenable, or a gate taken inside a
 * commit, throws `JournalNsUsageError`; the gates are released either way.
 */
export function tryWithGates<T>(targets: readonly GateTarget[], commit: (gates: GateToken) => T): T | NsRefusal {
	const outcome = gateOutcome(targets, commit);
	return outcome.ran ? outcome.value : outcome.refusal;
}

/** Block this thread briefly: a module step that may run inside a caller's synchronous code never awaits. */
export function pauseSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * `tryWithGates` for a short synchronous module step (a stage allocation): contention is retried synchronously, at
 * most `attempts` times `delayMs` apart, then `busy`.
 */
export function tryWithGatesSync<T>(
	targets: readonly GateTarget[],
	commit: (gates: GateToken) => T,
	attempts = 250,
	delayMs = 2,
): T | NsRefusal {
	let last: NsRefusal | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) pauseSync(delayMs);
		const outcome = gateOutcome(targets, commit);
		if (outcome.ran) return outcome.value;
		if (outcome.refusal.kind !== "busy") return outcome.refusal;
		last = outcome.refusal;
	}
	return last!;
}

/** The `pending-tree-intent` refusal an attempt ended with, before `commit` ran or returned by it. */
function pendingIntentOf<T>(outcome: GateOutcome<T>): Extract<NsRefusal, { kind: "pending-tree-intent" }> | undefined {
	const refusal = outcome.ran ? outcome.value : outcome.refusal;
	return isRefusal(refusal) && refusal.kind === "pending-tree-intent" ? refusal : undefined;
}

/**
 * Part D D.3: run `commit` under the native gate of the physical directory `dir` alone, in any domain state (ready,
 * initializing, uninitialized, or under no domain): generic output (O) may target any directory. Only ordinary output
 * uses it (`commitOrdinaryOutput`, D.10); it is not exported from the module's index. The route must still reach
 * `identity` under the gate (else `changed`); contention is retried as in {@link tryWithGatesSync}, then `busy`. The
 * body gets no token: it is the caller's ordinary write, never a module primitive, and a gate taken inside it is a
 * usage error.
 */
export function tryWithDirectoryGate<T>(
	dir: string,
	identity: FileIdentity,
	commit: () => T,
	attempts = 250,
	delayMs = 2,
): T | NsRefusal {
	if (commitDepth > 0) throw new JournalNsUsageError("a gate was taken inside another gate's commit");
	const native = journalNsNative();
	for (let attempt = 0; ; attempt++) {
		if (attempt > 0) pauseSync(delayMs);
		let handle: NsDirectoryHandle;
		try {
			handle = native.openDirectory(dir);
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT" || code === "ENOTDIR")
				return { kind: "changed", path: dir, reason: "the directory is gone" };
			return ioRefusal(dir, error);
		}
		try {
			let acquired: boolean;
			try {
				acquired = handle.tryLockGate();
			} catch (error) {
				return gatePrimitiveRefusal(dir, error);
			}
			if (!acquired) {
				if (attempt + 1 < attempts) continue;
				return { kind: "busy", path: dir };
			}
			const routed = native.identity(dir, true);
			if (!sameIdentity(handle, identity) || !routed || !sameIdentity(routed, identity)) {
				return { kind: "changed", path: dir, reason: "the directory route changed after resolution" };
			}
			commitDepth++;
			let value: T;
			try {
				value = commit();
			} finally {
				commitDepth--;
			}
			if (isThenable(value)) {
				value.then(undefined, () => {});
				throw new JournalNsUsageError("a gated commit returned a promise; a gate body must be synchronous");
			}
			return value;
		} finally {
			handle.close();
		}
	}
}

/**
 * `tryWithGates`, retried outside the gate while the gate is busy, at most `attempts` times (default 250) with
 * `delayMs` between them (default 2), then the last `busy`. Each attempt is `withGatesResolving`'s step: a
 * `pending-tree-intent` refusal (before `commit` or from it) is resolved outside every gate (`resolveTreeIntents`)
 * before the next attempt, never returned while attempts remain. Any other refusal from `commit` is returned as is.
 */
export async function withGatesRetrying<T>(
	targets: readonly GateTarget[],
	commit: (gates: GateToken) => T,
	opts?: { attempts?: number; delayMs?: number },
): Promise<T | NsRefusal | Unknown> {
	const attempts = Math.max(1, opts?.attempts ?? 250);
	const delayMs = opts?.delayMs ?? 2;
	let last: NsRefusal | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await Bun.sleep(delayMs);
		const outcome = gateOutcome(targets, commit);
		const pending = pendingIntentOf(outcome);
		if (pending) {
			const resolved = resolvePendingIntent(pending, targets);
			if (resolved === "resolved") last = pending;
			else if (isRefusal(resolved) && resolved.kind === "busy") last = resolved;
			else return resolved;
			continue;
		}
		if (outcome.ran) return outcome.value;
		if (outcome.refusal.kind !== "busy") return outcome.refusal;
		last = outcome.refusal;
	}
	return last!;
}

/** True when `token` is live (inside its commit) and covers `target`'s physical directory. */
export function gateCovers(token: GateToken, target: GateTarget): boolean {
	const state = tokenStates.get(token);
	return state !== undefined && state.valid && state.covered.has(identityKey(target.dirIdentity));
}

/**
 * The domain `token` holds for `target`'s directory. A token that does not cover it, or a gate-only directory (which
 * holds no domain), is a usage error: no primitive publishes, binds, allocates or stages there.
 */
export function domainUnderGate(token: GateToken, target: GateTarget): GatedDomain {
	const state = tokenStates.get(token);
	const domain = state?.valid ? state.domains.get(identityKey(target.dirIdentity)) : undefined;
	if (!domain) throw new JournalNsUsageError(`the gate token holds no ready domain for ${gateDirOf(target)}`);
	return domain;
}

/**
 * Whether the live `token` covers the directory with `identity`: `undefined` when it does not, else the ready domain
 * it read there under the gate (none for a gate-only directory).
 */
export function tokenDomainOf(token: GateToken, identity: FileIdentity): { readonly domain?: GatedDomain } | undefined {
	const state = tokenStates.get(token);
	const key = identityKey(identity);
	if (!state?.valid || !state.covered.has(key)) return undefined;
	const domain = state.domains.get(key);
	return domain ? { domain } : {};
}
