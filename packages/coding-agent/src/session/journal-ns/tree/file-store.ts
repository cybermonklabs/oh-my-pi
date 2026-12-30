/**
 * The tree ledger's file adapter (design Part 2 I, L, L1; build plan D.6 "Multi-scope commits on file storage").
 *
 * A tree record lives in `D/.omp-ns/trees/<slotId>` of its root journal's physical directory and changes only under
 * that directory's gate, compared on its revision. A commit that changes more than one record (several scopes, or a
 * scope together with a child slot's capability state) is one logical commit under the gates of every directory it
 * names: it writes the innermost scope's intent copy first and removes it last, marks each affected child record,
 * commits by one rename of the innermost copy, then updates the records. A reader finds a pending intent from either
 * end (a scope directory's `tree-intents/`, or a child record's mark) and resolves it before it grants or refuses
 * anything.
 *
 * A key is the physical route of a journal: its directory's real path and its name, or the referent of a leaf link.
 * The enclosing scopes of a slot come from the physical layout, never from a spelling.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { decisionUnderGate, nameState } from "../decision";
import { allocateSlot, bodyOf, type DecisionRecord, readDecision, writeDecision } from "../decision-record";
import {
	createExclusive,
	fsyncDirectory,
	type GatedDomain,
	identityKey,
	identityOfStat,
	inspectDirectory,
	loadDomain,
	readDomainUnderGate,
	type SlotRecord,
	sameIdentity,
	sealedMode,
} from "../domain";
import {
	describeRefusal,
	errorCode,
	ioRefusal,
	isRefusal,
	JournalNsUsageError,
	type NsRefusal,
	type Unknown,
} from "../errors";
import {
	ambientGateToken,
	type DirectoryRef,
	domainUnderGate,
	type FamilyRef,
	type GateTarget,
	type GateToken,
	gateCovers,
	resolveDirectory,
	resolveFamily,
	tryWithGates,
	withGatesRetrying,
} from "../gates";
import { journalNsHooks } from "../hooks";
import { classifyNameUnder, nsPath, slotKeyFor } from "../names";
import { type FileIdentity, journalNsNative, type NsLeaseHandle } from "../native";
import { type ByteProof, proofOfBytes, sameProof } from "../proof";
import { publishAbsent } from "../publish";
import { holdsReservation, type IdReservation, reserveSessionId } from "../reservation";
import { createStage, releaseStage, type SealedStage, sealStageSync } from "../stage";
import {
	capabilityRefusal,
	CAPTURE_RESERVATION_LOST,
	CAPTURE_SOURCE_GONE,
	captureUnprotected,
	casRefusal,
	isProblem,
	isUnknown,
	type MemberListing,
	type MutationInput,
	notAdmitted,
	publishedRefusal,
	recordBoundaryOf,
	revisionOf,
	type StoredBody,
	storeOf,
	type TreeAdapter,
	type TreeChange,
	type TreeCheck,
	type TreeWrite,
	treeStoreFault,
	UNBOUND,
	type UnpublishedCheck,
	unknown,
} from "./store";
import type {
	CapabilityState,
	MutationReceipt,
	ProducerCapability,
	RetainedRef,
	ScopeChainEntry,
	StoreNamespace,
	TreeRecord,
	TreeStore,
} from "./types";

const INTENT_FORMAT = "omp-tree-intent/1";
const RETAINED_FORMAT = "omp-retained/1";

/** Enclosing scopes followed upward before the route is declared unprovable. */
const MAX_DEPTH = 64;

function step(name: string, detail: string): void {
	journalNsHooks().treeStep?.(name, detail);
}

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

function needsRecovery(file: string, reason: string, evidence: readonly string[] = [file]): NsRefusal {
	return { kind: "needs-recovery", path: file, reason, evidence };
}

function asRefusal(value: Unknown, file: string): NsRefusal {
	return needsRecovery(file, value.reason);
}

/** The physical route of `key`: a leaf link's referent, else the real path of its directory and its name. */
export function physicalKey(key: string): string | NsRefusal {
	const abs = path.resolve(key);
	try {
		const leaf = fs.lstatSync(abs, { throwIfNoEntry: false });
		if (leaf?.isSymbolicLink()) return fs.realpathSync(abs);
		return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
	} catch (error) {
		return ioRefusal(abs, error);
	}
}

/** A gate target for a directory whose identity is recorded (an intent's directory set). */
function recordedRef(dir: string, identity: FileIdentity): DirectoryRef {
	return { __brand: "DirectoryRef", path: dir, dirIdentity: identity, gateOnly: false };
}

/** The gate target of a scope directory, which must be a ready domain. */
function scopeRef(dir: string): DirectoryRef | NsRefusal {
	const ref = resolveDirectory(dir, "mutate");
	if (isRefusal(ref)) return ref;
	if (ref.gateOnly) return { kind: "lock-domain-unavailable", dir, reason: "the directory holds no tree ledger" };
	return ref;
}

function slotOf(domain: GatedDomain, name: string): SlotRecord | undefined | NsRefusal {
	const key = slotKeyFor(name, domain.registry.namePolicy, path.join(domain.dir, name));
	if (isRefusal(key)) return key;
	return domain.slots.get(key);
}

function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/** `text` as a tree record, or undefined when it is not one (a truncated or foreign file). */
export function parseTreeRecord(text: string): TreeRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isObject(value)) return undefined;
	const record: Partial<Record<keyof TreeRecord, unknown>> = value;
	if (record.format !== "omp-tree/1" || typeof record.treeId !== "string") return undefined;
	if (typeof record.revision !== "number" || !Number.isInteger(record.revision) || record.revision < 1)
		return undefined;
	const root = record.root;
	if (!isObject(root) || !("key" in root) || typeof root.key !== "string") return undefined;
	const lists = [
		record.redirects,
		record.epochs,
		record.scopes,
		record.producers,
		record.obligations,
		record.operations,
	];
	if (!lists.every(Array.isArray) || !isObject(record.legacy)) return undefined;
	// Each field was checked above; the record is the module's own JSON.
	return value as TreeRecord;
}

function recordFile(domain: GatedDomain, slot: SlotRecord): string {
	return nsPath(domain.dir, "trees", slot.slotId);
}

/** The record in `slot`, read under the domain's gate: absent is undefined; unreadable or malformed is unknown. */
function readRecordAt(domain: GatedDomain, slot: SlotRecord, rootKey: string): TreeRecord | undefined | Unknown {
	const file = recordFile(domain, slot);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		return unknown(`the tree record ${file} is unreadable (${errorCode(error) ?? "error"})`, rootKey);
	}
	const record = parseTreeRecord(text);
	if (!record) return unknown(`the tree record ${file} is malformed or truncated`, rootKey);
	if (record.root.key !== rootKey) return unknown(`the tree record ${file} names root ${record.root.key}`, rootKey);
	return record;
}

/** Stage `content` in the domain's `.omp-ns/tmp/` and rename it to `target`; flushes the target's directory. */
function replaceFile(dir: string, target: string, content: string): void {
	const staged = nsPath(dir, "tmp", `tree.${randomBytes(8).toString("hex")}`);
	createExclusive(staged, content);
	fs.renameSync(staged, target);
	fsyncDirectory(path.dirname(target));
}

