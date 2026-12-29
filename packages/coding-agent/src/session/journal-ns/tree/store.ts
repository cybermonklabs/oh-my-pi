/**
 * The tree store interface (build plan D.11): one adapter per store kind behind an opaque `TreeStore` handle, and
 * the checks every adapter shares (the L1 capability rule, the revision rule). Every mutating adapter call is one
 * guarded commit: file under the gates of every directory it names, memory in one synchronous update, SQL in one
 * transaction, Redis in one script.
 */
import { createHash, randomBytes } from "node:crypto";
import { isRefusal, type NsRefusal, type Unknown } from "../errors";
import type { ByteProof } from "../proof";
import type { RedisTreeBackend } from "../../redis-session-storage";
import type { SqlTreeBackend } from "../../sql-session-storage";
import type {
	CapabilityState,
	MutationReceipt,
	ProducerCapability,
	ProducerRecord,
	RetainedRef,
	ScopeChainEntry,
	StoreNamespace,
	TreeRecord,
	TreeStore,
} from "./types";

/** A keyed session store's tree ledger backend (`SessionStorageBackend.journalNs()`). */
export type KeyedTreeBackend = SqlTreeBackend | RedisTreeBackend;

/**
 * What `IndexedSessionStorage.journalNsBackend()` hands a keyed adapter: the backend's tree ledger, the store's local
 * index (synchronous; a candidate list for scope chains, never authority) and the backend's own bodies and keys.
 */
export interface KeyedJournalNs {
	readonly tree: KeyedTreeBackend;
	/** Whether the local index holds `key`; "unknown" when it has not loaded it. */
	presence(key: string): "present" | "absent" | "unknown";
	/** The stored body at `key`, read from the backend; undefined when the backend holds none. */
	readStored(key: string): Promise<string | undefined>;
	/** The keys the backend holds under each of `dirs` (any depth) and among `paths`. */
	listStored(scope: { readonly dirs: readonly string[]; readonly paths: readonly string[] }): Promise<string[]>;
	/**
	 * Run `work`, a mutation commit on `key` as the backend's own script, in `key`'s write order after every write
	 * queued on it, with a new mtime; when it reports the size it committed, the local index takes it.
	 */
	commit<T>(
		key: string,
		work: (mtimeMs: number) => Promise<{ readonly result: T; readonly size?: number }>,
	): Promise<T>;
}

/** The keyed incarnation of a body: its exact key and its first stored record (the header), digested. */
export function keyedIncarnation(key: string, text: string): string {
	const end = text.indexOf("\n");
	const header = end < 0 ? text : text.slice(0, end + 1);
	return createHash("sha256").update(key).update("\0").update(header).digest("hex").slice(0, 32);
}

/**
 * A keyed store's scope chain of `key`, innermost first: each root key `<stem>.jsonl` whose stem plus "/" starts
 * `key` and that the local index holds or that `seen` (the roots this client read a record of, with their tree IDs)
 * names. A candidate the local index has not loaded makes the chain unknown: an unloaded root is never read as
 * absent, so a managed child is never classified standalone by omission.
 */
export function keyedChain(
	ns: KeyedJournalNs,
	seen: ReadonlyMap<string, string>,
	key: string,
): ScopeChainEntry[] | Unknown {
	const chain: ScopeChainEntry[] = [];
	for (let index = key.length - 1; index > 0; index--) {
		if (key[index] !== "/") continue;
		const rootKey = `${key.slice(0, index)}.jsonl`;
		const treeId = seen.get(rootKey);
		const presence = ns.presence(rootKey);
		if (presence === "unknown" && treeId === undefined) {
			return unknown(`the local index has not loaded ${rootKey}`, key);
		}
		if (presence === "absent" && treeId === undefined) continue;
		chain.push(treeId ? { rootKey, treeId } : { rootKey });
	}
	return chain;
}

