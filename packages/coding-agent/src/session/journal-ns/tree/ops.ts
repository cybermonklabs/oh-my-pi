/**
 * The tree ledger's operations (design Part 2 L, L1, L4, C, C1, E; build plan D.11), over any adapter. Every
 * mutating operation is one guarded adapter commit that compares the tree revision it read; an operation that takes
 * a binding compares the binding's revision (a cached binding is a hint), and one that takes a store re-reads and
 * retries a lost race at most `TREE_REPEATS` times, then answers `busy`.
 */
import { IndexedSessionStorage } from "../../indexed-session-storage";
import { FileSessionStorage, MemorySessionStorage, type SessionStorage } from "../../session-storage";
import type { RetireRecord } from "../decision-record";
import { describeRefusal, isRefusal, JournalNsUsageError, type NsRefusal, type Unknown } from "../errors";
import type { FamilyRef } from "../gates";
import { journalNsHooks } from "../hooks";
import { type ByteProof, proofOfBytes, sameProof } from "../proof";
import { appendOwned, type WriterBinding } from "../writer";
import { captureReservationsOf, classifyFamily, fileTreeStore } from "./file-store";
import { memoryTreeStore } from "./memory-store";
import { redisTreeStore } from "./redis-store";
import { sqlTreeStore } from "./sql-store";
import {
	adapterOf,
	type ChainRecord,
	capabilityFromRecords,
	capabilityRefusal,
	currentEpoch,
	freshRecord,
	identityOf,
	isLiveProducer,
	isProblem,
	isUnknown,
	newTreeId,
	notAdmitted,
	recordBoundaryOf,
	revisionOf,
	TREE_REPEATS,
	type TreeAdapter,
	type TreeWrite,
	UNBOUND,
	unknown,
} from "./store";
import type {
	CapabilityState,
	CaptureReservation,
	CoverageResult,
	LegacyCause,
	MutationReceipt,
	Obligation,
	PaymentReceipt,
	ProducerCapability,
	ProducerRecord,
	RetainedRef,
	ScopeCertificate,
	SlotScope,
	SourceScope,
	TreeBinding,
	TreeOperationKind,
	TreeRecord,
	TreeSpend,
	TreeStore,
} from "./types";

type ManagedChild = Extract<SlotScope, { readonly kind: "managed-child" }>;

/** The store each capability and capture the module issued belongs to: a value alone names no store. */
const issuedStores = new WeakMap<object, TreeStore>();

function issued<T extends object>(value: T, store: TreeStore): T {
	issuedStores.set(value, store);
	return value;
}

function storeOfIssued(value: object, what: string): TreeStore {
	const store = issuedStores.get(value);
	if (!store) throw new JournalNsUsageError(`${what} was not issued by this module`);
	return store;
}

function adapterFor(store: TreeStore): TreeAdapter {
	const adapter = adapterOf(store);
	if (isRefusal(adapter)) throw new JournalNsUsageError("the tree store handle is not the module's");
	return adapter;
}

/** A refusal as `unknown`: its kind, path, reason and an I/O error's code and message stay in the reason. */
function asUnknown(refusal: NsRefusal, scope?: string): Unknown {
	return unknown(describeRefusal(refusal), scope ?? ("path" in refusal ? refusal.path : refusal.dir));
}

function isStale(value: unknown): boolean {
	return isRefusal(value) && value.kind === "changed" && value.reason.startsWith("stale-revision");
}

function busy(path: string): NsRefusal {
	return { kind: "busy", path };
}

function changed(path: string, reason: string): NsRefusal {
	return { kind: "changed", path, reason };
}

/** The holder name a tree's reference to a retained object carries. */
function holderOf(treeId: string, role: "obligation" | "producer", id: string): string {
	return `${treeId}/${role}/${id}`;
}

/** The session store's tree ledger: file storage, a memory store's backing map, or a keyed backend's namespace. */
export function treeStoreFor(storage: SessionStorage): TreeStore | NsRefusal {
	if (storage instanceof FileSessionStorage) return fileTreeStore();
	if (storage instanceof MemorySessionStorage) return memoryTreeStore(storage.journalNsMap());
	const keyed = storage instanceof IndexedSessionStorage ? storage.journalNsBackend() : undefined;
	if (keyed) return keyed.tree.kind === "sql" ? sqlTreeStore(keyed, keyed.tree) : redisTreeStore(keyed, keyed.tree);
	return { kind: "unsupported", path: "", reason: "this session store has no tree ledger adapter" };
}

/**
 * D.6: a managed child or a standalone slot, from the physical route (file) or the exact key spelling (keyed). A
 * managed child under a root with no tree record is still a managed child (its chain entry has no tree ID).
 */
export function classifySlotScope(
	target: FamilyRef | { readonly store: TreeStore; readonly key: string },
): SlotScope | NsRefusal | Unknown {
	if ("__brand" in target && target.__brand === "FamilyRef") {
		const classified = classifyFamily(target);
		if (isProblem(classified) || classified.kind === "standalone") return classified;
		return { kind: "managed-child", childKey: classified.childKey, store: fileTreeStore(), chain: classified.chain };
	}
	const { store, key } = target as { readonly store: TreeStore; readonly key: string };
	const adapter = adapterFor(store);
	const childKey = adapter.canonicalKey(key);
	if (isRefusal(childKey)) return childKey;
	const chain = adapter.chainOf(childKey);
	if (isProblem(chain)) return chain;
	return chain.length === 0 ? { kind: "standalone" } : { kind: "managed-child", childKey, store, chain };
}

/**
 * What a tree still owes (E): the debt that keeps a spend from `exact` and an earlier tree's record from being
 * replaced at a reused root key. Payments are not re-verified here.
 */
function debtOf(rootKey: string, record: TreeRecord): string[] {
	const debt: string[] = [];
	if (record.legacy.state !== "none") debt.push(`${rootKey}: legacy-unknown`);
	for (const scope of record.scopes) {
		if (scope.state !== "sealed") debt.push(`scope ${scope.scopeId}: ${scope.state}`);
	}
	for (const producer of record.producers) {
		if (isLiveProducer(producer))
			debt.push(`${producer.childKey}: producer ${producer.producerId} ${producer.state}`);
	}
	for (const ob of record.obligations) {
		if (ob.status !== "paid" || !ob.frontier) debt.push(`${ob.sourceKey}: obligation ${ob.status}`);
	}
	return debt;
}

/**
 * The record at a root key and the incarnation of the journal there now. A record bound to another incarnation than a
 * journal the key holds is an earlier tree's: the key was reused (design I), and the new journal is not that tree.
 */
async function rootState(
	adapter: TreeAdapter,
	rootKey: string,
): Promise<{ record: TreeRecord | undefined; incarnation: string; earlier: boolean } | NsRefusal | Unknown> {
	const record = await adapter.readTree(rootKey);
	if (isProblem(record)) return record;
	const incarnation = await adapter.incarnationOf(rootKey);
	if (isProblem(incarnation)) return incarnation;
	const earlier = record !== undefined && incarnation !== UNBOUND && incarnation !== record.root.incarnation;
	return { record, incarnation, earlier };
}

function earlierOwes(rootKey: string, record: TreeRecord, debt: readonly string[]): string {
	return `the key holds a new journal, and the earlier tree ${record.treeId} at ${rootKey} still owes ${debt.join("; ")}`;
}

/** The same record a binding read: its revision, and the same tree (ID and root incarnation). */
function sameTree(found: TreeRecord | undefined, read: TreeRecord): boolean {
	return (
		found !== undefined &&
		found.revision === read.revision &&
		found.treeId === read.treeId &&
		found.root.incarnation === read.root.incarnation
	);
}

/**
 * The current tree of a root key. An earlier tree's record at a reused key is no binding of the new journal: with no
 * debt the key has no record, and with debt the answer is unknown, so the new owner neither inherits nor discharges it.
 */
export async function resolveTreeBinding(
	store: TreeStore,
	rootKey: string,
): Promise<TreeBinding | { kind: "no-record" } | Unknown> {
	const adapter = adapterFor(store);
	const key = adapter.canonicalKey(rootKey);
	if (isRefusal(key)) return asUnknown(key, rootKey);
	const state = await rootState(adapter, key);
	if (isRefusal(state)) return asUnknown(state, key);
	if (isUnknown(state)) return state;
	const { record } = state;
	if (!record) return { kind: "no-record" };
	if (state.earlier) {
		const debt = debtOf(key, record);
		return debt.length === 0 ? { kind: "no-record" } : unknown(earlierOwes(key, record, debt), key);
	}
	return { store, rootKey: key, record };
}

/** Commit `next` over the binding's record: the binding's revision is the expectation. */
async function commitBinding(binding: TreeBinding, next: TreeRecord): Promise<TreeBinding | NsRefusal | Unknown> {
	const result = await adapterFor(binding.store).commit({
		operationId: newTreeId(),
		trees: [{ rootKey: binding.rootKey, expected: binding.record.revision, next }],
	});
	return result === "committed" ? { store: binding.store, rootKey: binding.rootKey, record: next } : result;
}