function writeRecordAt(domain: GatedDomain, slot: SlotRecord, record: TreeRecord | null): void {
	const file = recordFile(domain, slot);
	if (record) {
		replaceFile(domain.dir, file, `${JSON.stringify(record)}\n`);
		return;
	}
	try {
		fs.unlinkSync(file);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	fsyncDirectory(path.dirname(file));
}

// ---------------------------------------------------------------------------------------------------------------
// Multi-scope intents

interface IntentDir {
	readonly path: string;
	readonly identity: FileIdentity;
}

interface IntentTree {
	readonly dir: string;
	readonly name: string;
	readonly rootKey: string;
	readonly expected: number;
	readonly next: TreeRecord | null;
}

interface IntentChild {
	readonly dir: string;
	readonly name: string;
	readonly childKey: string;
	/** The child record's revision before its mark. */
	readonly expected: number;
	readonly next: CapabilityState;
}

interface IntentCopy {
	readonly format: typeof INTENT_FORMAT;
	readonly operationId: string;
	readonly state: "prepared" | "committed";
	/** The innermost scope's copy: the commit point, written first and removed last. */
	readonly innermost: string;
	/** Every copy, innermost first. */
	readonly copies: readonly string[];
	readonly dirs: readonly IntentDir[];
	readonly trees: readonly IntentTree[];
	readonly children: readonly IntentChild[];
}

function isIntentFile(file: string): boolean {
	return (
		path.basename(path.dirname(file)) === "tree-intents" &&
		path.basename(path.dirname(path.dirname(file))) === ".omp-ns"
	);
}

function readIntent(file: string): IntentCopy | undefined | NsRefusal {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		return ioRefusal(file, error);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return needsRecovery(file, "a tree intent copy is not valid JSON");
	}
	if (!isObject(value) || !("format" in value) || value.format !== INTENT_FORMAT) {
		return needsRecovery(file, "a tree intent copy has an unknown format");
	}
	// The format marks the module's own JSON.
	return value as IntentCopy;
}

function writeIntent(dir: string, file: string, copy: IntentCopy): void {
	replaceFile(dir, file, `${JSON.stringify(copy)}\n`);
}

function removeIntent(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	fsyncDirectory(path.dirname(file));
}

/** The intent copies a scope directory lists. */
function listIntents(dir: string): readonly string[] | NsRefusal {
	const listing = nsPath(dir, "tree-intents");
	try {
		return fs
			.readdirSync(listing)
			.sort()
			.map(name => path.join(listing, name));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return [];
		return ioRefusal(listing, error);
	}
}

/** The refusal a pending intent copy in `dir` gives a reader: authority waits for its resolution. */
function pendingIn(dir: string): NsRefusal | undefined {
	const listed = listIntents(dir);
	if (isRefusal(listed)) return listed;
	const file = listed[0];
	if (file === undefined) return undefined;
	const copy = readIntent(file);
	if (isRefusal(copy)) return copy;
	if (!copy) return { kind: "busy", path: file };
	return {
		kind: "pending-tree-intent",
		path: file,
		operationId: copy.operationId,
		dirs: copy.dirs.map(entry => entry.path),
	};
}

function domainOf(gates: GateToken, dir: IntentDir | { readonly path: string; readonly identity: FileIdentity }) {
	return domainUnderGate(gates, recordedRef(dir.path, dir.identity));
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function identityOfDir(copy: IntentCopy, dir: string): IntentDir {
	const found = copy.dirs.find(entry => entry.path === dir);
	if (!found) throw new JournalNsUsageError(`a tree intent names no identity for ${dir}`);
	return found;
}

/** Roll a committed intent forward: idempotent by each record's expected revision. */
function applyIntent(gates: GateToken, copy: IntentCopy): NsRefusal | undefined {
	for (const tree of copy.trees) {
		const domain = domainOf(gates, identityOfDir(copy, tree.dir));
		let slot = slotOf(domain, tree.name);
		if (isRefusal(slot)) return slot;
		if (!slot) {
			if (!tree.next) continue;
			const key = slotKeyFor(tree.name, domain.registry.namePolicy, tree.rootKey);
			if (isRefusal(key)) return key;
			const allocated = allocateSlot(domain, key);
			if (isRefusal(allocated)) return allocated;
			slot = allocated;
		}
		const current = readRecordAt(domain, slot, tree.rootKey);
		if (isUnknown(current)) return asRefusal(current, tree.rootKey);
		if (revisionOf(current) === tree.expected) {
			writeRecordAt(domain, slot, tree.next);
		} else if (!(tree.next ? sameJson(current, tree.next) : current === undefined)) {
			return needsRecovery(tree.rootKey, "a tree record moved while its intent was pending", [copy.innermost]);
		}
		step("intent-update", tree.rootKey);
	}
	for (const child of copy.children) {
		const domain = domainOf(gates, identityOfDir(copy, child.dir));
		const slot = slotOf(domain, child.name);
		if (isRefusal(slot)) return slot;
		if (!slot) return needsRecovery(child.childKey, "a marked child slot is not allocated", [copy.innermost]);
		const record = readDecision(domain, slot);
		if (isRefusal(record)) return record;
		if (record.pendingTreeIntent?.operationId === copy.operationId) {
			const { pendingTreeIntent: _mark, ...body } = bodyOf(record);
			const written = writeDecision(domain, slot, record, { ...body, capability: child.next }, copy.operationId);
			if (isRefusal(written)) return written;
		} else if (record.pendingTreeIntent || !sameJson(record.capability, child.next)) {
			return needsRecovery(child.childKey, "a child record moved while its intent was pending", [copy.innermost]);
		}
		step("intent-update", child.childKey);
	}
	return undefined;
}

/** Remove the non-innermost copies, then the innermost one last. */
function cleanupIntent(copy: IntentCopy): void {
	for (const file of copy.copies) {
		if (file === copy.innermost) continue;
		removeIntent(file);
		step("intent-cleanup", file);
	}
	removeIntent(copy.innermost);
}

/** Roll a prepared intent back: clear the marks first, then the other copies, then the innermost copy. */
function rollbackIntent(gates: GateToken, copy: IntentCopy): NsRefusal | undefined {
	for (const child of copy.children) {
		const domain = domainOf(gates, identityOfDir(copy, child.dir));
		const slot = slotOf(domain, child.name);
		if (isRefusal(slot)) return slot;
		if (!slot) continue;
		const record = readDecision(domain, slot);
		if (isRefusal(record)) return record;
		if (record.pendingTreeIntent?.operationId !== copy.operationId) continue;
		const { pendingTreeIntent: _mark, ...body } = bodyOf(record);
		const written = writeDecision(domain, slot, record, body, copy.operationId);
		if (isRefusal(written)) return written;
	}
	cleanupIntent(copy);
	return undefined;
}

/** What a resolution must find in the innermost copy when it starts from a child record's mark. */
interface MarkExpectation {
	readonly operationId: string;
	readonly dirs: readonly string[];
	readonly child: { readonly dir: FileIdentity; readonly name: string };
}

/**
 * Resolve the intent `file` belongs to, under the one-shot gate set of every directory it names (design N.6): roll
 * forward when the innermost copy is committed, else roll back. A mark or copy whose innermost copy is missing or does
 * not match is `needs-recovery` and grants nothing. Contention is `busy`, with nothing changed.
 */
function resolveIntentFile(file: string, mark?: MarkExpectation): "resolved" | NsRefusal | Unknown {
	if (ambientGateToken()) throw new JournalNsUsageError("tree intents are resolved outside every gate");
	const found = readIntent(file);
	if (isRefusal(found)) return found;
	if (!found) {
		// A listed copy vanished: its intent was resolved meanwhile. A mark's innermost copy is never removed first.
		return mark ? needsRecovery(file, "a mark names a tree intent whose innermost copy is missing") : "resolved";
	}
	const innermostFile = found.innermost;
	const refs = found.dirs.map(dir => recordedRef(dir.path, dir.identity));
	const outcome = tryWithGates(refs, (gates): "resolved" | NsRefusal => {
		const copy = readIntent(innermostFile);
		if (isRefusal(copy)) return copy;
		if (!copy) {
			if (!mark && readIntent(file) === undefined) return "resolved";
			return needsRecovery(file, "the innermost copy of a tree intent is missing", [file, innermostFile]);
		}
		if (copy.operationId !== found.operationId || (mark && copy.operationId !== mark.operationId)) {
			return needsRecovery(file, "a tree intent copy names another operation", [file, innermostFile]);
		}
		if (mark) {
			const listed = copy.children.some(child => {
				const dir = copy.dirs.find(entry => entry.path === child.dir);
				return dir !== undefined && sameIdentity(dir.identity, mark.child.dir) && child.name === mark.child.name;
			});
			const sameDirs =
				mark.dirs.length === copy.dirs.length &&
				mark.dirs.every(dir => copy.dirs.some(entry => entry.path === dir));
			if (!listed || !sameDirs) {
				return needsRecovery(file, "a mark's tree intent does not list this record", [file, innermostFile]);
			}
		}
		if (copy.state === "committed") {
			const refusal = applyIntent(gates, copy);
			if (refusal) return refusal;
			cleanupIntent(copy);
			return "resolved";
		}
		return rollbackIntent(gates, copy) ?? "resolved";
	});
	return outcome;
}

/** The mark on `family`'s decision record, read without a gate (resolution takes the full gate set). */
function markOf(family: FamilyRef): DecisionRecord["pendingTreeIntent"] | NsRefusal {
	const domain = readDomainUnderGate(family.dir, family.dirIdentity);
	if (isRefusal(domain)) return domain;
	const slot = domain.slots.get(family.slotKey);
	if (!slot) return undefined;
	const record = readDecision(domain, slot);
	return isRefusal(record) ? record : record.pendingTreeIntent;
}

/**
 * E/L1.4 recovery, outside every gate: for each family whose record carries a mark, take the gates of every directory
 * the intent names (which may include directories the caller never named), roll the intent forward when its innermost
 * copy is committed, else clear the marks and remove the copies. Contention is `busy` with nothing changed.
 */
export function resolveTreeIntents(families: readonly FamilyRef[]): "resolved" | NsRefusal | Unknown {
	if (ambientGateToken()) throw new JournalNsUsageError("resolveTreeIntents runs outside every gate");
	for (const family of families) {
		const mark = markOf(family);
		if (isRefusal(mark)) return mark;
		if (!mark) continue;
		const resolved = resolveIntentFile(mark.intentPath, {
			operationId: mark.operationId,
			dirs: mark.dirs,
			child: { dir: family.dirIdentity, name: path.basename(family.path) },
		});
		if (resolved !== "resolved") return resolved;
	}
	return "resolved";
}

/** Resolve what a `pending-tree-intent` refusal names: a scope directory's copy, or the families' marks. */
export function resolvePendingIntent(
	refusal: Extract<NsRefusal, { readonly kind: "pending-tree-intent" }>,
	targets: readonly GateTarget[],
): "resolved" | NsRefusal | Unknown {
	if (isIntentFile(refusal.path)) return resolveIntentFile(refusal.path);
	const families = targets.filter((target): target is FamilyRef => target.__brand === "FamilyRef");
	return resolveTreeIntents(families);
}

/**
 * The gated entry point every caller uses (D.3): `tryWithGates`; on `pending-tree-intent` (from a marked record or
 * from the commit itself), resolve outside every gate and run `commit` again from the start, at most `attempts`
 * times (default 3), then the last refusal.
 */
export function withGatesResolving<T>(
	targets: readonly GateTarget[],
	commit: (gates: GateToken) => T,
	options?: { readonly attempts?: number },
): T | NsRefusal | Unknown {
	const attempts = Math.max(1, options?.attempts ?? 3);
	let last: NsRefusal | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		const result = tryWithGates(targets, commit);
		if (!isRefusal(result) || result.kind !== "pending-tree-intent") return result;
		last = result;
		const resolved = resolvePendingIntent(result, targets);
		if (resolved !== "resolved") return resolved;
	}
	return last!;
}