/** A keyed store's members under `request`, each live journal with the session ID its header names. */
export async function keyedMembers(
	ns: KeyedJournalNs,
	request: {
		readonly prefixes: readonly string[];
		readonly exactKeys: readonly string[];
		readonly dirs: readonly string[];
	},
): Promise<MemberListing> {
	// The store reads a key prefix by its range: a directory and its separator, or a file-name prefix in one.
	const prefixes = [...request.prefixes, ...request.dirs.map(dir => (dir.endsWith("/") ? dir : `${dir}/`))];
	const keys = await ns.listStored({ dirs: prefixes, paths: request.exactKeys });
	const members: MemberListing["members"][number][] = [];
	const unreadable: string[] = [];
	for (const key of [...new Set(keys)].sort()) {
		const listed = request.exactKeys.includes(key) || prefixes.some(prefix => key.startsWith(prefix));
		if (!listed) continue;
		if (key.endsWith(".jsonl.gz")) {
			members.push({ key, form: "archive" });
		} else if (key.endsWith(".jsonl")) {
			const text = await ns.readStored(key);
			if (text === undefined) {
				unreadable.push(key);
				continue;
			}
			const sessionId = sessionIdOfText(text);
			members.push({ key, form: "live", ...(sessionId ? { sessionId } : {}) });
		}
	}
	return { members, unreadable };
}

/** The session ID a journal's first line names, if it is a session header. */
export function sessionIdOfText(text: string): string | undefined {
	for (const line of text.split("\n", 2)) {
		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "object" && value !== null && "type" in value && value.type === "session") {
				return "id" in value && typeof value.id === "string" ? value.id : undefined;
			}
		} catch {
			// not this line
		}
	}
	return undefined;
}

/** How often a discovery or a lost revision race is retried before the answer is `busy` (D.6, Redis). */
export const TREE_REPEATS = 3;

/** The incarnation an adapter names for a key that holds no journal (a root not yet published has its own). */
export const UNBOUND = "unbound";

/** Which tree a record is: its ID and the incarnation of the root journal it is bound to (design I). */
export interface TreeIdentity {
	readonly treeId: string;
	readonly incarnation: string;
}

export function identityOf(record: TreeRecord): TreeIdentity {
	return { treeId: record.treeId, incarnation: record.root.incarnation };
}

/**
 * A record a commit expects at `rootKey`: `expected` 0 means absent. A record at the right revision is still another
 * tree when the root key was reused (design I), so a commit also compares `expectedTree`: the tree the write was read
 * from. A write that names none and keeps its record's tree compares the tree its next record names.
 */
export interface TreeCheck {
	readonly rootKey: string;
	readonly expected: number;
	readonly expectedTree?: TreeIdentity;
}

/** One compare-and-replace of a tree record; `next` null deletes the record. */
export interface TreeWrite extends TreeCheck {
	readonly next: TreeRecord | null;
}

/** The tree a write or check must find at its key, when it finds a record there. */
export function expectedTreeOf(check: TreeCheck & { readonly next?: TreeRecord | null }): TreeIdentity | undefined {
	if (check.expected === 0) return undefined;
	if (check.expectedTree) return check.expectedTree;
	return check.next ? identityOf(check.next) : undefined;
}

/** The refusal of one write or check against the record its commit read under its own guard, if it lost. */
export function casRefusal(
	check: TreeCheck & { readonly next?: TreeRecord | null },
	stored: TreeRecord | undefined,
): NsRefusal | undefined {
	const found = revisionOf(stored);
	if (found !== check.expected) return staleRevision(check.rootKey, check.expected, found);
	const tree = expectedTreeOf(check);
	if (tree && stored && (stored.treeId !== tree.treeId || stored.root.incarnation !== tree.incarnation)) {
		return staleTree(check.rootKey, tree, identityOf(stored));
	}
	return undefined;
}

/**
 * The expectation as a script compares it (Redis): `<revision>`, or `<revision>\n<tree ID>\n<root incarnation>` when
 * the commit expects a tree.
 */
export function treeStamp(check: TreeCheck & { readonly next?: TreeRecord | null }): string {
	const tree = expectedTreeOf(check);
	return tree ? `${check.expected}\n${tree.treeId}\n${tree.incarnation}` : String(check.expected);
}

/** The refusal a script's stale answer stands for: its expected and found stamps (see {@link treeStamp}). */
export function staleStamps(rootKey: string, expected: string, found: string): NsRefusal {
	const [want = "0", wantTree, wantIncarnation] = expected.split("\n");
	const [got = "0", gotTree, gotIncarnation] = found.split("\n");
	if (wantTree === undefined || gotTree === undefined || Number(want) !== Number(got)) {
		return staleRevision(rootKey, Number(want), Number(got));
	}
	return staleTree(
		rootKey,
		{ treeId: wantTree, incarnation: wantIncarnation ?? "" },
		{ treeId: gotTree, incarnation: gotIncarnation ?? "" },
	);
}