/**
 * A certificate of the requested scope at the binding's revision: the record is read before and after the listing,
 * and both reads must name the binding's revision (no mixed generation). A failed listing is `unknown`, never empty.
 */
export async function readTreeScope(
	binding: TreeBinding,
	request: { prefixes?: readonly string[]; exactKeys?: readonly string[]; dirs?: readonly string[] },
): Promise<ScopeCertificate | Unknown> {
	const adapter = adapterFor(binding.store);
	const before = await adapter.readTree(binding.rootKey);
	if (isProblem(before)) return isRefusal(before) ? asUnknown(before, binding.rootKey) : before;
	if (!sameTree(before, binding.record)) {
		return unknown("the tree record moved since the binding was read", binding.rootKey);
	}
	const listing = await adapter.listMembers({
		prefixes: request.prefixes ?? [],
		exactKeys: request.exactKeys ?? [],
		dirs: request.dirs ?? [],
	});
	if (isProblem(listing)) return isRefusal(listing) ? asUnknown(listing, binding.rootKey) : listing;
	const after = await adapter.readTree(binding.rootKey);
	if (isProblem(after)) return isRefusal(after) ? asUnknown(after, binding.rootKey) : after;
	if (!sameTree(after, binding.record)) {
		return unknown("the tree record moved during the listing", binding.rootKey);
	}
	return {
		kind: "certified",
		treeRevision: binding.record.revision,
		members: listing.members,
		unreadable: listing.unreadable,
	};
}

/**
 * L: persist the operation's intent, its source scopes and any legacy evidence before anything publishes. A record
 * is created for a root that has none, and replaces an earlier tree's record with no debt at a reused root key (an
 * earlier tree that still owes refuses). A failed write refuses, and nothing may publish on its strength (L5).
 */
export async function beginTreeOperation(
	store: TreeStore,
	input: {
		rootKey: string;
		rootIncarnation: string;
		operationId: string;
		kind: TreeOperationKind;
		scopes: readonly SourceScope["source"][];
		legacy?: readonly LegacyCause[];
	},
): Promise<TreeBinding | NsRefusal | Unknown> {
	const adapter = adapterFor(store);
	const rootKey = adapter.canonicalKey(input.rootKey);
	if (isRefusal(rootKey)) return rootKey;
	for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
		const state = await rootState(adapter, rootKey);
		if (isProblem(state)) return state;
		const earlier = state.earlier ? state.record : undefined;
		const current = earlier ? undefined : state.record;
		if (earlier) {
			const debt = debtOf(rootKey, earlier);
			if (debt.length > 0) return changed(rootKey, earlierOwes(rootKey, earlier, debt));
			if (input.rootIncarnation !== state.incarnation) {
				return changed(rootKey, "the root's incarnation is not the journal the key holds");
			}
		}
		if (current && current.root.incarnation !== input.rootIncarnation) {
			return changed(rootKey, "the root's incarnation is not the one the tree names");
		}
		if (current?.operations.some(operation => operation.operationId === input.operationId)) {
			return { store, rootKey, record: current };
		}
		const base = current ?? freshRecord(rootKey, input.rootIncarnation);
		const epoch = currentEpoch(base).epoch;
		const scopes: SourceScope[] = input.scopes.map(source => ({
			scopeId: newTreeId(),
			source,
			operationId: input.operationId,
			epoch,
			state: "open" as const,
		}));
		const causes = [...base.legacy.causes, ...(input.legacy ?? [])];
		const next: TreeRecord = {
			...base,
			revision: revisionOf(current ?? earlier) + 1,
			legacy: causes.length > 0 ? { state: "legacy-unknown", causes } : base.legacy,
			scopes: [...base.scopes, ...scopes],
			operations: [...base.operations, { operationId: input.operationId, kind: input.kind, state: "pending" }],
		};
		// Over an earlier tree's record the write expects that tree, not the new one it writes.
		const write: TreeWrite = earlier
			? { rootKey, expected: earlier.revision, expectedTree: identityOf(earlier), next }
			: { rootKey, expected: revisionOf(current), next };
		const result = await adapter.commit({ operationId: input.operationId, trees: [write] });
		if (result === "committed") return { store, rootKey, record: next };
		if (!isStale(result)) return result;
	}
	return busy(rootKey);
}

/** The records of `rootKeys` as the store holds them now; the first problem stops the read. */
async function readChain(
	adapter: TreeAdapter,
	rootKeys: readonly string[],
): Promise<ChainRecord[] | NsRefusal | Unknown> {
	const records: ChainRecord[] = [];
	for (const rootKey of rootKeys) {
		const record = await adapter.readTree(rootKey);
		if (isProblem(record)) return record;
		records.push({ rootKey, record });
	}
	return records;
}

function producerOf(record: TreeRecord | undefined, capability: ProducerCapability): ProducerRecord | undefined {
	return record?.producers.find(
		producer =>
			producer.producerId === capability.producerId &&
			producer.capabilityId === capability.capabilityId &&
			producer.childKey === capability.childKey,
	);
}

/**
 * L1.1: admit `req.producerId` into every scope of the child's chain in one guarded commit, creating a record for a
 * chain root that has none (or holds an earlier tree's record with no debt; one with debt refuses). The same producer
 * ID recovers a lost acknowledgement; another ID for a slot with a live capability is `busy`; any sealed scope answers
 * `sealed` naming that root, with no capability.
 */
export async function admitProducer(
	scope: ManagedChild,
	req: { producerId: string },
): Promise<
	{ kind: "admitted"; capability: ProducerCapability } | { kind: "sealed"; rootKey: string } | NsRefusal | Unknown
> {
	const adapter = adapterFor(scope.store);
	const { childKey } = scope;
	const rootKeys = scope.chain.map(entry => entry.rootKey);
	for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
		const read = await readChain(adapter, rootKeys);
		if (isProblem(read)) return read;
		for (const [index, { record }] of read.entries()) {
			const declared = scope.chain[index]!.treeId;
			if (declared !== undefined && record?.treeId !== declared) {
				return changed(childKey, "the scope chain changed since the slot was classified");
			}
		}
		// A record bound to another journal than the one at its root key is an earlier tree's (design I).
		const earlier = new Map<string, TreeRecord>();
		const records: ChainRecord[] = [];
		for (const { rootKey, record } of read) {
			if (record) {
				const incarnation = await adapter.incarnationOf(rootKey);
				if (isProblem(incarnation)) return incarnation;
				if (incarnation !== UNBOUND && incarnation !== record.root.incarnation) {
					const debt = debtOf(rootKey, record);
					if (debt.length > 0) return changed(childKey, earlierOwes(rootKey, record, debt));
					earlier.set(rootKey, record);
					records.push({ rootKey, record: undefined });
					continue;
				}
			}
			records.push({ rootKey, record });
		}
		for (const { rootKey, record } of records) {
			if (record && currentEpoch(record).state === "sealed") return { kind: "sealed", rootKey };
		}
		const holders = records.flatMap(
			({ record }) =>
				record?.producers.filter(producer => producer.childKey === childKey && isLiveProducer(producer)) ?? [],
		);
		if (holders.some(producer => producer.producerId !== req.producerId)) return busy(childKey);
		if (holders.some(producer => producer.state === "rebinding")) return notAdmitted(childKey, "prepared");
		const recovered = capabilityFromRecords(childKey, records, req.producerId);
		if (recovered) return { kind: "admitted", capability: issued(recovered, scope.store) };
		const capabilityId = holders[0]?.capabilityId ?? newTreeId();
		const writes: TreeWrite[] = [];
		const nextRecords: ChainRecord[] = [];
		for (const { rootKey, record } of records) {
			let base = record;
			if (!base) {
				const incarnation = await adapter.incarnationOf(rootKey);
				if (isProblem(incarnation)) return incarnation;
				base = freshRecord(rootKey, incarnation);
			}
			const entry: ProducerRecord = {
				producerId: req.producerId,
				childKey,
				epoch: currentEpoch(base).epoch,
				capabilityId,
				chain: rootKeys,
				state: "admitted",
			};
			const kept = base.producers.filter(
				producer =>
					!(producer.childKey === childKey && producer.producerId === req.producerId && isLiveProducer(producer)),
			);
			const prior = earlier.get(rootKey);
			const next: TreeRecord = { ...base, revision: revisionOf(record ?? prior) + 1, producers: [...kept, entry] };
			writes.push(
				prior
					? { rootKey, expected: prior.revision, expectedTree: identityOf(prior), next }
					: { rootKey, expected: revisionOf(record), next },
			);
			nextRecords.push({ rootKey, record: next });
		}
		const result = await adapter.commit({
			operationId: newTreeId(),
			trees: writes,
			capabilities: [{ childKey, next: { producerId: req.producerId, capabilityId, state: "admitted" } }],
		});
		if (result === "committed") {
			const capability = capabilityFromRecords(childKey, nextRecords, req.producerId)!;
			return { kind: "admitted", capability: issued(capability, scope.store) };
		}
		if (!isStale(result)) return result;
	}
	return busy(childKey);
}