// ---------------------------------------------------------------------------------------------------------------
// Commits

interface LocatedTree {
	readonly write?: TreeWrite;
	readonly check?: TreeCheck;
	readonly dir: string;
	readonly name: string;
	readonly ref: DirectoryRef;
}

interface LocatedChild {
	readonly childKey: string;
	readonly dir: string;
	readonly name: string;
	readonly ref: DirectoryRef;
	readonly next: CapabilityState;
}

/** A cancelled child slot whose publication a commit disproves under its directory's gate (none: no ready domain). */
interface LocatedUnpublished extends UnpublishedCheck {
	readonly name: string;
	readonly ref: DirectoryRef | undefined;
}

function locateTree(rootKey: string): { dir: string; name: string; ref: DirectoryRef } | NsRefusal {
	const dir = path.dirname(rootKey);
	const ref = scopeRef(dir);
	return isRefusal(ref) ? ref : { dir, name: path.basename(rootKey), ref };
}

/**
 * A child slot's directory, when it is a ready domain that can hold the slot's record; nothing to fence when the
 * directory is missing or is not a ready domain. A directory that cannot be read is its refusal, never "nothing".
 */
function locateChild(childKey: string, next: CapabilityState): LocatedChild | undefined | NsRefusal {
	const dir = path.dirname(childKey);
	const status = inspectDirectory(dir);
	if (isRefusal(status)) return missingDirectory(status) ? undefined : status;
	if (status.state !== "ready") return undefined;
	const ref = scopeRef(dir);
	if (isRefusal(ref)) return ref;
	return { childKey, dir, name: path.basename(childKey), ref, next };
}

/** An `io` refusal that says the directory is not there (ENOENT, ENOTDIR): the answer, not a failure. */
function missingDirectory(refusal: NsRefusal): boolean {
	return refusal.kind === "io" && (refusal.code === "ENOENT" || refusal.code === "ENOTDIR");
}

/**
 * L1.4 under the child directory's gate, where every publication of the slot commits: a cancellation is disproved by a
 * journal at the name, a pending first publication, or a slot record that names an installation, an incarnation or a
 * retirement under the cancelled capability (a publication deleted since still counts).
 */
function publicationOf(gates: GateToken, check: LocatedUnpublished): NsRefusal | undefined {
	const name = nameState(check.childKey);
	if (isRefusal(name)) return name;
	if (name.present) return publishedRefusal(check.childKey, "the slot holds a journal");
	if (!check.ref) return undefined;
	const domain = domainUnderGate(gates, check.ref);
	const slot = slotOf(domain, check.name);
	if (isRefusal(slot) || !slot) return slot;
	const record = readDecision(domain, slot);
	if (isRefusal(record)) return record;
	if (record.intent) return publishedRefusal(check.childKey, "a first publication of the slot is pending");
	const published =
		record.installation !== undefined || record.incarnation !== undefined || record.retired !== undefined;
	if (published && record.capability?.capabilityId === check.capabilityId) {
		return publishedRefusal(check.childKey, "the slot's record names a publication under this capability");
	}
	return undefined;
}

/** Under the gates of every directory: the CAS, then a direct write or the multi-scope intent protocol. */
function commitUnderGates(
	gates: GateToken,
	operationId: string,
	trees: readonly LocatedTree[],
	children: readonly LocatedChild[],
	unpublished: readonly LocatedUnpublished[],
): "committed" | NsRefusal | Unknown {
	const dirs = new Map<string, IntentDir>();
	for (const entry of [...trees, ...children]) {
		dirs.set(identityKey(entry.ref.dirIdentity), { path: entry.dir, identity: entry.ref.dirIdentity });
	}
	for (const dir of dirs.values()) {
		const pending = pendingIn(dir.path);
		if (pending) return pending;
	}
	const planned: IntentTree[] = [];
	for (const tree of trees) {
		const domain = domainUnderGate(gates, tree.ref);
		const target = tree.write ?? tree.check!;
		const slot = slotOf(domain, tree.name);
		if (isRefusal(slot)) return slot;
		const current = slot ? readRecordAt(domain, slot, target.rootKey) : undefined;
		if (isUnknown(current)) return current;
		const refusal = casRefusal(target, current);
		if (refusal) return refusal;
		if (!tree.write) continue;
		if (!slot && tree.write.next) {
			const key = slotKeyFor(tree.name, domain.registry.namePolicy, target.rootKey);
			if (isRefusal(key)) return key;
			const allocated = allocateSlot(domain, key);
			if (isRefusal(allocated)) return allocated;
		}
		planned.push({ dir: tree.dir, name: tree.name, ...tree.write });
	}
	for (const check of unpublished) {
		const refusal = publicationOf(gates, check);
		if (refusal) return refusal;
	}
	const marked: IntentChild[] = [];
	for (const child of children) {
		const domain = domainUnderGate(gates, child.ref);
		const slot = slotOf(domain, child.name);
		if (isRefusal(slot)) return slot;
		if (!slot) continue;
		const record = readDecision(domain, slot);
		if (isRefusal(record)) return record;
		if (record.pendingTreeIntent) {
			// The innermost copy's path: resolution reaches the intent from it, whatever this commit's targets are.
			return {
				kind: "pending-tree-intent",
				path: record.pendingTreeIntent.intentPath,
				operationId: record.pendingTreeIntent.operationId,
				dirs: record.pendingTreeIntent.dirs,
			};
		}
		// Another producer's live capability holds the slot: this commit does not speak for it.
		const held = record.capability;
		if (held && held.capabilityId !== child.next.capabilityId && held.state === "admitted") continue;
		marked.push({
			dir: child.dir,
			name: child.name,
			childKey: child.childKey,
			expected: record.revision,
			next: child.next,
		});
	}
	if (planned.length === 0 && marked.length === 0) return "committed";
	if (planned.length === 1 && marked.length === 0) {
		const only = planned[0]!;
		const domain = domainUnderGate(gates, trees.find(tree => tree.dir === only.dir)!.ref);
		const slot = slotOf(domain, only.name);
		if (isRefusal(slot)) return slot;
		if (slot) writeRecordAt(domain, slot, only.next);
		return "committed";
	}
	return commitIntent(gates, operationId, [...dirs.values()], planned, marked);
}

