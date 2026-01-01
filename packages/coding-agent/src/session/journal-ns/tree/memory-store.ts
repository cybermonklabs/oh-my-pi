/**
 * The tree ledger's memory adapter (design Part 2 I, "Implement the three rules in each store"): the namespace is the
 * backing map of one `MemorySessionStorage`, never a path or the class, and every key is an exact string. Each change
 * is one synchronous update of the ledger maps kept beside the backing map, so it needs no intent and no mark. No
 * process-exit persistence is promised: the journals and these records disappear together.
 */
import { randomBytes } from "node:crypto";
import type { NsRefusal, Unknown } from "../errors";
import { type ByteProof, proofOfBytes, sameProof } from "../proof";
import {
	capabilityRefusal,
	capabilityStateRefusal,
	CAPTURE_RESERVATION_LOST,
	CAPTURE_SOURCE_GONE,
	captureUnprotected,
	casRefusal,
	type MemberListing,
	type MutationInput,
	publishedRefusal,
	type ReceiptState,
	recordBoundaryOf,
	sessionIdOfText,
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
	RetainedRef,
	ScopeChainEntry,
	StoreNamespace,
	TreeRecord,
	TreeStore,
} from "./types";

/** What `MemorySessionStorage.journalNsMap()` hands the adapter: the backing map and exact-key body access. */
export interface MemoryJournalNsMap {
	/** The backing map: the store namespace's identity. */
	readonly map: object;
	/** The ledger's own maps, kept beside the backing map. */
	readonly ledger: Map<string, unknown>;
	keys(): readonly string[];
	read(path: string): string | undefined;
	/** The incarnation of the journal at `path`: kept across appends and rewrites, new after an unlink or a rename. */
	incarnation(path: string): string | undefined;
	append(path: string, text: string): void;
	/**
	 * C1.1: record a capture reservation of `path`; the token releases it. While it is held, the store's rewrite,
	 * title edit, rename and unlink of the path refuse.
	 */
	reserve(path: string): string;
	release(token: string): void;
	/** C1.1: whether `token` is still a reservation of this store (it holds them while the process lives). */
	held(token: string): boolean;
}

interface RetainedObject {
	readonly ref: RetainedRef;
	readonly bytes: Uint8Array;
	readonly refs: Set<string>;
}

interface MemoryLedger {
	readonly trees: Map<string, TreeRecord>;
	readonly retained: Map<string, RetainedObject>;
	readonly receipts: Map<string, ReceiptState>;
	readonly capabilities: Map<string, CapabilityState>;
}

const LEDGER_KEY = "tree-ledger";

function ledgerOf(ns: MemoryJournalNsMap): MemoryLedger {
	const found = ns.ledger.get(LEDGER_KEY);
	if (found) return found as MemoryLedger;
	const ledger: MemoryLedger = {
		trees: new Map(),
		retained: new Map(),
		receipts: new Map(),
		capabilities: new Map(),
	};
	ns.ledger.set(LEDGER_KEY, ledger);
	return ledger;
}

function newId(): string {
	return randomBytes(16).toString("hex");
}

function sameRef(a: RetainedRef, b: RetainedRef): boolean {
	return (
		a.objectId === b.objectId &&
		a.originKey === b.originKey &&
		a.incarnation === b.incarnation &&
		a.recordBoundary === b.recordBoundary &&
		sameProof(a.proof, b.proof)
	);
}

class MemoryTreeAdapter implements TreeAdapter {
	readonly namespace: StoreNamespace;
	readonly #ns: MemoryJournalNsMap;
	readonly #ledger: MemoryLedger;

	constructor(ns: MemoryJournalNsMap) {
		this.#ns = ns;
		this.#ledger = ledgerOf(ns);
		this.namespace = { kind: "memory", map: ns.map };
	}