/** The records of every root in `chains`, each once, by root key. */
async function readRoots(
	adapter: TreeAdapter,
	chains: readonly (readonly string[])[],
): Promise<Map<string, TreeRecord | undefined> | NsRefusal | Unknown> {
	const keys = [...new Set(chains.flat())];
	const records = await readChain(adapter, keys);
	if (isProblem(records)) return records;
	return new Map(records.map(({ rootKey, record }) => [rootKey, record]));
}

function chainRecords(map: Map<string, TreeRecord | undefined>, rootKeys: readonly string[]): ChainRecord[] {
	return rootKeys.map(rootKey => ({ rootKey, record: map.get(rootKey) }));
}

/** The writes that turn `before` into `after` for every root whose record changed, each at the next revision. */
function rootWrites(before: Map<string, TreeRecord | undefined>, after: Map<string, TreeRecord>): TreeWrite[] {
	const writes: TreeWrite[] = [];
	for (const [rootKey, next] of after) {
		const previous = before.get(rootKey);
		writes.push({ rootKey, expected: revisionOf(previous), next: { ...next, revision: revisionOf(previous) + 1 } });
	}
	return writes;
}

interface RebindPlan {
	readonly to: ManagedChild;
	readonly state: "rebinding" | "rebound";
	readonly operationId?: string;
}

/** Old entries revoked (or kept, for a prepared rebind) and new entries added, across both chains in one commit. */
async function rebindCommit(
	capability: ProducerCapability,
	plan: RebindPlan,
	revokeSource: boolean,
): Promise<{ kind: "rebound"; capability: ProducerCapability } | NsRefusal | Unknown> {
	const store = storeOfIssued(capability, "the capability");
	const adapter = adapterFor(store);
	const oldKeys = capability.scopes.map(scope => scope.rootKey);
	const newKeys = plan.to.chain.map(entry => entry.rootKey);
	for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
		const before = await readRoots(adapter, [oldKeys, newKeys]);
		if (isProblem(before)) return before;
		const refusal = capabilityRefusal(
			capability.childKey,
			capability.childKey,
			chainRecords(before, oldKeys),
			capability,
		);
		if (refusal) return refusal;
		for (const rootKey of newKeys) {
			const record = before.get(rootKey);
			if (!record) return notAdmitted(plan.to.childKey, "missing");
			if (currentEpoch(record).state === "sealed") return notAdmitted(plan.to.childKey, "sealed-epoch");
			const holder = record.producers.find(
				producer =>
					producer.childKey === plan.to.childKey &&
					isLiveProducer(producer) &&
					producer.producerId !== capability.producerId,
			);
			if (holder) return busy(plan.to.childKey);
		}
		const capabilityId = newTreeId();
		const after = new Map<string, TreeRecord>();
		if (revokeSource) {
			for (const rootKey of oldKeys) {
				const record = before.get(rootKey)!;
				after.set(rootKey, {
					...record,
					producers: record.producers.map(producer =>
						producer === producerOf(record, capability) ? { ...producer, state: "revoked" as const } : producer,
					),
				});
			}
		}
		for (const rootKey of newKeys) {
			const record = after.get(rootKey) ?? before.get(rootKey)!;
			const entry: ProducerRecord = {
				producerId: capability.producerId,
				childKey: plan.to.childKey,
				epoch: currentEpoch(record).epoch,
				capabilityId,
				chain: newKeys,
				state: plan.state,
				...(plan.operationId ? { operationId: plan.operationId, fromChildKey: capability.childKey } : {}),
			};
			after.set(rootKey, { ...record, producers: [...record.producers, entry] });
		}
		const destination = { producerId: capability.producerId, capabilityId };
		const result = await adapter.commit({
			operationId: plan.operationId ?? newTreeId(),
			trees: rootWrites(before, after),
			capabilities: [
				...(revokeSource
					? [{ childKey: capability.childKey, next: { ...capabilityIds(capability), state: "revoked" as const } }]
					: []),
				{
					childKey: plan.to.childKey,
					next: {
						...destination,
						state: plan.state,
						...(plan.operationId ? { operationId: plan.operationId } : {}),
					},
				},
			],
		});
		if (result === "committed") {
			const committed = await readRoots(adapter, [newKeys]);
			if (isProblem(committed)) return committed;
			const next = capabilityOfState(
				plan.to.childKey,
				chainRecords(committed, newKeys),
				capability.producerId,
				capabilityId,
			);
			if (!next) return unknown("the rebound capability could not be read back", plan.to.childKey);
			return { kind: "rebound", capability: issued(next, store) };
		}
		if (!isStale(result)) return result;
	}
	return busy(capability.childKey);
}

function capabilityIds(capability: ProducerCapability): { producerId: string; capabilityId: string } {
	return { producerId: capability.producerId, capabilityId: capability.capabilityId };
}

/** The capability whose entries carry `capabilityId` in every record of the chain, whatever their live state. */
function capabilityOfState(
	childKey: string,
	chain: readonly ChainRecord[],
	producerId: string,
	capabilityId: string,
): ProducerCapability | undefined {
	const scopes = [];
	for (const { rootKey, record } of chain) {
		const entry = record?.producers.find(
			producer =>
				producer.producerId === producerId &&
				producer.capabilityId === capabilityId &&
				producer.childKey === childKey,
		);
		if (!record || !entry) return undefined;
		scopes.push({ treeId: record.treeId, rootKey, epoch: entry.epoch, revision: record.revision });
	}
	return { __brand: "ProducerCapability", producerId, capabilityId, childKey, scopes };
}

/**
 * Move a producer to another slot whose destination binding already exists, in every affected scope of both chains
 * in one commit; the old capability is revoked in that commit.
 */
export async function rebindProducer(
	capability: ProducerCapability,
	to: ManagedChild,
): Promise<{ kind: "rebound"; capability: ProducerCapability } | NsRefusal | Unknown> {
	const adapter = adapterFor(storeOfIssued(capability, "the capability"));
	const body = await adapter.readBody(to.childKey);
	if (isProblem(body)) return body;
	if (!body) return changed(to.childKey, "the destination has no binding to rebind to");
	return rebindCommit(capability, { to, state: "rebound" }, true);
}

/**
 * The preparation commit of a move's `rebindAtCommit` (D.6 "A rebinding entry"): a `rebinding` entry naming the move's
 * operation ID and the source child key in every destination scope, while the source entry stays `admitted`. Not
 * exported from `index.ts`.
 */
export async function prepareProducerRebind(
	capability: ProducerCapability,
	to: ManagedChild,
	operationId: string,
): Promise<{ kind: "rebound"; capability: ProducerCapability } | NsRefusal | Unknown> {
	return rebindCommit(capability, { to, state: "rebinding", operationId }, false);
}

/** The entries of `prepared` (a `rebinding` capability) and its source entries, changed together in one commit. */
async function settleRebind(
	prepared: ProducerCapability,
	operationId: string,
	activate: boolean,
): Promise<{ kind: "rebound"; capability: ProducerCapability } | { kind: "abandoned" } | NsRefusal | Unknown> {
	const store = storeOfIssued(prepared, "the prepared capability");
	const adapter = adapterFor(store);
	const newKeys = prepared.scopes.map(scope => scope.rootKey);
	for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
		const before = await readRoots(adapter, [newKeys]);
		if (isProblem(before)) return before;
		const entries = newKeys.map(rootKey => producerOf(before.get(rootKey), prepared));
		if (entries.some(found => !found)) return notAdmitted(prepared.childKey, "missing");
		if (activate && entries.every(found => found!.state === "rebound")) {
			return { kind: "rebound", capability: issued(prepared, store) };
		}
		if (entries.some(found => found!.state !== "rebinding" || found!.operationId !== operationId)) {
			return notAdmitted(prepared.childKey, "prepared");
		}
		const sourceKey = entries[0]!.fromChildKey!;
		const sourceChain = await sourceChainOf(adapter, prepared.producerId, sourceKey, newKeys, before);
		if (isProblem(sourceChain)) return sourceChain;
		const oldKeys = sourceChain.rootKeys;
		const all = await readRoots(adapter, [newKeys, oldKeys]);
		if (isProblem(all)) return all;
		const after = new Map<string, TreeRecord>();
		for (const rootKey of new Set([...newKeys, ...oldKeys])) {
			const record = all.get(rootKey);
			if (!record) return notAdmitted(prepared.childKey, "missing");
			const producers: ProducerRecord[] = [];
			for (const producer of record.producers) {
				const isPrepared = producerOf({ ...record, producers: [producer] }, prepared) !== undefined;
				const isSource =
					producer.childKey === sourceKey &&
					producer.producerId === prepared.producerId &&
					producer.capabilityId === sourceChain.capabilityId;
				if (isPrepared) {
					if (activate) producers.push({ ...producer, state: "rebound" as const });
				} else if (isSource && activate) {
					producers.push({ ...producer, state: "revoked" as const });
				} else {
					producers.push(producer);
				}
			}
			after.set(rootKey, { ...record, producers });
		}
		const capabilities = activate
			? [
					{ childKey: prepared.childKey, next: { ...capabilityIds(prepared), state: "rebound" as const } },
					{
						childKey: sourceKey,
						next: {
							producerId: prepared.producerId,
							capabilityId: sourceChain.capabilityId,
							state: "revoked" as const,
						},
					},
				]
			: [];
		const result = await adapter.commit({ operationId, trees: rootWrites(all, after), capabilities });
		if (result === "committed") {
			if (!activate) return { kind: "abandoned" };
			const committed = await readRoots(adapter, [newKeys]);
			if (isProblem(committed)) return committed;
			const next = capabilityOfState(
				prepared.childKey,
				chainRecords(committed, newKeys),
				prepared.producerId,
				prepared.capabilityId,
			);
			if (!next) return unknown("the rebound capability could not be read back", prepared.childKey);
			return { kind: "rebound", capability: issued(next, store) };
		}
		if (!isStale(result)) return result;
	}
	return busy(prepared.childKey);
}