/** D.6 steps 1-6: copies, marks, the commit rename, the record updates, then cleanup. */
function commitIntent(
	gates: GateToken,
	operationId: string,
	dirs: readonly IntentDir[],
	trees: readonly IntentTree[],
	children: readonly IntentChild[],
): "committed" | NsRefusal {
	const scopeDirs: string[] = [];
	for (const tree of trees) if (!scopeDirs.includes(tree.dir)) scopeDirs.push(tree.dir);
	if (scopeDirs.length === 0)
		for (const child of children) if (!scopeDirs.includes(child.dir)) scopeDirs.push(child.dir);
	const copies = scopeDirs.map(dir => nsPath(dir, "tree-intents", operationId));
	const innermost = copies[0]!;
	const prepared: IntentCopy = {
		format: INTENT_FORMAT,
		operationId,
		state: "prepared",
		innermost,
		copies,
		dirs,
		trees,
		children,
	};
	const dirOf = (file: string): string => path.dirname(path.dirname(path.dirname(file)));
	writeIntent(dirOf(innermost), innermost, prepared);
	step("intent-copy", innermost);
	for (const file of copies.slice(1)) writeIntent(dirOf(file), file, prepared);
	if (copies.length > 1) step("intent-copies", copies.slice(1).join(","));
	const mark = { operationId, intentPath: innermost, dirs: dirs.map(dir => dir.path) };
	for (const child of children) {
		const domain = domainOf(gates, identityOfDir(prepared, child.dir));
		const slot = slotOf(domain, child.name);
		if (isRefusal(slot)) return rollbackOrRefuse(gates, prepared, child.childKey, slot);
		if (!slot) return rollbackOrRefuse(gates, prepared, child.childKey);
		const record = readDecision(domain, slot);
		if (isRefusal(record)) return rollbackOrRefuse(gates, prepared, child.childKey, record);
		if (record.revision !== child.expected) return rollbackOrRefuse(gates, prepared, child.childKey);
		const written = writeDecision(domain, slot, record, { ...bodyOf(record), pendingTreeIntent: mark }, operationId);
		if (isRefusal(written)) return rollbackOrRefuse(gates, prepared, child.childKey, written);
	}
	if (children.length > 0) step("intent-marks", innermost);
	const committed: IntentCopy = { ...prepared, state: "committed" };
	writeIntent(dirOf(innermost), innermost, committed);
	step("intent-commit", innermost);
	const refusal = applyIntent(gates, committed);
	if (refusal) return refusal;
	cleanupIntent(committed);
	return "committed";
}

/**
 * Roll back a prepared intent whose child mark could not be written: the child's record moved, or `cause` refused
 * (named with its error). A rollback that fails too is `needs-recovery` naming both errors, the mark's first: the
 * intent is left prepared, and its next resolution rolls it back.
 */
function rollbackOrRefuse(gates: GateToken, copy: IntentCopy, childKey: string, cause?: NsRefusal): NsRefusal {
	const why = cause
		? `a child record could not be marked (${describeRefusal(cause)})`
		: "a child record moved before its mark";
	let rollback: NsRefusal | undefined;
	try {
		rollback = rollbackIntent(gates, copy);
	} catch (error) {
		rollback = ioRefusal(copy.innermost, error);
	}
	if (!rollback) return changed(childKey, why);
	return needsRecovery(
		childKey,
		`${why}, and the rollback of its prepared intent failed (${describeRefusal(rollback)}): the intent ` +
			`${copy.innermost} is left prepared, and its next resolution rolls it back`,
		[copy.innermost],
	);
}

// ---------------------------------------------------------------------------------------------------------------
// Scope chains from the physical route

interface RouteScope {
	readonly rootKey: string;
	readonly dir: string;
	readonly identity: FileIdentity;
	readonly name: string;
}

/** The journal or archive slot in `domain` whose artifact directory is `stem`, if one is allocated. */
function owningSlotName(domain: GatedDomain, stem: string): string | undefined {
	const policy = domain.registry.namePolicy;
	const candidates = [`${stem}.jsonl`, `${stem}.jsonl.gz`];
	for (const custom of domain.registry.customJournals) {
		const classified = classifyNameUnder(custom, policy, domain.registry.customJournals);
		if (classified.kind === "journal" && classified.stem === stem) candidates.push(custom);
	}
	for (const name of candidates) {
		const key = slotKeyFor(name, policy, path.join(domain.dir, name));
		if (!isRefusal(key) && domain.slots.has(key)) return name;
	}
	return undefined;
}

/**
 * The enclosing scopes of a slot in `dir`, innermost first, from the physical layout: `dir` (by its real path, which
 * must still be the directory `identity` names) is the artifact directory of a journal or archive slot allocated in
 * its parent, and so on upward. No spelling of `dir` changes the answer.
 */