/** A capability state written into a child slot in the same commit as the tree records. */
export interface CapabilityWrite {
	readonly childKey: string;
	readonly next: CapabilityState;
}

/**
 * A child slot a cancellation proves unpublished inside its commit (L1.4): no journal at the key and no publication
 * the store recorded for the slot, a deleted one included (memory, SQL and Redis: a mutation receipt for the key;
 * file: the slot's record names an installation, a retirement or a pending first publication).
 */
export interface UnpublishedCheck {
	readonly childKey: string;
	readonly capabilityId: string;
}

/** The refusal of a commit whose cancellation proof failed: the slot holds or held a publication. */
export function publishedRefusal(childKey: string, why: string): NsRefusal {
	return { kind: "changed", path: childKey, reason: `published: ${why}; the cancellation is not proven` };
}

/** One guarded commit across tree records and child capability states. */
export interface TreeChange {
	readonly operationId: string;
	readonly trees: readonly TreeWrite[];
	/** Records that must still be at `expected` (0: absent), as the tree they were read as, and are not written. */
	readonly checks?: readonly TreeCheck[];
	readonly capabilities?: readonly CapabilityWrite[];
	/** Child slots that must hold no publication when the commit applies. */
	readonly unpublished?: readonly UnpublishedCheck[];
}

/** The conflict a commit returns when the record at its key is another tree than the one it read (a reused root). */
export function staleTree(rootKey: string, expected: TreeIdentity, found: TreeIdentity): NsRefusal {
	return {
		kind: "changed",
		path: rootKey,
		reason:
			`stale-revision: the key holds tree ${found.treeId} (root incarnation ${found.incarnation}), ` +
			`not tree ${expected.treeId} (root incarnation ${expected.incarnation})`,
	};
}

/** The records a commit reads under its own guard, for a check that must be repeated inside it (L1). */
export interface TreeView {
	tree(rootKey: string): TreeRecord | undefined;
	capability(childKey: string): CapabilityState | undefined;
}

export interface StoredBody {
	readonly bytes: Uint8Array;
	readonly incarnation: string;
}

export interface MemberListing {
	readonly members: readonly {
		readonly key: string;
		readonly form: "live" | "archive";
		readonly sessionId?: string;
	}[];
	readonly unreadable: readonly string[];
}

export interface ReceiptState {
	readonly settled?: MutationReceipt;
	readonly pending?: string;
}

/** A body commit with its L1 check (a managed child) and an optional tree write, all in one guarded commit. */
export interface MutationInput {
	readonly key: string;
	readonly bytes: Uint8Array;
	/** "create": the key must be absent (a first publication); "append": append, creating the key when absent. */
	readonly mode: "append" | "create";
	/** The enclosing scopes of the key; empty for a standalone key. */
	readonly chain: readonly ScopeChainEntry[];
	readonly capability?: ProducerCapability;
	/** A tree write committed with the body (a placement paying its obligation). */
	readonly tree?: TreeWrite;
}

/**
 * C1.1: the reason a store refuses a retention whose reservation was no longer live where the store keeps it. The
 * in-process signal (`captureHeld`) only speaks after a renewal observed the loss, so the proof that matters is the
 * store's own, read in the step that writes the retention.
 */
export const CAPTURE_RESERVATION_LOST = "the capture reservation was not live when the frontier was retained";

/** C1.1: the reason a store refuses a retention whose source no longer held bytes when the retention was written. */
export const CAPTURE_SOURCE_GONE = "the captured source was gone when the frontier was retained";

/** The refusal a store returns for a capture that no longer protected its source (`CAPTURE_*` above). */
export function captureUnprotected(originKey: string, reason: string): NsRefusal {
	return { kind: "changed", path: originKey, reason };
}