/** The source entries of a prepared rebind: the live entries for `sourceKey` held by `producerId`. */
async function sourceChainOf(
	adapter: TreeAdapter,
	producerId: string,
	sourceKey: string,
	newKeys: readonly string[],
	known: Map<string, TreeRecord | undefined>,
): Promise<{ rootKeys: readonly string[]; capabilityId: string } | NsRefusal | Unknown> {
	for (const record of known.values()) {
		const source = record?.producers.find(
			producer => producer.childKey === sourceKey && producer.producerId === producerId && isLiveProducer(producer),
		);
		if (source) return { rootKeys: source.chain, capabilityId: source.capabilityId };
	}
	const chain = adapter.chainOf(sourceKey);
	if (isProblem(chain)) return chain;
	const records = await readChain(
		adapter,
		chain.map(entry => entry.rootKey).filter(rootKey => !newKeys.includes(rootKey)),
	);
	if (isProblem(records)) return records;
	for (const { record } of records) {
		const source = record?.producers.find(
			producer => producer.childKey === sourceKey && producer.producerId === producerId && isLiveProducer(producer),
		);
		if (source) return { rootKeys: source.chain, capabilityId: source.capabilityId };
	}
	return notAdmitted(sourceKey, "missing");
}

/**
 * The destination-active commit of a prepared rebind: the destination entries turn `rebound` and the source entries
 * `revoked` together, with both child slots' capability states, in one commit. Not exported from `index.ts`.
 */
export async function activateProducerRebind(
	prepared: ProducerCapability,
	operationId: string,
): Promise<{ kind: "rebound"; capability: ProducerCapability } | NsRefusal | Unknown> {
	const result = await settleRebind(prepared, operationId, true);
	return isProblem(result) || result.kind === "rebound"
		? result
		: unknown("the rebind was abandoned", prepared.childKey);
}

/** A refusal before the destination-active commit: delete the `rebinding` entries; the source stays admitted. */
export async function abandonProducerRebind(
	prepared: ProducerCapability,
	operationId: string,
): Promise<{ kind: "abandoned" } | NsRefusal | Unknown> {
	const result = await settleRebind(prepared, operationId, false);
	return isProblem(result) || result.kind === "abandoned"
		? result
		: unknown("the rebind was activated", prepared.childKey);
}

/**
 * The recovery of a move's prepared rebind after its `destination-active` commit (D.9: "the move record names the
 * prepared entry, so recovery resumes or cancels it"): the entries `operationId` prepared for `producerId` at `scope`'s
 * child are found from the records (a stopped process left no capability value) and activated exactly as the move's
 * own activation, in one commit. Entries already `rebound` answer `rebound`; none prepared answers `none`.
 */
export async function resumeProducerRebind(
	scope: ManagedChild,
	producerId: string,
	operationId: string,
): Promise<{ kind: "rebound"; capability: ProducerCapability } | { kind: "none" } | NsRefusal | Unknown> {
	const rootKeys = scope.chain.map(entry => entry.rootKey);
	const records = await readChain(adapterFor(scope.store), rootKeys);
	if (isProblem(records)) return records;
	const entries = records.map(({ record }) =>
		record?.producers.find(
			producer =>
				producer.producerId === producerId &&
				producer.childKey === scope.childKey &&
				producer.operationId === operationId &&
				(producer.state === "rebinding" || producer.state === "rebound"),
		),
	);
	if (entries.every(entry => entry === undefined)) return { kind: "none" };
	const capabilityId = entries[0]?.capabilityId;
	if (capabilityId === undefined || entries.some(entry => entry?.capabilityId !== capabilityId)) {
		return changed(scope.childKey, "the prepared rebind is not in every scope of the destination's chain");
	}
	const prepared = capabilityOfState(scope.childKey, records, producerId, capabilityId);
	if (!prepared) return unknown("the prepared rebind could not be read", scope.childKey);
	return activateProducerRebind(issued(prepared, scope.store), operationId);
}

/** The body at `key` starts with the bytes `proof` names, at the incarnation `incarnation`. */
async function holdsPrefix(
	adapter: TreeAdapter,
	key: string,
	incarnation: string,
	proof: ByteProof,
): Promise<boolean | NsRefusal | Unknown> {
	const body = await adapter.readBody(key);
	if (isProblem(body)) return body;
	if (!body || body.incarnation !== incarnation || body.bytes.length < proof.length) return false;
	return sameProof(proofOfBytes(body.bytes.subarray(0, proof.length)), proof);
}

/**
 * Settle the producer in every scope it was admitted into, in one commit. A publication is verified: the receipt is
 * for this child, the body still starts with its committed bytes, and the frontier's retained bytes are that
 * version. A cancellation is proven inside the commit (L1.4): the child holds no journal and the store records no
 * publication of it, a deleted one included.
 */
export async function settleProducer(
	capability: ProducerCapability,
	outcome: { kind: "published"; receipt: MutationReceipt; frontier: RetainedRef } | { kind: "cancelled" },
): Promise<NsRefusal | Unknown | { kind: "settled" }> {
	const store = storeOfIssued(capability, "the capability");
	const adapter = adapterFor(store);
	const { childKey } = capability;
	const rootKeys = capability.scopes.map(scope => scope.rootKey);
	const target = outcome.kind === "published" ? "settled" : "cancelled";
	if (outcome.kind === "published") {
		const { receipt, frontier } = outcome;
		if (receipt.key !== childKey || frontier.originKey !== childKey || frontier.incarnation !== receipt.incarnation) {
			return changed(childKey, "the receipt or frontier is not this child's publication");
		}
		if (!sameProof(frontier.proof, receipt.committed))
			return changed(childKey, "the frontier is not the committed version");
		const retained = await adapter.readRetained(frontier);
		if (isProblem(retained)) return retained;
		if (!sameProof(proofOfBytes(retained), receipt.committed)) {
			return changed(childKey, "the frontier's retained bytes are not the committed version");
		}
		const held = await holdsPrefix(adapter, childKey, receipt.incarnation, receipt.committed);
		if (isProblem(held)) return held;
		if (!held) return changed(childKey, "the child no longer holds the published version");
	} else {
		const body = await adapter.readBody(childKey);
		if (isProblem(body)) return body;
		if (body) return changed(childKey, "the child published; a cancellation is not proven");
	}
	for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
		const records = await readChain(adapter, rootKeys);
		if (isProblem(records)) return records;
		const entries = records.map(({ record }) => producerOf(record, capability));
		if (entries.every(entry => entry?.state === target)) return { kind: "settled" };
		const mismatch = records.some(
			({ record }, index) => !record || record.treeId !== capability.scopes[index]!.treeId || !entries[index],
		);
		if (mismatch) return notAdmitted(childKey, "missing");
		const dead = entries.find(entry => !isLiveProducer(entry!) || entry!.state === "rebinding");
		if (dead)
			return notAdmitted(
				childKey,
				dead.state === "settled" ? "settled" : dead.state === "rebinding" ? "prepared" : "revoked",
			);
		if (outcome.kind === "published") {
			for (const { record } of records) {
				const added = await adapter.addRef(
					outcome.frontier,
					holderOf(record!.treeId, "producer", capability.capabilityId),
				);
				if (added !== "added") return added;
			}
		}
		const writes: TreeWrite[] = records.map(({ rootKey, record }) => ({
			rootKey,
			expected: record!.revision,
			next: {
				...record!,
				revision: record!.revision + 1,
				producers: record!.producers.map(producer =>
					producer === producerOf(record, capability)
						? {
								...producer,
								state: target,
								...(outcome.kind === "published" ? { frontier: outcome.frontier } : {}),
							}
						: producer,
				),
			},
		}));
		const result = await adapter.commit({
			operationId: newTreeId(),
			trees: writes,
			capabilities: [{ childKey, next: { ...capabilityIds(capability), state: target } }],
			...(outcome.kind === "cancelled"
				? { unpublished: [{ childKey, capabilityId: capability.capabilityId }] }
				: {}),
		});
		if (result === "committed") return { kind: "settled" };
		if (!isStale(result)) return result;
	}
	return busy(childKey);
}