function routeChain(dir: string, identity: FileIdentity): RouteScope[] | NsRefusal | Unknown {
	let current: string;
	try {
		current = fs.realpathSync(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	const native = journalNsNative();
	const routed = native.identity(current, true);
	if (!routed || !sameIdentity(routed, identity)) return changed(dir, "the directory route changed after resolution");
	const chain: RouteScope[] = [];
	for (let depth = 0; depth < MAX_DEPTH; depth++) {
		const parent = path.dirname(current);
		if (parent === current) return chain;
		const parentIdentity = native.identity(parent, true);
		if (!parentIdentity) return unknown(`the directory ${parent} cannot be identified`, dir);
		const loaded = loadDomain(parent, parentIdentity);
		if (loaded.status.state === "uninitialized") return chain;
		if (!loaded.registry || loaded.status.state !== "ready" || loaded.status.problem) {
			return unknown(
				`the domain of ${parent} cannot be read (${loaded.status.problem ?? loaded.status.state})`,
				dir,
			);
		}
		const domain = readDomainUnderGate(parent, parentIdentity);
		if (isRefusal(domain)) {
			return unknown(`the domain of ${parent} cannot be read (${describeRefusal(domain)})`, dir);
		}
		const name = owningSlotName(domain, path.basename(current));
		if (!name) return chain;
		chain.push({ rootKey: path.join(parent, name), dir: parent, identity: parentIdentity, name });
		current = parent;
	}
	return unknown("the enclosing scopes are nested too deep to prove", dir);
}

/** The physical key of a slot in a resolved family: its directory's real path and its name. */
function familyKey(family: FamilyRef): string | NsRefusal {
	try {
		return path.join(fs.realpathSync(family.dir), path.basename(family.path));
	} catch (error) {
		return ioRefusal(family.dir, error);
	}
}

/** The tree ID a scope's record names, read without a gate (a candidate list, never authority). */
function treeIdOf(scope: RouteScope): string | undefined | Unknown {
	const domain = readDomainUnderGate(scope.dir, scope.identity);
	if (isRefusal(domain)) {
		return unknown(`the domain of ${scope.dir} cannot be read (${describeRefusal(domain)})`, scope.rootKey);
	}
	const slot = slotOf(domain, scope.name);
	if (isRefusal(slot)) return unknown(describeRefusal(slot), scope.rootKey);
	if (!slot) return undefined;
	const record = readRecordAt(domain, slot, scope.rootKey);
	return isUnknown(record) ? record : record?.treeId;
}

/** The enclosing scopes of a file slot as a candidate list: root keys and the tree IDs their records name. */
export function fileScopeChain(dir: string, identity: FileIdentity): ScopeChainEntry[] | NsRefusal | Unknown {
	const chain = routeChain(dir, identity);
	if (isProblem(chain)) return chain;
	const entries: ScopeChainEntry[] = [];
	for (const scope of chain) {
		const treeId = treeIdOf(scope);
		if (isUnknown(treeId)) return treeId;
		entries.push(treeId === undefined ? { rootKey: scope.rootKey } : { rootKey: scope.rootKey, treeId });
	}
	return entries;
}

/** The managed-child scope of a resolved family, or `standalone`. */
export function classifyFamily(
	family: FamilyRef,
):
	| { kind: "standalone" }
	| { kind: "managed-child"; childKey: string; chain: ScopeChainEntry[] }
	| NsRefusal
	| Unknown {
	const chain = fileScopeChain(family.dir, family.dirIdentity);
	if (isProblem(chain)) return chain;
	if (chain.length === 0) return { kind: "standalone" };
	const childKey = familyKey(family);
	if (isRefusal(childKey)) return childKey;
	return { kind: "managed-child", childKey, chain };
}

/** The gate targets a commit that publishes or binds a managed child at `family` must hold: every scope directory. */
export function admissionTargets(family: FamilyRef): readonly DirectoryRef[] | NsRefusal | Unknown {
	const chain = routeChain(family.dir, family.dirIdentity);
	if (isProblem(chain)) return chain;
	return chain.map(scope => recordedRef(scope.dir, scope.identity));
}

/**
 * `fileAdmissionCheck` in a commit whose gates were taken from an earlier read of the chain (a binding, a move): a
 * chain that changed since, so that the gates miss one of its scope directories, is `changed`, not a usage error.
 */
export function coveredAdmissionCheck(
	gates: GateToken,
	target: FamilyRef,
	admission: ProducerCapability | undefined,
	rebindOperationId?: string,
): { readonly capability?: CapabilityState } | NsRefusal {
	const scopes = admissionTargets(target);
	if (!isProblem(scopes) && !scopes.every(scope => gateCovers(gates, scope))) {
		return changed(target.path, "the enclosing scopes changed while the gates were taken");
	}
	return fileAdmissionCheck(gates, target, admission, rebindOperationId);
}

/**
 * The L1 check of a publication or binding at `target`, under the caller's gates, before any allocation or write
 * (D.6): a standalone slot needs nothing; a managed child needs `admission`, current in the records of every scope of
 * its re-derived chain, which the token must cover. Returns the capability state the slot's record keeps.
 */
export function fileAdmissionCheck(
	gates: GateToken,
	target: FamilyRef,
	admission: ProducerCapability | undefined,
	rebindOperationId?: string,
): { readonly capability?: CapabilityState } | NsRefusal {
	const chain = routeChain(target.dir, target.dirIdentity);
	if (isUnknown(chain)) return asRefusal(chain, target.path);
	if (isRefusal(chain)) return chain;
	if (chain.length === 0) return {};
	if (!admission) return notAdmitted(target.path, "missing");
	const records = [];
	for (const scope of chain) {
		const ref = recordedRef(scope.dir, scope.identity);
		if (!gateCovers(gates, ref)) {
			throw new JournalNsUsageError(`the gate token must cover the scope directory ${scope.dir} of ${target.path}`);
		}
		const pending = pendingIn(scope.dir);
		if (pending) return pending;
		const domain = domainUnderGate(gates, ref);
		const slot = slotOf(domain, scope.name);
		if (isRefusal(slot)) return slot;
		const record = slot ? readRecordAt(domain, slot, scope.rootKey) : undefined;
		if (isUnknown(record)) return asRefusal(record, scope.rootKey);
		records.push({ rootKey: scope.rootKey, record });
	}
	const childKey = familyKey(target);
	if (isRefusal(childKey)) return childKey;
	const refusal = capabilityRefusal(target.path, childKey, records, admission, { rebindOperationId });
	if (refusal) return refusal;
	const state = rebindOperationId ? "rebinding" : "admitted";
	return {
		capability: {
			producerId: admission.producerId,
			capabilityId: admission.capabilityId,
			state,
			...(rebindOperationId ? { operationId: rebindOperationId } : {}),
		},
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Retained objects

interface RetainedMeta {
	readonly format: typeof RETAINED_FORMAT;
	readonly objectId: string;
	readonly originKey: string;
	readonly incarnation: string;
	readonly recordBoundary: number;
	readonly proof: ByteProof;
	readonly identity: FileIdentity;
	readonly refs: readonly string[];
}

function retainedFile(dir: string, objectId: string): string {
	return nsPath(dir, "retained", objectId);
}

function metaFile(dir: string, objectId: string): string {
	return nsPath(dir, "retained", `${objectId}.json`);
}

function readMeta(dir: string, objectId: string): RetainedMeta | undefined | NsRefusal {
	let text: string;
	try {
		text = fs.readFileSync(metaFile(dir, objectId), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		return ioRefusal(metaFile(dir, objectId), error);
	}
	try {
		const value: unknown = JSON.parse(text);
		if (isObject(value) && "format" in value && value.format === RETAINED_FORMAT) return value as RetainedMeta;
	} catch {
		// fall through
	}
	return needsRecovery(metaFile(dir, objectId), "a retained object's record is malformed");
}

/** The object file still holds the sealed bytes its record names: same identity, read-only, single link, length. */
function objectIntact(dir: string, meta: RetainedMeta): boolean {
	const stat = fs.lstatSync(retainedFile(dir, meta.objectId), { bigint: true, throwIfNoEntry: false });
	return (
		stat !== undefined &&
		stat.isFile() &&
		sameIdentity(identityOfStat(stat), meta.identity) &&
		sealedMode(Number(stat.mode & 0o777n)) &&
		stat.nlink === 1n &&
		Number(stat.size) === meta.proof.length
	);
}

function sameRef(meta: RetainedMeta, ref: RetainedRef): boolean {
	return (
		meta.objectId === ref.objectId &&
		meta.originKey === ref.originKey &&
		meta.incarnation === ref.incarnation &&
		meta.recordBoundary === ref.recordBoundary &&
		sameProof(meta.proof, ref.proof)
	);
}

function refOf(meta: RetainedMeta): RetainedRef {
	return {
		objectId: meta.objectId,
		originKey: meta.originKey,
		incarnation: meta.incarnation,
		recordBoundary: meta.recordBoundary,
		proof: meta.proof,
	};
}

/** The retained objects of `dir` whose proof is `proof` (an exact match is reused, never copied again). */
function findRetained(dir: string, proof: ByteProof, originKey: string, incarnation: string): RetainedMeta | undefined {
	let names: string[];
	try {
		names = fs.readdirSync(nsPath(dir, "retained"));
	} catch {
		return undefined;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const meta = readMeta(dir, name.slice(0, -".json".length));
		if (!meta || isRefusal(meta)) continue;
		const same = sameProof(meta.proof, proof) && meta.originKey === originKey && meta.incarnation === incarnation;
		if (same && objectIntact(dir, meta)) return meta;
	}
	return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The adapter

let namespace: StoreNamespace | undefined;

function fileNamespace(): StoreNamespace {
	if (!namespace) {
		const root = path.parse(process.cwd()).root;
		const found = journalNsNative().identity(root, true);
		namespace = {
			kind: "file",
			dir: found ? { volume: found.volume, fileId: found.fileId } : { volume: "0", fileId: "0" },
		};
	}
	return namespace;
}

async function readTree(rootKey: string): Promise<TreeRecord | undefined | NsRefusal | Unknown> {
	const dir = path.dirname(rootKey);
	const status = inspectDirectory(dir);
	if (isRefusal(status)) return status;
	if (status.state === "uninitialized") return undefined;
	const located = locateTree(rootKey);
	if (isRefusal(located)) return located;
	return withGatesRetrying([located.ref], (gates): TreeRecord | undefined | NsRefusal | Unknown => {
		const pending = pendingIn(located.dir);
		if (pending) return pending;
		const domain = domainUnderGate(gates, located.ref);
		const slot = slotOf(domain, located.name);
		if (isRefusal(slot)) return slot;
		return slot ? readRecordAt(domain, slot, rootKey) : undefined;
	});
}

async function commit(change: TreeChange): Promise<"committed" | NsRefusal | Unknown> {
	const trees: LocatedTree[] = [];
	for (const write of change.trees) {
		const located = locateTree(write.rootKey);
		if (isRefusal(located)) return located;
		trees.push({ ...located, write });
	}
	for (const check of change.checks ?? []) {
		const located = locateTree(check.rootKey);
		if (isRefusal(located)) return located;
		trees.push({ ...located, check });
	}
	const children: LocatedChild[] = [];
	for (const capability of change.capabilities ?? []) {
		const located = locateChild(capability.childKey, capability.next);
		if (isRefusal(located)) return located;
		if (located) children.push(located);
	}
	const unpublished: LocatedUnpublished[] = [];
	for (const check of change.unpublished ?? []) {
		const dir = path.dirname(check.childKey);
		const status = inspectDirectory(dir);
		if (isRefusal(status)) return status;
		const ref = status.state === "ready" ? scopeRef(dir) : undefined;
		if (isRefusal(ref)) return ref;
		unpublished.push({ ...check, name: path.basename(check.childKey), ref });
	}
	const refs = [
		...trees.map(tree => tree.ref),
		...children.map(child => child.ref),
		...unpublished.flatMap(check => (check.ref ? [check.ref] : [])),
	];
	if (refs.length === 0) return "committed";
	if (treeStoreFault().write?.(fileNamespace(), change.operationId)) {
		return unknown(`the tree commit ${change.operationId} was not confirmed`);
	}
	return withGatesRetrying(refs, (gates): "committed" | NsRefusal | Unknown => {
		try {
			return commitUnderGates(gates, change.operationId, trees, children, unpublished);
		} catch (error) {
			// A write that failed part way leaves at most a pending intent, which the next reader resolves.
			return ioRefusal(trees[0]?.dir ?? path.dirname(children[0]?.childKey ?? unpublished[0]!.childKey), error);
		}
	});
}

/** Under the family's gate: the slot's record and the bytes at the name, when it holds the recorded installation. */
async function readBody(key: string): Promise<StoredBody | undefined | NsRefusal | Unknown> {
	const family = resolveFamily(key, "read");
	if (isRefusal(family)) return family;
	const status = inspectDirectory(family.dir);
	if (isRefusal(status)) return status;
	if (status.state !== "ready") {
		const name = nameState(key);
		if (isRefusal(name)) return name;
		return name.present ? unknown(`${key} is outside a ready domain`, key) : undefined;
	}
	return withGatesRetrying([family], (gates): StoredBody | undefined | NsRefusal | Unknown => {
		const found = decisionUnderGate(gates, family);
		if (isRefusal(found)) return found;
		const name = nameState(key);
		if (isRefusal(name)) return name;
		if (!name.present) return undefined;
		if (!found) return unknown(`${key} has no installation record`, key);
		const { record } = found;
		if (!record.installation || !sameIdentity(record.installation.identity, name.identity) || !record.incarnation) {
			return unknown(`${key} is not the recorded installation`, key);
		}
		try {
			return { bytes: fs.readFileSync(key), incarnation: record.incarnation };
		} catch (error) {
			return ioRefusal(key, error);
		}
	});
}

async function readCapability(childKey: string): Promise<CapabilityState | undefined | NsRefusal | Unknown> {
	const family = resolveFamily(childKey, "read");
	if (isRefusal(family)) return family;
	const status = inspectDirectory(family.dir);
	if (isRefusal(status)) return missingDirectory(status) ? undefined : status;
	if (status.state !== "ready") return undefined;
	return withGatesRetrying([family], gates => {
		const found = decisionUnderGate(gates, family);
		if (isRefusal(found)) return found;
		return found?.record.capability;
	});
}

async function incarnationOf(key: string): Promise<string | NsRefusal | Unknown> {
	const family = resolveFamily(key, "read");
	if (isRefusal(family)) return family;
	const status = inspectDirectory(family.dir);
	if (isRefusal(status)) return status;
	if (status.state !== "ready") return UNBOUND;
	return withGatesRetrying([family], gates => {
		const found = decisionUnderGate(gates, family);
		if (isRefusal(found)) return found;
		return found?.record.incarnation ?? UNBOUND;
	});
}

const CAPTURE_FORMAT = "omp-capture/2";
/** A domain keeps each capture reservation as one file in `.omp-ns/receipts/` (the receipt of an accepted capture). */
const CAPTURE_DIR = "receipts";

function capturePrefix(slotId: string): string {
	return `capture.${slotId}.`;
}

/**
 * The native lease each capture reservation this process made holds on its own file, by token (the file). The lease is
 * the owner's liveness signal, as a slot's lease is a writer's: the kernel drops it when the owner dies.
 */
const captureLeases = new Map<string, NsLeaseHandle>();

/**
 * C1.1: a durable capture reservation of the journal at `key` in `version`, made under its family's gate once the slot
 * is shown to hold that installation, incarnation and byte prefix. The reservation records its owner (the process and
 * the lease it holds on the reservation's own file); the token (the reservation's file) releases it.
 */
async function reserveCapture(input: {
	readonly key: string;
	readonly incarnation: string;
	readonly version: ByteProof;
}): Promise<string | NsRefusal | Unknown> {
	const family = resolveFamily(input.key, "mutate");
	if (isRefusal(family)) return family;
	const lost = changed(input.key, "the source no longer holds the version to capture");
	return withGatesRetrying([family], (gates): string | NsRefusal | Unknown => {
		const found = decisionUnderGate(gates, family);
		if (isRefusal(found)) return found;
		const name = nameState(input.key);
		if (isRefusal(name)) return name;
		if (!found || !name.present) return lost;
		const { slot, record } = found;
		if (!record.installation || !sameIdentity(record.installation.identity, name.identity)) return lost;
		if (record.incarnation !== input.incarnation) return lost;
		let file: string | undefined;
		try {
			const bytes = fs.readFileSync(input.key);
			if (bytes.length < input.version.length) return lost;
			if (!sameProof(proofOfBytes(bytes.subarray(0, input.version.length)), input.version)) return lost;
			const id = randomBytes(8).toString("hex");
			file = nsPath(family.dir, CAPTURE_DIR, `${capturePrefix(slot.slotId)}${id}`);
			const owner = { pid: process.pid, lease: `omp-ns-capture-${id}` };
			const reservation = { format: CAPTURE_FORMAT, incarnation: input.incarnation, version: input.version, owner };
			createExclusive(file, `${JSON.stringify(reservation)}\n`);
			// Locked before the gate is released: no reader under the gate sees this reservation without its owner.
			const lease = journalNsNative().openLease(file, owner.lease);
			if (!lease.tryLock()) {
				lease.close();
				fs.unlinkSync(file);
				return unknown(`the lease of the new capture reservation ${file} is held by another process`, input.key);
			}
			captureLeases.set(file, lease);
			step("capture-flush", file);
			fsyncDirectory(path.dirname(file));
			return file;
		} catch (error) {
			// Nothing is handed to the caller, so nothing holds the source: the reservation's file and its lease go.
			if (file !== undefined) {
				try {
					fs.rmSync(file, { force: true });
				} catch {
					// The lease still goes: a reservation nobody holds refuses nothing once this process ends.
				}
				captureLeases.get(file)?.close();
				captureLeases.delete(file);
			}
			return ioRefusal(input.key, error);
		}
	});
}

/**
 * Remove a capture reservation, then give up its lease. A removal that fails keeps the lease held, so the source's
 * retirement stays refused while this process lives, never the reverse.
 */
async function releaseCapture(token: string): Promise<void> {
	try {
		fs.unlinkSync(token);
		fsyncDirectory(path.dirname(token));
	} catch {
		return;
	}
	captureLeases.get(token)?.close();
	captureLeases.delete(token);
}

/**
 * The incarnations the capture reservations of a slot hold, read under its family's gate (undefined: a reservation
 * that cannot be read, which holds every incarnation). A reservation whose owner's lease is free belongs to a process
 * that is gone: it holds nothing and is removed here, under the gate. One whose lease cannot be probed holds.
 */
export function captureReservationsOf(dir: string, slotId: string): readonly (string | undefined)[] | NsRefusal {
	const listing = nsPath(dir, CAPTURE_DIR);
	let names: string[];
	try {
		names = fs.readdirSync(listing).filter(name => name.startsWith(capturePrefix(slotId)));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return [];
		return ioRefusal(listing, error);
	}
	return names.flatMap(name => {
		const file = path.join(listing, name);
		let value: unknown;
		try {
			value = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (error) {
			// A reservation released since the listing holds nothing.
			return errorCode(error) === "ENOENT" ? [] : [undefined];
		}
		const fields = (isObject(value) ? value : {}) as { incarnation?: unknown; owner?: { lease?: unknown } };
		const held = typeof fields.incarnation === "string" ? fields.incarnation : undefined;
		const leaseKey = isObject(fields.owner) ? fields.owner.lease : undefined;
		if (typeof leaseKey !== "string") return [undefined];
		let probe: "held" | "free" | "absent";
		try {
			probe = journalNsNative().probeLease(file, leaseKey);
		} catch {
			return [held];
		}
		if (probe === "absent") return [];
		if (probe === "held") return [held];
		try {
			fs.unlinkSync(file);
		} catch {
			// Removed by another reader under the same gate, or kept: either way its owner is gone.
		}
		return [];
	});
}

function sessionIdOf(file: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const buffer = Buffer.alloc(65_536);
		const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
		for (const line of buffer.subarray(0, read).toString("utf8").split("\n").slice(0, 2)) {
			try {
				const value: unknown = JSON.parse(line);
				if (isObject(value) && "type" in value && value.type === "session" && "id" in value) {
					return typeof value.id === "string" ? value.id : undefined;
				}
			} catch {
				// not this line
			}
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** Whether `file` is a link to a directory: a directory's members are listed by its physical route (design L1). */
function linksToDirectory(file: string): boolean {
	try {
		return fs.lstatSync(file).isSymbolicLink() && fs.statSync(file).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Every journal and archive under `dir` (artifact directories included), by name class; unreadable is reported. A
 * linked directory is not walked: its journals are not in this directory's scope (classification follows the physical
 * route), so it is reported unreadable rather than listed or silently skipped.
 */
function walkMembers(
	dir: string,
	out: MemberListing["members"][number][],
	unreadable: string[],
): NsRefusal | undefined {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		return ioRefusal(dir, error);
	}
	for (const entry of entries) {
		const file = path.join(dir, entry.name);
		const kind = classifyNameUnder(entry.name, "exact", []).kind;
		if (kind === "journal" || kind === "archive") {
			const sessionId = kind === "journal" ? sessionIdOf(file) : undefined;
			if (kind === "journal" && sessionId === undefined) unreadable.push(file);
			out.push({ key: file, form: kind === "journal" ? "live" : "archive", ...(sessionId ? { sessionId } : {}) });
		} else if (entry.isSymbolicLink() && linksToDirectory(file)) {
			unreadable.push(file);
		} else if (entry.isDirectory() && entry.name !== ".omp-ns") {
			const refusal = walkMembers(file, out, unreadable);
			if (refusal) return refusal;
		}
	}
	return undefined;
}

async function listMembers(request: {
	readonly prefixes: readonly string[];
	readonly exactKeys: readonly string[];
	readonly dirs: readonly string[];
}): Promise<MemberListing | NsRefusal | Unknown> {
	const members: MemberListing["members"][number][] = [];
	const unreadable: string[] = [];
	for (const dir of [...request.dirs, ...request.prefixes]) {
		if (linksToDirectory(dir)) {
			unreadable.push(dir);
			continue;
		}
		const refusal = walkMembers(dir, members, unreadable);
		if (refusal) return unknown(`the scope ${dir} could not be listed (${describeRefusal(refusal)})`, dir);
	}
	for (const key of request.exactKeys) {
		const name = nameState(key);
		if (isRefusal(name)) return unknown(`${key} could not be read (${describeRefusal(name)})`, key);
		if (!name.present || members.some(member => member.key === key)) continue;
		const kind = classifyNameUnder(path.basename(key), "exact", []).kind;
		const sessionId = sessionIdOf(key);
		members.push({ key, form: kind === "archive" ? "archive" : "live", ...(sessionId ? { sessionId } : {}) });
	}
	return { members, unreadable };
}

function retainedDir(originKey: string): { dir: string; ref: DirectoryRef } | NsRefusal {
	const dir = path.dirname(originKey);
	const ref = scopeRef(dir);
	return isRefusal(ref) ? ref : { dir, ref };
}

async function putRetained(input: {
	readonly originKey: string;
	readonly incarnation: string;
	readonly recordBoundary: number;
	readonly bytes: Uint8Array;
	readonly proof: ByteProof;
	readonly capture?: { readonly token: string };
}): Promise<RetainedRef | NsRefusal | Unknown> {
	const located = retainedDir(input.originKey);
	if (isRefusal(located)) return located;
	const { dir, ref } = located;
	return withGatesRetrying([ref], (): RetainedRef | NsRefusal => {
		// C1.1: the reservation's own file and the source's name, read under the gate that writes the retention. A
		// deletion of either holds this gate first, so neither can go between these reads and the write below.
		if (input.capture) {
			let reserved: fs.Stats | undefined;
			try {
				reserved = fs.lstatSync(input.capture.token, { throwIfNoEntry: false });
			} catch (error) {
				return ioRefusal(input.capture.token, error);
			}
			if (!reserved) return captureUnprotected(input.originKey, CAPTURE_RESERVATION_LOST);
			const name = nameState(input.originKey);
			if (isRefusal(name)) return name;
			if (!name.present) return captureUnprotected(input.originKey, CAPTURE_SOURCE_GONE);
		}
		const existing = findRetained(dir, input.proof, input.originKey, input.incarnation);
		if (existing) return refOf(existing);
		const objectId = randomBytes(16).toString("hex");
		const staged = nsPath(dir, "tmp", `retained.${objectId}`);
		try {
			const fd = fs.openSync(staged, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
			let identity: FileIdentity;
			try {
				let written = 0;
				while (written < input.bytes.length) {
					written += fs.writeSync(fd, input.bytes, written, input.bytes.length - written);
				}
				fs.fsyncSync(fd);
				fs.fchmodSync(fd, 0o400);
				identity = identityOfStat(fs.fstatSync(fd, { bigint: true }));
			} finally {
				fs.closeSync(fd);
			}
			journalNsNative().renameNoReplace(staged, retainedFile(dir, objectId));
			const meta: RetainedMeta = {
				format: RETAINED_FORMAT,
				objectId,
				originKey: input.originKey,
				incarnation: input.incarnation,
				recordBoundary: input.recordBoundary,
				proof: input.proof,
				identity,
				refs: [],
			};
			replaceFile(dir, metaFile(dir, objectId), `${JSON.stringify(meta)}\n`);
			return refOf(meta);
		} catch (error) {
			return ioRefusal(staged, error);
		}
	});
}

async function readRetained(retained: RetainedRef): Promise<Uint8Array | NsRefusal | Unknown> {
	const located = retainedDir(retained.originKey);
	if (isRefusal(located)) return located;
	const meta = readMeta(located.dir, retained.objectId);
	if (isRefusal(meta)) return meta;
	if (!meta || !sameRef(meta, retained) || !objectIntact(located.dir, meta)) {
		return unknown(`the retained object ${retained.objectId} is missing or changed`, retained.originKey);
	}
	let bytes: Uint8Array;
	try {
		bytes = fs.readFileSync(retainedFile(located.dir, retained.objectId));
	} catch (error) {
		return ioRefusal(retainedFile(located.dir, retained.objectId), error);
	}
	if (!sameProof(proofOfBytes(bytes), retained.proof)) {
		return unknown(`the retained object ${retained.objectId} no longer has its proof`, retained.originKey);
	}
	return bytes;
}

function updateRefs(
	originKey: string,
	objectId: string,
	change: (meta: RetainedMeta) => readonly string[] | NsRefusal,
): Promise<"done" | NsRefusal | Unknown> {
	const located = retainedDir(originKey);
	if (isRefusal(located)) return Promise.resolve(located);
	const { dir, ref } = located;
	return withGatesRetrying([ref], (): "done" | NsRefusal => {
		const meta = readMeta(dir, objectId);
		if (isRefusal(meta)) return meta;
		if (!meta || !objectIntact(dir, meta)) return changed(retainedFile(dir, objectId), "no sealed retained object");
		const refs = change(meta);
		if (isRefusal(refs)) return refs;
		if (refs !== meta.refs) replaceFile(dir, metaFile(dir, objectId), `${JSON.stringify({ ...meta, refs })}\n`);
		return "done";
	});
}

async function addRef(retained: RetainedRef, holder: string): Promise<"added" | NsRefusal | Unknown> {
	const result = await updateRefs(retained.originKey, retained.objectId, meta => {
		if (!sameRef(meta, retained)) return changed(retained.originKey, "the retained object is not the reference's");
		return meta.refs.includes(holder) ? meta.refs : [...meta.refs, holder];
	});
	return result === "done" ? "added" : result;
}

async function removeRef(retained: RetainedRef, holder: string): Promise<"removed" | NsRefusal | Unknown> {
	const result = await updateRefs(retained.originKey, retained.objectId, meta =>
		meta.refs.includes(holder) ? meta.refs.filter(entry => entry !== holder) : meta.refs,
	);
	return result === "done" ? "removed" : result;
}

/** Retire the object `retained` names: refused while any reference names it. */
async function retireRetained(retained: RetainedRef): Promise<"retired" | NsRefusal | Unknown> {
	const located = retainedDir(retained.originKey);
	if (isRefusal(located)) return located;
	const { dir, ref } = located;
	const { objectId } = retained;
	return withGatesRetrying([ref], (): "retired" | NsRefusal => {
		const meta = readMeta(dir, objectId);
		if (isRefusal(meta)) return meta;
		if (!meta || !sameRef(meta, retained)) return changed(retainedFile(dir, objectId), "no such retained object");
		if (meta.refs.length > 0) {
			return changed(retainedFile(dir, objectId), `the retained object is referenced by ${meta.refs.join(", ")}`);
		}
		try {
			fs.unlinkSync(retainedFile(dir, objectId));
			fs.unlinkSync(metaFile(dir, objectId));
			fsyncDirectory(nsPath(dir, "retained"));
		} catch (error) {
			return ioRefusal(retainedFile(dir, objectId), error);
		}
		return "retired";
	});
}

/**
 * A first publication of a managed child (a placement): the bytes are staged and sealed outside the gates, then
 * published at the absent name under the gates of the child's directory, every scope directory and the paying tree's
 * directory, with the admission checked and the tree written in that same commit.
 */
async function commitMutation(input: MutationInput): Promise<MutationReceipt | NsRefusal | Unknown> {
	if (input.mode !== "create") {
		return { kind: "unsupported", path: input.key, reason: "a file journal is appended through its writer binding" };
	}
	const family = resolveFamily(input.key, "mutate");
	if (isRefusal(family)) return family;
	const header = headerSessionId(input.bytes);
	if (!header) return changed(input.key, "the placed bytes start with no session header");
	const scopes = admissionTargets(family);
	if (isProblem(scopes)) return scopes;
	const treeLocated = input.tree ? locateTree(input.tree.rootKey) : undefined;
	if (isRefusal(treeLocated)) return treeLocated;
	const reservation = reserveSessionId(header);
	if (isRefusal(reservation)) return reservation;
	const stage = createStage(family);
	if (isRefusal(stage)) {
		reservation.release();
		return stage;
	}
	try {
		let written = 0;
		while (written < input.bytes.length) {
			written += fs.writeSync(stage.fd, input.bytes, written, input.bytes.length - written, written);
		}
	} catch (error) {
		releaseStage(stage);
		reservation.release();
		return ioRefusal(input.key, error);
	}
	const sealed = sealStageSync(stage);
	if (isRefusal(sealed)) {
		releaseStage(stage);
		reservation.release();
		return sealed;
	}
	try {
		const targets: GateTarget[] = [family, ...scopes, ...(treeLocated ? [treeLocated.ref] : [])];
		journalNsHooks().treeStep?.("placement-gates", input.key);
		return await withGatesRetrying(targets, gates =>
			publishPlacement(gates, family, sealed, header, reservation, input, treeLocated),
		);
	} finally {
		releaseStage(sealed);
		reservation.release();
	}
}

function headerSessionId(bytes: Uint8Array): string | undefined {
	const text = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 65_536)));
	for (const line of text.split("\n").slice(0, 2)) {
		try {
			const value: unknown = JSON.parse(line);
			if (isObject(value) && "type" in value && value.type === "session" && "id" in value) {
				return typeof value.id === "string" ? value.id : undefined;
			}
		} catch {
			// not this line
		}
	}
	return undefined;
}

function publishPlacement(
	gates: GateToken,
	family: FamilyRef,
	sealed: SealedStage,
	sessionId: string,
	reservation: IdReservation,
	input: MutationInput,
	treeLocated: { dir: string; name: string; ref: DirectoryRef } | undefined,
): MutationReceipt | NsRefusal | Unknown {
	if (!holdsReservation(reservation, sessionId)) return changed(input.key, "the reservation is not held");
	// The admission is this commit's first decision: a capability revoked since any earlier check refuses here.
	const admitted = fileAdmissionCheck(gates, family, input.capability);
	if (isRefusal(admitted)) return admitted;
	let treeSlot: { domain: GatedDomain; slot: SlotRecord } | undefined;
	if (input.tree && treeLocated) {
		const pending = pendingIn(treeLocated.dir);
		if (pending) return pending;
		const domain = domainUnderGate(gates, treeLocated.ref);
		const slot = slotOf(domain, treeLocated.name);
		if (isRefusal(slot)) return slot;
		const current = slot ? readRecordAt(domain, slot, input.tree.rootKey) : undefined;
		if (isUnknown(current)) return current;
		const refusal = casRefusal(input.tree, current);
		if (refusal) return refusal;
		if (slot) treeSlot = { domain, slot };
	}
	const published = publishAbsent(gates, family, sealed, {
		kind: "journal",
		sessionId,
		reservation,
		reason: "carry",
		...(input.capability ? { admission: input.capability } : {}),
	});
	if (isRefusal(published)) return published;
	if (input.tree && treeSlot) writeRecordAt(treeSlot.domain, treeSlot.slot, input.tree.next);
	const empty = proofOfBytes(new Uint8Array(0));
	return {
		__brand: "MutationReceipt",
		key: input.key,
		incarnation: published.incarnation ?? UNBOUND,
		mutationId: randomBytes(16).toString("hex"),
		predecessor: empty,
		committed: published.proof,
		recordBoundary: recordBoundaryOf(input.bytes),
	};
}

const fileAdapter: TreeAdapter = {
	get namespace() {
		return fileNamespace();
	},
	canonicalKey: physicalKey,
	readTree,
	commit,
	chainOf(key) {
		const family = resolveFamily(key, "read");
		if (isRefusal(family)) return family;
		return fileScopeChain(family.dir, family.dirIdentity);
	},
	incarnationOf,
	reserveCapture,
	releaseCapture,
	captureChecksSource: true,
	readCapability,
	readBody,
	listMembers,
	putRetained,
	readRetained,
	addRef,
	removeRef,
	retireRetained,
	commitMutation,
	/** A file journal's mutation receipts are its writer's (`appendOwned`): no receipt row exists to read. */
	async readReceipt() {
		return undefined;
	},
};

let fileStore: TreeStore | undefined;

/** The file store: the host filesystem, each record beside its root journal. */
export function fileTreeStore(): TreeStore {
	fileStore ??= storeOf(fileAdapter);
	return fileStore;
}