export interface TreeAdapter {
	readonly namespace: StoreNamespace;
	/** The exact key the store compares: keyed stores keep the spelling; file follows the physical route. */
	canonicalKey(key: string): string | NsRefusal;
	/** The authoritative record, after any pending intent that names it is resolved. */
	readTree(rootKey: string): Promise<TreeRecord | undefined | NsRefusal | Unknown>;
	commit(change: TreeChange): Promise<"committed" | NsRefusal | Unknown>;
	/**
	 * The enclosing scopes of `key`, innermost first; empty for a standalone key. Synchronous: file reads the physical
	 * layout, memory its map, keyed stores their synchronous local key index (a candidate list, never authority).
	 */
	chainOf(key: string): readonly ScopeChainEntry[] | NsRefusal | Unknown;
	/** The incarnation of the journal at `key` a new record names (a root not yet published has its own). */
	incarnationOf(key: string): Promise<string | NsRefusal | Unknown>;
	readCapability(childKey: string): Promise<CapabilityState | undefined | NsRefusal | Unknown>;
	readBody(key: string): Promise<StoredBody | undefined | NsRefusal | Unknown>;
	listMembers(request: {
		readonly prefixes: readonly string[];
		readonly exactKeys: readonly string[];
		readonly dirs: readonly string[];
	}): Promise<MemberListing | NsRefusal | Unknown>;
	/**
	 * Write the retained object. With `capture`, the store proves in the same step that writes it (SQL: the
	 * transaction; Redis: the script; file: under the scope's gate; memory: the process) that the named reservation
	 * is still live on the store's own clock and that the source still holds a body. When either is gone it writes
	 * nothing and refuses with {@link CAPTURE_RESERVATION_LOST} or {@link CAPTURE_SOURCE_GONE}: the bytes were
	 * unprotected, so the caller captures the source again rather than acknowledging a frontier for them.
	 */
	putRetained(input: {
		readonly originKey: string;
		readonly incarnation: string;
		readonly recordBoundary: number;
		readonly bytes: Uint8Array;
		readonly proof: ByteProof;
		readonly capture?: { readonly token: string };
	}): Promise<RetainedRef | NsRefusal | Unknown>;
	/** The retained bytes; their proof must still be the reference's. */
	readRetained(ref: RetainedRef): Promise<Uint8Array | NsRefusal | Unknown>;
	/** Add `holder` to the object's references; the object must exist, sealed, with the reference's proof. */
	addRef(ref: RetainedRef, holder: string): Promise<"added" | NsRefusal | Unknown>;
	removeRef(ref: RetainedRef, holder: string): Promise<"removed" | NsRefusal | Unknown>;
	/** Remove an object no reference names; a referenced object refuses. */
	retireRetained(ref: RetainedRef): Promise<"retired" | NsRefusal | Unknown>;
	commitMutation(input: MutationInput): Promise<MutationReceipt | NsRefusal | Unknown>;
	readReceipt(key: string): Promise<ReceiptState | undefined | NsRefusal | Unknown>;
	/**
	 * C1.1: a capture reservation of `key` in `version`, as durable as the store (file: a receipt file; SQL: a row of
	 * `<t>_capt`; Redis: a field of the generation hash; memory: the process). Its token releases it. Every operation
	 * of the store that ends the source's bytes (delete, rename, rewrite, title edit, and on file the module's
	 * retirement) checks it in the same step as its change and refuses while it is live; a reservation whose owner is
	 * gone (by the store's liveness signal) is not. The file store shows under the family's gate that the source holds
	 * the version before it records one (`captureChecksSource`); on the others `reserveCapture` checks it after.
	 */
	reserveCapture(source: {
		readonly key: string;
		readonly incarnation: string;
		readonly version: ByteProof;
	}): Promise<string | NsRefusal | Unknown>;
	releaseCapture(token: string): Promise<void>;
	/**
	 * C1.1: false once the store's own renewal of `token` found the reservation gone, which ends the capture;
	 * undefined on a store that cannot say, which holds its reservations while this process lives.
	 */
	captureHeld?(token: string): boolean | undefined;
	/** Set when `reserveCapture` itself shows that the source holds the version (file, under the family's gate). */
	readonly captureChecksSource?: boolean;
}

const adapters = new WeakMap<TreeStore, TreeAdapter>();

/** A new opaque handle on `adapter`. */
export function storeOf(adapter: TreeAdapter): TreeStore {
	const store: TreeStore = Object.freeze({ namespace: adapter.namespace });
	adapters.set(store, adapter);
	return store;
}

/** The adapter behind a handle; a handle the module did not issue is unsupported. */
export function adapterOf(store: TreeStore): TreeAdapter | NsRefusal {
	return adapters.get(store) ?? { kind: "unsupported", path: "", reason: "the tree store handle is not the module's" };
}