/**
 * Close admission to `epoch` of this tree. Every live producer admitted into that epoch, at any depth (a nested
 * producer has an entry in every enclosing scope), is in the cut; their slots' capability states turn `sealed-epoch`
 * in the same commit, so their next write fails unless the cut carries them.
 */
export async function sealSourceScope(
	binding: TreeBinding,
	epoch: number,
): Promise<{ kind: "sealed"; binding: TreeBinding; inCut: readonly string[] } | NsRefusal | Unknown> {
	const { record } = binding;
	const entry = record.epochs.find(candidate => candidate.epoch === epoch);
	if (!entry) return changed(binding.rootKey, `the tree has no epoch ${epoch}`);
	const cut = record.producers.filter(producer => producer.epoch === epoch && isLiveProducer(producer));
	const inCut = cut.map(producer => producer.producerId);
	if (entry.state === "sealed") return { kind: "sealed", binding, inCut };
	const next: TreeRecord = {
		...record,
		revision: record.revision + 1,
		epochs: record.epochs.map(candidate =>
			candidate.epoch === epoch ? { ...candidate, state: "sealed" as const } : candidate,
		),
		scopes: record.scopes.map(scope =>
			scope.epoch === epoch && scope.state === "open" ? { ...scope, state: "sealed" as const } : scope,
		),
	};
	const result = await adapterFor(binding.store).commit({
		operationId: newTreeId(),
		trees: [{ rootKey: binding.rootKey, expected: record.revision, next }],
		capabilities: cut.map(producer => ({
			childKey: producer.childKey,
			next: { producerId: producer.producerId, capabilityId: producer.capabilityId, state: "sealed-epoch" as const },
		})),
	});
	if (result !== "committed") return result;
	return { kind: "sealed", binding: { store: binding.store, rootKey: binding.rootKey, record: next }, inCut };
}

/** The durable reservation each capture holds on its store, until it is retained or refused. */
const captureTokens = new WeakMap<CaptureReservation, string>();

/**
 * C1.1: the reservation of a capture its caller drops, neither retained nor refused, goes with the handle. Without
 * it a dropped handle holds the source's deletes, renames, rewrites and title edits for the life of the process.
 */
const droppedCaptures = new FinalizationRegistry<{ adapter: TreeAdapter; token: string }>(({ adapter, token }) => {
	void adapter.releaseCapture(token);
});

/**
 * C1.1: the handles `retainFrontier` has already run on. A capture holds its source for one retention: once the
 * frontier was retained or refused, the reservation is released, so the handle protects nothing and is spent.
 */
const spentCaptures = new WeakSet<CaptureReservation>();

/**
 * C1.1: the token of a capture's reservation while the store still holds it, or the refusal the capture ends with
 * when it does not, so the source was unprotected while the capture ran. A handle whose token this process no
 * longer has is lost in the same way: the reservation it names was released, and nothing holds the source. A store
 * that cannot say whether a token it still has is live (it keeps a reservation while this process lives) reports
 * nothing and the capture goes on.
 *
 * `retainFrontier` refuses a spent handle before this runs, and only it removes a token, so no caller of the
 * module reaches the missing token here: it is the second layer, which keeps a retention from reaching the store
 * without a token whatever comes before it. Exported for its row.
 */
export function heldCaptureToken(
	adapter: TreeAdapter,
	sourceKey: string,
	token: string | undefined,
): string | NsRefusal {
	if (token === undefined) return changed(sourceKey, "the capture reservation is no longer held by this process");
	if (adapter.captureHeld?.(token) !== false) return token;
	return changed(sourceKey, "the capture reservation was lost before the frontier was retained");
}

/**
 * C1.1: hold a source version for capture; the store's body at `key` must still start with that version. The store
 * records a durable reservation, which makes every operation that ends the source's bytes refuse until
 * `retainFrontier` confirms or refuses the capture. On a store that does not check the source as it reserves, the check
 * runs after the reservation is recorded: a change before it is seen here, and one after it refuses.
 */
export async function reserveCapture(
	store: TreeStore,
	source: { key: string; incarnation: string; version: ByteProof },
): Promise<CaptureReservation | NsRefusal | Unknown> {
	const adapter = adapterFor(store);
	const key = adapter.canonicalKey(source.key);
	if (isRefusal(key)) return key;
	const token = await adapter.reserveCapture({ key, incarnation: source.incarnation, version: source.version });
	if (isProblem(token)) return token;
	if (!adapter.captureChecksSource) {
		const held = await holdsPrefix(adapter, key, source.incarnation, source.version);
		if (isProblem(held) || !held) {
			await adapter.releaseCapture(token);
			return isProblem(held) ? held : changed(key, "the source no longer holds the version to capture");
		}
	}
	const capture: CaptureReservation = {
		__brand: "CaptureReservation",
		sourceKey: key,
		incarnation: source.incarnation,
		version: source.version,
	};
	captureTokens.set(capture, token);
	droppedCaptures.register(capture, { adapter, token }, capture);
	return issued(capture, store);
}

/**
 * C1: stream the captured bytes into an immutable retained object, sealed and verified before the reference is
 * returned. Bytes that are not the captured version are refused: a frontier is never acknowledged without them.
 * Neither is one whose reservation was not live, or whose source was gone, where the store wrote the retention: the
 * store proves both in the step that writes it, and the caller captures the source again (C1.1).
 *
 * A capture is used once (C1.1). This releases its reservation whether the frontier was retained or refused, so the
 * handle then protects nothing; a second call on it is refused by name, and never reaches the store.
 */
export async function retainFrontier(
	capture: CaptureReservation,
	bytes: AsyncIterable<Uint8Array>,
): Promise<RetainedRef | NsRefusal> {
	const adapter = adapterFor(storeOfIssued(capture, "the capture reservation"));
	if (spentCaptures.has(capture)) {
		return changed(capture.sourceKey, "the capture was already retained or refused: capture the source again");
	}
	spentCaptures.add(capture);
	try {
		return await retainCaptured(adapter, capture, bytes);
	} finally {
		// Confirmed or refused, the capture no longer depends on the live source (C1.1).
		const token = captureTokens.get(capture);
		captureTokens.delete(capture);
		droppedCaptures.unregister(capture);
		if (token !== undefined) await adapter.releaseCapture(token);
	}
}

async function retainCaptured(
	adapter: TreeAdapter,
	capture: CaptureReservation,
	bytes: AsyncIterable<Uint8Array>,
): Promise<RetainedRef | NsRefusal> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of bytes) chunks.push(chunk);
	const all = Buffer.concat(chunks);
	if (!sameProof(proofOfBytes(all), capture.version)) {
		return changed(capture.sourceKey, "the retained bytes are not the captured version");
	}
	// The store's own proof, in the step that writes the retention: the in-process signal checked here only speaks
	// once a renewal has observed the loss, and nothing has renewed between an expiry and this write. The token is
	// always carried, so the store never writes a retention without proving the reservation and the source (C1.1).
	const token = heldCaptureToken(adapter, capture.sourceKey, captureTokens.get(capture));
	if (isRefusal(token)) return token;
	const ref = await adapter.putRetained({
		originKey: capture.sourceKey,
		incarnation: capture.incarnation,
		recordBoundary: recordBoundaryOf(all),
		bytes: all,
		proof: capture.version,
		capture: { token },
	});
	if (isUnknown(ref)) return { kind: "needs-recovery", path: capture.sourceKey, reason: ref.reason, evidence: [] };
	if (isRefusal(ref)) return ref;
	const read = await adapter.readRetained(ref);
	if (isProblem(read) || !sameProof(proofOfBytes(read), capture.version)) {
		return {
			kind: "needs-recovery",
			path: capture.sourceKey,
			reason: "the retained object did not verify",
			evidence: [],
		};
	}
	const expired = heldCaptureToken(adapter, capture.sourceKey, token);
	if (isRefusal(expired)) return expired;
	return ref;
}

/**
 * Record durable obligations at the binding's revision. Each frontier must name a sealed retained object with its
 * proof; the tree's reference to it is added before the record names it.
 */