	#failedRead(what: string): Unknown | undefined {
		return treeStoreFault().read?.(this.namespace, what)
			? unknown(`the memory ledger read of ${what} failed`)
			: undefined;
	}

	#failedWrite(what: string): Unknown | undefined {
		return treeStoreFault().write?.(this.namespace, what)
			? unknown(`the memory ledger did not confirm the write of ${what}`)
			: undefined;
	}

	canonicalKey(key: string): string {
		return key;
	}

	#incarnation(key: string): string {
		return this.#ns.incarnation(key) ?? UNBOUND;
	}

	/** Innermost first: each held root key `<stem>.jsonl` whose stem plus "/" is a prefix of `key`. */
	#chain(key: string): ScopeChainEntry[] {
		const chain: ScopeChainEntry[] = [];
		for (let index = key.length - 1; index > 0; index--) {
			if (key[index] !== "/") continue;
			const rootKey = `${key.slice(0, index)}.jsonl`;
			const record = this.#ledger.trees.get(rootKey);
			if (!record && this.#ns.incarnation(rootKey) === undefined) continue;
			chain.push(record ? { rootKey, treeId: record.treeId } : { rootKey });
		}
		return chain;
	}

	/** The CAS of every write and check (revision and tree), before anything is written. */
	#casRefusal(writes: readonly TreeWrite[], checks: readonly TreeCheck[]) {
		for (const check of [...writes, ...checks]) {
			const refusal = casRefusal(check, this.#ledger.trees.get(check.rootKey));
			if (refusal) return refusal;
		}
		return undefined;
	}

	/** A cancelled slot holds no journal and the ledger records no publication of it, a deleted one included. */
	#publishedRefusal(checks: readonly UnpublishedCheck[]) {
		for (const { childKey } of checks) {
			if (this.#ns.read(childKey) !== undefined) return publishedRefusal(childKey, "the slot holds a journal");
			if (this.#ledger.receipts.has(childKey)) {
				return publishedRefusal(childKey, "the store committed a publication at the slot");
			}
		}
		return undefined;
	}

	#applyTree(write: TreeWrite): void {
		if (write.next) this.#ledger.trees.set(write.rootKey, structuredClone(write.next));
		else this.#ledger.trees.delete(write.rootKey);
	}

	#applyCapability(childKey: string, next: CapabilityState): void {
		const held = this.#ledger.capabilities.get(childKey);
		// Another producer's live capability holds the slot: this commit does not speak for it.
		if (held && held.capabilityId !== next.capabilityId && held.state === "admitted") return;
		this.#ledger.capabilities.set(childKey, { ...next });
	}

	async readTree(rootKey: string): Promise<TreeRecord | undefined | Unknown> {
		const failed = this.#failedRead(rootKey);
		if (failed) return failed;
		const record = this.#ledger.trees.get(rootKey);
		return record ? structuredClone(record) : undefined;
	}

	async commit(change: TreeChange): Promise<"committed" | NsRefusal | Unknown> {
		const failed = this.#failedWrite(change.operationId);
		if (failed) return failed;
		const refusal =
			this.#casRefusal(change.trees, change.checks ?? []) ?? this.#publishedRefusal(change.unpublished ?? []);
		if (refusal) return refusal;
		for (const write of change.trees) this.#applyTree(write);
		for (const { childKey, next } of change.capabilities ?? []) this.#applyCapability(childKey, next);
		return "committed";
	}

	chainOf(key: string): readonly ScopeChainEntry[] | Unknown {
		return this.#failedRead(key) ?? this.#chain(key);
	}

	async incarnationOf(key: string): Promise<string> {
		return this.#incarnation(key);
	}

	/** C1.1: a reservation kept in the process, as the store is; `reserveCapture` then checks the source. */
	async reserveCapture(source: { readonly key: string }): Promise<string | Unknown> {
		return this.#failedWrite(source.key) ?? this.#ns.reserve(source.key);
	}

	async releaseCapture(token: string): Promise<void> {
		this.#ns.release(token);
	}

	async readCapability(childKey: string): Promise<CapabilityState | undefined | Unknown> {
		return this.#failedRead(childKey) ?? this.#ledger.capabilities.get(childKey);
	}

	async readBody(key: string): Promise<StoredBody | undefined | Unknown> {
		const failed = this.#failedRead(key);
		if (failed) return failed;
		const text = this.#ns.read(key);
		if (text === undefined) return undefined;
		return { bytes: Buffer.from(text, "utf8"), incarnation: this.#incarnation(key) };
	}

	async listMembers(request: {
		readonly prefixes: readonly string[];
		readonly exactKeys: readonly string[];
		readonly dirs: readonly string[];
	}): Promise<MemberListing | Unknown> {
		const failed = this.#failedRead("listing");
		if (failed) return failed;
		const prefixes = [...request.prefixes, ...request.dirs.map(dir => (dir.endsWith("/") ? dir : `${dir}/`))];
		const members: MemberListing["members"][number][] = [];
		for (const key of this.#ns.keys()) {
			const listed = request.exactKeys.includes(key) || prefixes.some(prefix => key.startsWith(prefix));
			if (!listed) continue;
			if (key.endsWith(".jsonl")) {
				const sessionId = sessionIdOfText(this.#ns.read(key) ?? "");
				members.push({ key, form: "live", ...(sessionId ? { sessionId } : {}) });
			} else if (key.endsWith(".jsonl.gz")) {
				members.push({ key, form: "archive" });
			}
		}
		return { members, unreadable: [] };
	}

	async putRetained(input: {
		readonly originKey: string;
		readonly incarnation: string;
		readonly recordBoundary: number;
		readonly bytes: Uint8Array;
		readonly proof: ByteProof;
		readonly capture?: { readonly token: string };
	}): Promise<RetainedRef | NsRefusal | Unknown> {
		const failed = this.#failedWrite("retained");
		if (failed) return failed;
		// C1.1: the reservation and the source, in the step that writes the retention. This store keeps both in the
		// process, so the two reads and the write below cannot be interleaved by another client.
		if (input.capture) {
			if (!this.#ns.held(input.capture.token)) {
				return captureUnprotected(input.originKey, CAPTURE_RESERVATION_LOST);
			}
			if (this.#ns.read(input.originKey) === undefined) {
				return captureUnprotected(input.originKey, CAPTURE_SOURCE_GONE);
			}
		}
		for (const object of this.#ledger.retained.values()) {
			const { ref } = object;
			const same = sameProof(ref.proof, input.proof) && ref.originKey === input.originKey;
			if (same && ref.incarnation === input.incarnation) return ref;
		}
		const ref: RetainedRef = {
			objectId: newId(),
			originKey: input.originKey,
			incarnation: input.incarnation,
			recordBoundary: input.recordBoundary,
			proof: input.proof,
		};
		this.#ledger.retained.set(ref.objectId, { ref, bytes: input.bytes.slice(), refs: new Set() });
		return ref;
	}

	async readRetained(ref: RetainedRef): Promise<Uint8Array | Unknown> {
		const object = this.#ledger.retained.get(ref.objectId);
		if (!object || !sameRef(object.ref, ref) || !sameProof(proofOfBytes(object.bytes), ref.proof)) {
			return unknown(`the retained object ${ref.objectId} is missing or changed`, ref.originKey);
		}
		return object.bytes.slice();
	}

	async addRef(ref: RetainedRef, holder: string): Promise<"added" | NsRefusal | Unknown> {
		const failed = this.#failedWrite(`ref ${ref.objectId}`);
		if (failed) return failed;
		const object = this.#ledger.retained.get(ref.objectId);
		if (!object || !sameRef(object.ref, ref)) {
			return { kind: "changed", path: ref.originKey, reason: `no sealed retained object ${ref.objectId}` };
		}
		object.refs.add(holder);
		return "added";
	}

	async removeRef(ref: RetainedRef, holder: string): Promise<"removed" | Unknown> {
		const failed = this.#failedWrite(`ref ${ref.objectId}`);
		if (failed) return failed;
		this.#ledger.retained.get(ref.objectId)?.refs.delete(holder);
		return "removed";
	}

	async retireRetained(ref: RetainedRef): Promise<"retired" | NsRefusal | Unknown> {
		const { objectId } = ref;
		const failed = this.#failedWrite(`retire ${objectId}`);
		if (failed) return failed;
		const object = this.#ledger.retained.get(objectId);
		if (!object) return { kind: "changed", path: objectId, reason: "no retained object" };
		if (object.refs.size > 0) {
			const holders = [...object.refs].join(", ");
			return { kind: "changed", path: objectId, reason: `the retained object is referenced by ${holders}` };
		}
		this.#ledger.retained.delete(objectId);
		return "retired";
	}

	/** One synchronous update: the L1 check on records read now, the predecessor, the body, the receipt. */
	async commitMutation(input: MutationInput): Promise<MutationReceipt | NsRefusal | Unknown> {
		const failed = this.#failedWrite(input.key);
		if (failed) return failed;
		const { key } = input;
		const current = this.#ns.read(key);
		const chain = this.#chain(key);
		const records = chain.map(entry => ({ rootKey: entry.rootKey, record: this.#ledger.trees.get(entry.rootKey) }));
		const refusal = capabilityRefusal(key, key, records, input.capability);
		if (refusal) return refusal;
		const state = this.#ledger.capabilities.get(key);
		if (chain.length > 0 && state && state.capabilityId === input.capability?.capabilityId) {
			const stateRefusal = capabilityStateRefusal(key, state);
			if (stateRefusal) return stateRefusal;
		}
		if (input.tree) {
			const cas = this.#casRefusal([input.tree], []);
			if (cas) return cas;
		}
		// Occupancy is answered after the capability and the tree, in the order the file adapter answers them.
		if (input.mode === "create" && current !== undefined) return { kind: "occupied", path: key };
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
		} catch {
			return { kind: "changed", path: key, reason: "the bytes are not UTF-8 text" };
		}
		const predecessor = Buffer.from(current ?? "", "utf8");
		this.#ns.append(key, text);
		const committed = Buffer.concat([predecessor, Buffer.from(input.bytes)]);
		const receipt: MutationReceipt = {
			__brand: "MutationReceipt",
			key,
			incarnation: this.#incarnation(key),
			mutationId: newId(),
			predecessor: proofOfBytes(predecessor),
			committed: proofOfBytes(committed),
			recordBoundary: recordBoundaryOf(committed),
		};
		this.#ledger.receipts.set(key, { settled: receipt });
		if (input.tree) this.#applyTree(input.tree);
		if (chain.length > 0 && input.capability && !state) {
			const { producerId, capabilityId } = input.capability;
			this.#ledger.capabilities.set(key, { producerId, capabilityId, state: "admitted" });
		}
		return receipt;
	}

	async readReceipt(key: string): Promise<ReceiptState | undefined | Unknown> {
		return this.#failedRead(key) ?? this.#ledger.receipts.get(key);
	}
}

const adapters = new WeakMap<object, MemoryTreeAdapter>();

/** The tree store of one memory store's backing map: two handles on one map share it; two maps never do. */
export function memoryTreeStore(ns: MemoryJournalNsMap): TreeStore {
	let adapter = adapters.get(ns.map);
	if (!adapter) {
		adapter = new MemoryTreeAdapter(ns);
		adapters.set(ns.map, adapter);
	}
	return storeOf(adapter);
}