/** Tests only: a fault an adapter reports for one read or write instead of doing it (a failed store call). */
export interface TreeStoreFault {
	read?(namespace: StoreNamespace, what: string): boolean;
	write?(namespace: StoreNamespace, what: string): boolean;
}

let fault: TreeStoreFault = {};

export function treeStoreFault(): TreeStoreFault {
	return fault;
}

/** Tests only: replace the store fault seam; `undefined` removes it. */
export function __setTreeStoreFaultForTests(next: TreeStoreFault | undefined): void {
	fault = next ?? {};
}

export function newTreeId(): string {
	return randomBytes(16).toString("hex");
}

export function unknown(reason: string, scope?: string): Unknown {
	return scope === undefined ? { kind: "unknown", reason } : { kind: "unknown", reason, scope };
}

export function isUnknown(value: unknown): value is Unknown {
	return typeof value === "object" && value !== null && "kind" in value && value.kind === "unknown";
}

export function isProblem(value: unknown): value is NsRefusal | Unknown {
	return isRefusal(value) || isUnknown(value);
}

/** The conflict a commit returns when a record moved since it was read. */
export function staleRevision(rootKey: string, expected: number, found: number): NsRefusal {
	return {
		kind: "changed",
		path: rootKey,
		reason: `stale-revision: the tree record is at revision ${found}, not ${expected}`,
	};
}

/** The revision a commit compares: 0 for an absent record. */
export function revisionOf(record: TreeRecord | undefined): number {
	return record?.revision ?? 0;
}

/** The epoch admission currently opens: the last epoch of the current root key. */
export function currentEpoch(record: TreeRecord): { readonly epoch: number; readonly state: "open" | "sealed" } {
	const epochs = record.epochs.filter(entry => entry.rootKey === record.root.key);
	const last = epochs[epochs.length - 1] ?? record.epochs[record.epochs.length - 1];
	return last ? { epoch: last.epoch, state: last.state } : { epoch: 0, state: "sealed" };
}

export function epochState(record: TreeRecord, epoch: number): "open" | "sealed" | undefined {
	return record.epochs.find(entry => entry.epoch === epoch)?.state;
}

/** A fresh record for `rootKey`: one open epoch, no debt. */
export function freshRecord(rootKey: string, incarnation: string, treeId = newTreeId()): TreeRecord {
	return {
		format: "omp-tree/1",
		treeId,
		revision: 1,
		root: { key: rootKey, incarnation, bindingRevision: 1 },
		redirects: [],
		legacy: { state: "none", causes: [] },
		epochs: [{ epoch: 1, state: "open", rootKey }],
		scopes: [],
		producers: [],
		obligations: [],
		operations: [],
	};
}

/** `record` changed by `patch`, at the next revision. */
export function nextRecord(record: TreeRecord, patch: Partial<Omit<TreeRecord, "format" | "revision">>): TreeRecord {
	return { ...record, ...patch, revision: record.revision + 1 };
}

const LIVE_PRODUCER: Record<string, true> = { admitted: true, rebinding: true, rebound: true };

/** A producer entry that still holds or prepares a capability. */
export function isLiveProducer(producer: ProducerRecord): boolean {
	return Object.hasOwn(LIVE_PRODUCER, producer.state);
}

type AdmissionReason = Extract<NsRefusal, { readonly kind: "not-admitted" }>["reason"];

export function notAdmitted(path: string, reason: AdmissionReason): NsRefusal {
	return { kind: "not-admitted", path, reason };
}

/** The records of a chain as one commit reads them, innermost first. */
export interface ChainRecord {
	readonly rootKey: string;
	readonly record: TreeRecord | undefined;
}

/**
 * The L1 rule (D.6 "The capability is a value, never proof by itself"), on records read inside the commit that
 * publishes, binds or writes: the capability's scopes name the chain's roots and trees in order, and every scope's
 * record holds a live producer entry with this producer and capability for this exact child key in an open epoch.
 * A capability whose scopes share no root or tree with the chain belongs to another tree (`other-scope`); one that
 * shares some but not all moved with its chain (`changed`). A `rebinding` entry admits only the publication of the
 * move that prepared it (`rebindOperationId`).
 */