export async function recordObservation(
	binding: TreeBinding,
	obligations: readonly Omit<Obligation, "status" | "paidBy">[],
): Promise<TreeBinding | NsRefusal | Unknown> {
	const adapter = adapterFor(binding.store);
	const { record } = binding;
	const fresh = obligations.filter(
		ob => !record.obligations.some(existing => existing.obligationId === ob.obligationId),
	);
	for (const ob of fresh) {
		if (!ob.frontier) continue;
		const bytes = await adapter.readRetained(ob.frontier);
		if (isProblem(bytes)) {
			return changed(binding.rootKey, `the frontier of ${ob.obligationId} has no retained bytes`);
		}
		const added = await adapter.addRef(ob.frontier, holderOf(record.treeId, "obligation", ob.obligationId));
		if (added !== "added") return added;
	}
	if (fresh.length === 0) return binding;
	return commitBinding(binding, {
		...record,
		revision: record.revision + 1,
		obligations: [...record.obligations, ...fresh.map(ob => ({ ...ob, status: "pending" as const }))],
	});
}

function isWriterBinding(value: ProducerCapability | WriterBinding): value is WriterBinding {
	return value.__brand !== "ProducerCapability";
}

/**
 * L4: storage commits the bytes and derives the receipt (predecessor, committed version, record boundary). Memory and
 * Redis check the predecessor and the L1 capability in the same update or script. File is `appendOwned`'s receipt.
 * SQL at C1 is unsupported until the revision base lands, and writes nothing.
 */
export async function commitJournalMutation(
	store: TreeStore,
	key: string,
	bytes: Uint8Array,
	capability: ProducerCapability | WriterBinding,
): Promise<MutationReceipt | NsRefusal | Unknown> {
	const adapter = adapterFor(store);
	switch (adapter.namespace.kind) {
		case "sqlite":
		case "postgres":
		case "mysql":
			return { kind: "unsupported", path: key, reason: "sql-revision-pending" };
		case "file": {
			// L4 on file: the writer's own append, whose receipt this is (D.11).
			if (!isWriterBinding(capability)) {
				return { kind: "unsupported", path: key, reason: "a file journal is appended through its writer binding" };
			}
			const target = adapter.canonicalKey(key);
			if (isRefusal(target)) return target;
			const bound = adapter.canonicalKey(capability.receipt.family.path);
			if (bound !== target)
				throw new JournalNsUsageError(`the writer binding writes ${String(bound)}, not ${target}`);
			return appendOwned(capability, bytes);
		}
		default:
			break;
	}
	if (isWriterBinding(capability)) throw new JournalNsUsageError("a writer binding is a file binding");
	const canonicalKey = adapter.canonicalKey(key);
	if (isRefusal(canonicalKey)) return canonicalKey;
	const chain = adapter.chainOf(canonicalKey);
	if (isProblem(chain)) return chain;
	return adapter.commitMutation({ key: canonicalKey, bytes, mode: "append", chain, capability });
}

export async function readSettledFrontier(
	store: TreeStore,
	key: string,
): Promise<{ kind: "settled"; receipt: MutationReceipt } | { kind: "pending"; mutationId: string } | Unknown> {
	const adapter = adapterFor(store);
	const canonicalKey = adapter.canonicalKey(key);
	if (isRefusal(canonicalKey)) return asUnknown(canonicalKey, key);
	const state = await adapter.readReceipt(canonicalKey);
	if (isRefusal(state)) return asUnknown(state, canonicalKey);
	if (isUnknown(state)) return state;
	if (state?.pending) return { kind: "pending", mutationId: state.pending };
	if (state?.settled) return { kind: "settled", receipt: state.settled };
	return unknown("no settled mutation receipt", canonicalKey);
}

interface ParsedJournal {
	readonly sessionId: string | undefined;
	/** Each record's stored bytes, without its terminator. */
	readonly records: readonly Buffer[];
	readonly torn: boolean;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A record as JSON, or undefined when its bytes are not UTF-8 text or not JSON (never a lossy decoding). */
function parseRecord(bytes: Uint8Array): { value: unknown } | undefined {
	try {
		return { value: JSON.parse(STRICT_UTF8.decode(bytes)) };
	} catch {
		return undefined;
	}
}

function headerSessionId(line: Uint8Array | undefined): string | undefined {
	const value = line === undefined ? undefined : parseRecord(line)?.value;
	if (typeof value === "object" && value !== null && "type" in value && value.type === "session" && "id" in value) {
		return typeof value.id === "string" ? value.id : undefined;
	}
	return undefined;
}

/**
 * Records as stored bytes (design C compares stored records, never decoded text); only a final valid record's missing
 * terminator is normalized.
 */
function parseJournal(bytes: Uint8Array): ParsedJournal {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const lines: Buffer[] = [];
	let start = 0;
	for (let end = buffer.indexOf(0x0a, start); end >= 0; end = buffer.indexOf(0x0a, start)) {
		lines.push(buffer.subarray(start, end));
		start = end + 1;
	}
	const last = buffer.subarray(start);
	let torn = false;
	if (last.length > 0) {
		if (parseRecord(last)) lines.push(last);
		else torn = true;
	}
	return { sessionId: headerSessionId(lines[0]), records: lines.slice(1), torn };
}

/**
 * C: the target pays only when it is a valid complete journal of the same session whose records contain the
 * obligation's retained records in order as a prefix (the equal case included). Header-only and shorter prefixes are
 * `short`; a different record is `divergent`; a torn target tail or a missing frontier is `unknown`.
 */
export async function checkCoverage(
	binding: TreeBinding,
	obligationId: string,
	targetKey: string,
): Promise<CoverageResult> {
	const adapter = adapterFor(binding.store);
	const ob = binding.record.obligations.find(candidate => candidate.obligationId === obligationId);
	if (!ob) return unknown(`the tree has no obligation ${obligationId}`, binding.rootKey);
	if (!ob.frontier) return unknown(`the obligation ${obligationId} has no retained frontier`, binding.rootKey);
	const key = adapter.canonicalKey(targetKey);
	if (isRefusal(key)) return asUnknown(key, targetKey);
	const retained = await adapter.readRetained(ob.frontier);
	if (isRefusal(retained)) return asUnknown(retained, ob.frontier.originKey);
	if (isUnknown(retained)) return retained;
	const source = parseJournal(retained.subarray(0, ob.frontier.recordBoundary));
	const body = await adapter.readBody(key);
	if (isRefusal(body)) return asUnknown(body, key);
	if (isUnknown(body)) return body;
	if (!body) return { kind: "short", missingFromRecord: 0 };
	const target = parseJournal(body.bytes);
	if (target.torn) return unknown("the target ends in a torn record", key);
	if (target.sessionId === undefined) return { kind: "divergent", reason: "the target has no session header" };
	if (target.sessionId !== source.sessionId)
		return { kind: "divergent", reason: "the target is another session's journal" };
	for (const [index, record] of source.records.entries()) {
		if (index >= target.records.length) return { kind: "short", missingFromRecord: index };
		if (!target.records[index]!.equals(record)) return { kind: "divergent", reason: `record ${index + 1} differs` };
	}
	return {
		kind: "covered",
		proof: {
			targetKey: key,
			targetIncarnation: body.incarnation,
			coverage: proofOfBytes(body.bytes),
			treeRevision: binding.record.revision,
		},
	};
}

type PlaceOutcome =
	| { kind: "paid"; binding: TreeBinding; receipt: PaymentReceipt }
	| { kind: "short" | "divergent" | "occupied" | "blocked"; reason: string }
	| NsRefusal
	| Unknown;

/** The pay commit: coverage proven now, one target for one origin slot, at the binding's revision. */
async function payVerified(
	binding: TreeBinding,
	obligationId: string,
	targetKey: string,
	producerId?: string,
): Promise<PlaceOutcome> {
	const coverage = await checkCoverage(binding, obligationId, targetKey);
	if (coverage.kind === "unknown") return coverage;
	if (coverage.kind === "short")
		return { kind: "short", reason: `the target lacks records from ${coverage.missingFromRecord + 1}` };
	if (coverage.kind === "divergent") return { kind: "divergent", reason: coverage.reason };
	const receipt = coverage.proof;
	const { record } = binding;
	const ob = record.obligations.find(candidate => candidate.obligationId === obligationId)!;
	const taken = record.obligations.find(
		other =>
			other.obligationId !== obligationId &&
			other.status === "paid" &&
			other.paidBy?.targetKey === receipt.targetKey &&
			other.originSlot !== ob.originSlot,
	);
	if (taken) return { kind: "occupied", reason: `the target already pays origin slot ${taken.originSlot}` };
	const next: TreeRecord = {
		...record,
		revision: record.revision + 1,
		obligations: record.obligations.map(candidate =>
			candidate.obligationId === obligationId
				? { ...candidate, status: "paid" as const, paidBy: receipt, ...(producerId ? { producerId } : {}) }
				: candidate,
		),
	};
	const committed = await commitBinding(binding, next);
	if (isProblem(committed)) return committed;
	return { kind: "paid", binding: committed, receipt };
}

/**
 * A paid receipt is current only while its target still holds the covered bytes at its incarnation (design E.2; L,
 * pay or reopen): a deleted or replaced target pays nothing, and its obligation is paid again.
 */
function stillPaid(adapter: TreeAdapter, paidBy: PaymentReceipt): Promise<boolean | NsRefusal | Unknown> {
	return holdsPrefix(adapter, paidBy.targetKey, paidBy.targetIncarnation, paidBy.coverage);
}

/**
 * `extend-owned` (design C step 2, an authorized owner edit): the writer's journal is an exact earlier copy of the
 * owed records, at the writer's confirmed version; the missing suffix is appended through the writer (the commit fence
 * is the writer's version check) and the target then pays by coverage. A journal that is longer or divergent appends
 * nothing and answers as coverage does.
 */
async function extendOwned(binding: TreeBinding, obligationId: string, writer: WriterBinding): Promise<PlaceOutcome> {
	const adapter = adapterFor(binding.store);
	const ob = binding.record.obligations.find(candidate => candidate.obligationId === obligationId)!;
	const targetKey = adapter.canonicalKey(writer.receipt.family.path);
	if (isRefusal(targetKey)) return targetKey;
	if (ob.status === "paid" && ob.paidBy?.targetKey === targetKey) {
		const held = await stillPaid(adapter, ob.paidBy);
		if (held !== false) return held === true ? { kind: "paid", binding, receipt: ob.paidBy } : held;
	}
	if (!ob.frontier) return { kind: "blocked", reason: "the obligation has no retained frontier to place" };
	const retained = await adapter.readRetained(ob.frontier);
	if (isProblem(retained)) return retained;
	const owed = retained.subarray(0, ob.frontier.recordBoundary);
	const body = await adapter.readBody(targetKey);
	if (isProblem(body)) return body;
	if (!body) return changed(targetKey, "the owned journal is absent");
	const version = writer.receipt.version;
	if (body.bytes.length !== version.length || !sameProof(proofOfBytes(body.bytes), version)) {
		return changed(targetKey, "the owned journal is not at its writer's confirmed version");
	}
	const prefix = owed.subarray(0, body.bytes.length);
	if (body.bytes.length < owed.length && Buffer.from(body.bytes).equals(Buffer.from(prefix))) {
		const appended = appendOwned(writer, owed.subarray(body.bytes.length));
		if (isRefusal(appended)) return appended;
	}
	return payVerified(binding, obligationId, targetKey, ob.producerId);
}

/**
 * Place or pay one obligation. `verify-existing` pays from a covering target already present. `publish` records the
 * placement's producer ID first (so recovery re-admits with it), publishes the retained records at the absent target
 * with the capability checked in the publishing commit, then pays. `extend-owned` uses the writer's own append.
 */
export async function placeOrPay(
	binding: TreeBinding,
	obligationId: string,
	plan:
		| { kind: "publish"; targetKey: string; admission: ProducerCapability }
		| { kind: "verify-existing"; targetKey: string }
		| { kind: "extend-owned"; writer: WriterBinding },
): Promise<PlaceOutcome> {
	const adapter = adapterFor(binding.store);
	const ob = binding.record.obligations.find(candidate => candidate.obligationId === obligationId);
	if (!ob) return changed(binding.rootKey, `the tree has no obligation ${obligationId}`);
	if (plan.kind === "extend-owned") return extendOwned(binding, obligationId, plan.writer);
	if (ob.status === "paid" && ob.paidBy?.targetKey === plan.targetKey) {
		const held = await stillPaid(adapter, ob.paidBy);
		if (held !== false) return held === true ? { kind: "paid", binding, receipt: ob.paidBy } : held;
	}
	if (plan.kind === "verify-existing") return payVerified(binding, obligationId, plan.targetKey);
	if (!ob.frontier) return { kind: "blocked", reason: "the obligation has no retained frontier to place" };
	if (ob.producerId !== undefined && ob.producerId !== plan.admission.producerId) {
		return { kind: "blocked", reason: `the placement belongs to producer ${ob.producerId}` };
	}
	const targetKey = adapter.canonicalKey(plan.targetKey);
	if (isRefusal(targetKey)) return targetKey;
	const retained = await adapter.readRetained(ob.frontier);
	if (isProblem(retained)) return retained;
	const chain = adapter.chainOf(targetKey);
	if (isProblem(chain)) return chain;
	// The producer ID is recorded in the publishing commit, so a stop before payment recovers with that ID.
	const { record } = binding;
	const recorded: TreeRecord | undefined =
		ob.producerId === undefined
			? {
					...record,
					revision: record.revision + 1,
					obligations: record.obligations.map(candidate =>
						candidate.obligationId === obligationId
							? { ...candidate, producerId: plan.admission.producerId }
							: candidate,
					),
				}
			: undefined;
	const published = await adapter.commitMutation({
		key: targetKey,
		bytes: retained.subarray(0, ob.frontier.recordBoundary),
		mode: "create",
		chain,
		capability: plan.admission,
		...(recorded ? { tree: { rootKey: binding.rootKey, expected: record.revision, next: recorded } } : {}),
	});
	if (isUnknown(published)) return published;
	if (isRefusal(published) && published.kind !== "occupied") return published;
	const current = recorded && !isRefusal(published) ? { ...binding, record: recorded } : binding;
	journalNsHooks().treeStep?.("placement-published", targetKey);
	const paid = await payVerified(current, obligationId, targetKey, plan.admission.producerId);
	if (!isRefusal(published) || isProblem(paid) || paid.kind === "paid") return paid;
	return { kind: "occupied", reason: `the target is occupied and does not pay (${paid.reason})` };
}

/** Move the tree to a new root binding in one commit: obligations and paid receipts travel with it. */
export async function retargetTree(
	binding: TreeBinding,
	to: { rootKey: string; incarnation: string; moveId: string },
): Promise<TreeBinding | NsRefusal | Unknown> {
	const adapter = adapterFor(binding.store);
	const toKey = adapter.canonicalKey(to.rootKey);
	if (isRefusal(toKey)) return toKey;
	if (toKey === binding.rootKey) return changed(toKey, "the tree is already bound to this root");
	const { record } = binding;
	const next: TreeRecord = {
		...record,
		revision: record.revision + 1,
		root: { key: toKey, incarnation: to.incarnation, bindingRevision: record.root.bindingRevision + 1 },
		redirects: [...record.redirects, { fromKey: binding.rootKey, toKey, moveId: to.moveId }],
	};
	const result = await adapter.commit({
		operationId: to.moveId,
		trees: [
			{ rootKey: binding.rootKey, expected: record.revision, expectedTree: identityOf(record), next: null },
			{ rootKey: toKey, expected: 0, next },
		],
	});
	return result === "committed" ? { store: binding.store, rootKey: toKey, record: next } : result;
}

/**
 * A fork is a new tree that owes what its source owed at the source's current revision (the commit checks it): its
 * obligations are copied (payment state stays with the source), each source scope not sealed stays outstanding, and
 * each live producer of the source becomes an inherited obligation with no frontier (design L Fork, L1.2). The fork's
 * references to retained bytes are added before the fork's root record is written, and dropped if it is refused.
 */
export async function forkTree(
	source: TreeBinding,
	fork: { rootKey: string; rootIncarnation: string; operationId: string },
): Promise<TreeBinding | NsRefusal | Unknown> {
	const adapter = adapterFor(source.store);
	const forkKey = adapter.canonicalKey(fork.rootKey);
	if (isRefusal(forkKey)) return forkKey;
	const existing = await adapter.readTree(forkKey);
	if (isProblem(existing)) return existing;
	if (existing) {
		if (existing.operations.some(operation => operation.operationId === fork.operationId)) {
			return { store: source.store, rootKey: forkKey, record: existing };
		}
		return { kind: "occupied", path: forkKey };
	}
	const treeId = newTreeId();
	const base = freshRecord(forkKey, fork.rootIncarnation, treeId);
	const copied: Obligation[] = source.record.obligations.map(({ paidBy: _paidBy, ...ob }) => ({
		...ob,
		status: ob.status === "paid" ? ("pending" as const) : ob.status,
	}));
	const sourceStem = stemOf(source.rootKey);
	const inherited: Obligation[] = source.record.producers.filter(isLiveProducer).map(producer => ({
		obligationId: `inherited:${producer.capabilityId}`,
		originSlot: producer.childKey,
		sourceKey: producer.childKey,
		destinationRoute: producer.childKey.startsWith(`${sourceStem}/`)
			? stemOf(forkKey) + producer.childKey.slice(sourceStem.length)
			: producer.childKey,
		ancestors: producer.chain,
		status: "pending" as const,
		cause: `in-flight producer ${producer.producerId} of tree ${source.record.treeId}`,
		retainedPaths: [],
	}));
	const obligations = [...copied, ...inherited.filter(ob => !copied.some(c => c.obligationId === ob.obligationId))];
	const epoch = currentEpoch(base).epoch;
	const scopes = source.record.scopes.filter(scope => scope.state !== "sealed").map(scope => ({ ...scope, epoch }));
	const refs: { frontier: RetainedRef; holder: string }[] = [];
	const release = async () => {
		for (const { frontier, holder } of refs) await adapter.removeRef(frontier, holder);
	};
	for (const ob of obligations) {
		if (!ob.frontier) continue;
		const holder = holderOf(treeId, "obligation", ob.obligationId);
		const added = await adapter.addRef(ob.frontier, holder);
		if (added !== "added") {
			if (isRefusal(added)) await release();
			return added;
		}
		refs.push({ frontier: ob.frontier, holder });
	}
	const next: TreeRecord = {
		...base,
		legacy: source.record.legacy,
		scopes,
		obligations,
		operations: [{ operationId: fork.operationId, kind: "fork", state: "pending" }],
	};
	const result = await adapter.commit({
		operationId: fork.operationId,
		trees: [{ rootKey: forkKey, expected: 0, next }],
		// The cut is the source record the binding read: a record that moved since refuses the fork.
		checks: [{ rootKey: source.rootKey, expected: source.record.revision, expectedTree: identityOf(source.record) }],
	});
	if (result === "committed") return { store: source.store, rootKey: forkKey, record: next };
	// A refused commit wrote nothing; an unconfirmed one may have, so its references stay.
	if (isRefusal(result)) await release();
	return result;
}

function samePayment(a: PaymentReceipt | undefined, b: PaymentReceipt): boolean {
	return (
		a !== undefined &&
		a.targetKey === b.targetKey &&
		a.targetIncarnation === b.targetIncarnation &&
		a.treeRevision === b.treeRevision &&
		sameProof(a.coverage, b.coverage)
	);
}

function causeKey(cause: LegacyCause): string | undefined {
	switch (cause.kind) {
		case "uncopied-mark":
			return cause.markPath;
		case "empty-occupant":
			return cause.path;
		default:
			return undefined;
	}
}

/**
 * Retire one legacy mark on the strength of a current payment: the record must hold a paid obligation for that mark
 * with exactly this receipt, and the target must still hold the covered bytes. A cause no payment can answer
 * (`no-mark`, `process-hold-lost`) stays until independent historical evidence clears it.
 */
export async function retireMark(
	binding: TreeBinding,
	cause: LegacyCause,
	paidBy: PaymentReceipt,
): Promise<TreeBinding | NsRefusal | Unknown> {
	const adapter = adapterFor(binding.store);
	const { record } = binding;
	const key = causeKey(cause);
	if (key === undefined) return changed(binding.rootKey, `a ${cause.kind} cause is not retired by a payment`);
	const listed = record.legacy.causes.findIndex(
		candidate => causeKey(candidate) === key && candidate.kind === cause.kind,
	);
	if (listed < 0) return changed(binding.rootKey, "the tree holds no such mark");
	const paid = record.obligations.find(
		ob => ob.status === "paid" && ob.cause === key && samePayment(ob.paidBy, paidBy),
	);
	if (!paid) return changed(binding.rootKey, "no paid obligation of this mark holds that receipt");
	const held = await stillPaid(adapter, paidBy);
	if (isProblem(held)) return held;
	if (!held) return changed(paidBy.targetKey, "the paying target no longer holds the covered bytes");
	const causes = record.legacy.causes.filter((_, index) => index !== listed);
	return commitBinding(binding, {
		...record,
		revision: record.revision + 1,
		legacy: causes.length > 0 ? { state: record.legacy.state, causes } : { state: "none", causes },
	});
}

/** The artifact directory (or key prefix) of a root journal. */
function stemOf(rootKey: string): string {
	return rootKey.replace(/\.jsonl(?:\.gz)?$/, "");
}

/**
 * E: exact only for a certified inventory at one revision with no debt (no open, unreadable or legacy scope, no
 * live producer, every obligation paid with a frontier by a target that still holds the covered records, no
 * legacy-unknown state, no pending mutation receipt) and a valid summary for every member. Otherwise partial with
 * what is missing, or unknown when the inventory itself cannot be read.
 */
export async function certifyTreeSpend(store: TreeStore, rootKey: string, storage: SessionStorage): Promise<TreeSpend> {
	const binding = await resolveTreeBinding(store, rootKey);
	if ("kind" in binding) {
		const why = binding.kind === "unknown" ? binding.reason : "no tree record";
		return { kind: "unknown", missing: [`${rootKey}: ${why}`] };
	}
	const { record } = binding;
	const certificate = await readTreeScope(binding, { dirs: [stemOf(binding.rootKey)], exactKeys: [binding.rootKey] });
	if (certificate.kind === "unknown")
		return { kind: "unknown", missing: [`${binding.rootKey}: ${certificate.reason}`] };
	const missing: string[] = certificate.unreadable.map(key => `${key}: unreadable`);
	missing.push(...debtOf(binding.rootKey, record));
	const adapter = adapterFor(store);
	for (const ob of record.obligations) {
		if (ob.status !== "paid" || !ob.frontier) continue;
		if (!ob.paidBy) {
			missing.push(`${ob.sourceKey}: paid with no receipt`);
			continue;
		}
		const held = await stillPaid(adapter, ob.paidBy);
		if (isProblem(held)) missing.push(`${ob.sourceKey}: the paid receipt at ${ob.paidBy.targetKey} is unreadable`);
		else if (!held) missing.push(`${ob.sourceKey}: ${ob.paidBy.targetKey} no longer holds the paid records`);
	}
	const keys = certificate.members.map(member => member.key);
	for (const key of keys) {
		const receipt = await adapter.readReceipt(key);
		if (isProblem(receipt)) missing.push(`${key}: receipt unreadable`);
		else if (receipt?.pending) missing.push(`${key}: pending mutation ${receipt.pending}`);
	}
	const amounts = storage.readSpend ? await storage.readSpend(keys) : new Map<string, number | undefined>();
	const journals: { key: string; cost: number }[] = [];
	for (const key of keys) {
		const cost = amounts.get(key);
		if (cost === undefined) missing.push(`${key}: no valid summary`);
		else journals.push({ key, cost });
	}
	const subtotal = journals.reduce((sum, journal) => sum + journal.cost, 0);
	const after = await resolveTreeBinding(store, binding.rootKey);
	if (isUnknown(after)) return { kind: "unknown", missing: [`${binding.rootKey}: ${after.reason}`] };
	if ("kind" in after || !sameTree(after.record, record)) {
		missing.push(`${binding.rootKey}: the tree moved during the inventory`);
	}
	if (missing.length > 0) return { kind: "partial", subtotal, missing };
	return { kind: "exact", total: subtotal, treeRevision: record.revision, journals };
}

/** Tests and recovery: drop one holder's reference to a retained object. Not exported from `index.ts`. */
export async function releaseRetained(store: TreeStore, ref: RetainedRef, holder: string) {
	return adapterFor(store).removeRef(ref, holder);
}

/** Retire a retained object no reference names (C1.4: never the last copy something still relies on). */
export async function retireRetained(store: TreeStore, ref: RetainedRef) {
	return adapterFor(store).retireRetained(ref);
}

/** The holder name a tree's obligation reference carries (for `releaseRetained`). */
export function obligationHolder(treeId: string, obligationId: string): string {
	return holderOf(treeId, "obligation", obligationId);
}

/** A file slot as `treeRetireRefusal` and `captureRefusal` find it under its family's gate. */
export interface GatedSlot {
	readonly path: string;
	readonly dir: string;
	readonly slotId: string;
}

/**
 * C1.1 at a file slot, under its family's gate: a capture reserved for the slot's incarnation, not yet retained or
 * refused, makes a rewrite, replacement or retirement of the journal refuse. An unreadable reservation refuses too.
 */
export function captureRefusal(slot: GatedSlot, incarnation: string | undefined): NsRefusal | undefined {
	const captures = captureReservationsOf(slot.dir, slot.slotId);
	if (isRefusal(captures)) return captures;
	if (captures.some(held => held === undefined || held === incarnation)) {
		return changed(slot.path, "a capture of this journal is reserved and not yet retained");
	}
	return undefined;
}

/**
 * C1.3 and L1.2 at a file slot's retirement, under its family's gate: a retirement refuses while the tree still needs
 * the slot's live bytes. A child in a sealed cut (its capability `sealed-epoch`) is owed its frontier, so its delete or
 * replica expiry refuses; a capture reservation of the slot's incarnation refuses every retirement (`captureRefusal`).
 */
export function treeRetireRefusal(
	slot: GatedSlot,
	record: { readonly incarnation?: string; readonly capability?: CapabilityState },
	reason: RetireRecord["reason"],
): NsRefusal | undefined {
	const { capability } = record;
	if ((reason === "delete" || reason === "replica-expiry") && capability?.state === "sealed-epoch") {
		return changed(slot.path, `a sealed cut still owes the frontier of producer ${capability.producerId}`);
	}
	return captureRefusal(slot, record.incarnation);
}