export function capabilityRefusal(
	path: string,
	childKey: string,
	chain: readonly ChainRecord[],
	capability: ProducerCapability | undefined,
	options: { readonly rebindOperationId?: string } = {},
): NsRefusal | undefined {
	if (chain.length === 0) return undefined;
	if (!capability) return notAdmitted(path, "missing");
	const scopes = capability.scopes;
	const matches =
		scopes.length === chain.length &&
		scopes.every(
			(scope, index) => scope.rootKey === chain[index]!.rootKey && scope.treeId === chain[index]!.record?.treeId,
		);
	if (!matches) {
		const treeIds = new Set(chain.flatMap(entry => (entry.record ? [entry.record.treeId] : [])));
		const rootKeys = new Set(chain.map(entry => entry.rootKey));
		const related = scopes.some(scope => treeIds.has(scope.treeId) || rootKeys.has(scope.rootKey));
		if (related) return { kind: "changed", path, reason: "the scope chain changed since the admission" };
		return notAdmitted(path, chain.some(entry => entry.record === undefined) ? "missing" : "other-scope");
	}
	if (capability.childKey !== childKey) return notAdmitted(path, "other-slot");
	for (const { record } of chain) {
		const entry = record!.producers.find(
			producer =>
				producer.producerId === capability.producerId &&
				producer.capabilityId === capability.capabilityId &&
				producer.childKey === childKey,
		);
		if (!entry) return notAdmitted(path, "missing");
		switch (entry.state) {
			case "revoked":
			case "cancelled":
				return notAdmitted(path, "revoked");
			case "settled":
				return notAdmitted(path, "settled");
			case "rebinding":
				if (options.rebindOperationId === undefined || entry.operationId !== options.rebindOperationId) {
					return notAdmitted(path, "prepared");
				}
				break;
			default:
				break;
		}
		if (epochState(record!, entry.epoch) !== "open") return notAdmitted(path, "sealed-epoch");
	}
	return undefined;
}

const CAPABILITY_STATES: Record<CapabilityState["state"], true> = {
	admitted: true,
	rebinding: true,
	rebound: true,
	settled: true,
	cancelled: true,
	revoked: true,
	"sealed-epoch": true,
};

export function isCapabilityState(value: unknown): value is CapabilityState {
	if (typeof value !== "object" || value === null) return false;
	if (!("producerId" in value) || !("capabilityId" in value) || !("state" in value)) return false;
	if (typeof value.producerId !== "string" || typeof value.capabilityId !== "string") return false;
	if (typeof value.state !== "string" || !Object.hasOwn(CAPABILITY_STATES, value.state)) return false;
	return !("operationId" in value) || value.operationId === undefined || typeof value.operationId === "string";
}

/** The refusal a child slot's own capability state gives a write (the append path's L1.4 check). */
export function capabilityStateRefusal(path: string, state: CapabilityState | undefined): NsRefusal | undefined {
	switch (state?.state) {
		case undefined:
		case "admitted":
		case "rebound":
			return undefined;
		case "rebinding":
			return notAdmitted(path, "prepared");
		case "settled":
			return notAdmitted(path, "settled");
		case "sealed-epoch":
			return notAdmitted(path, "sealed-epoch");
		default:
			return notAdmitted(path, "revoked");
	}
}

/** The capability a set of chain records holds for `producerId` at `childKey`, if every scope holds it live. */
export function capabilityFromRecords(
	childKey: string,
	chain: readonly ChainRecord[],
	producerId: string,
): ProducerCapability | undefined {
	let capabilityId: string | undefined;
	const scopes = [];
	for (const { rootKey, record } of chain) {
		if (!record) return undefined;
		const entry = record.producers.find(
			producer => producer.producerId === producerId && producer.childKey === childKey && isLiveProducer(producer),
		);
		if (!entry || (capabilityId !== undefined && entry.capabilityId !== capabilityId)) return undefined;
		capabilityId = entry.capabilityId;
		scopes.push({ treeId: record.treeId, rootKey, epoch: entry.epoch, revision: record.revision });
	}
	if (capabilityId === undefined) return undefined;
	return { __brand: "ProducerCapability", producerId, capabilityId, childKey, scopes };
}

/** Byte offset just past the last complete record (newline-terminated line) of `bytes`. */
export function recordBoundaryOf(bytes: Uint8Array): number {
	const last = bytes.lastIndexOf(0x0a);
	return last < 0 ? 0 : last + 1;
}
