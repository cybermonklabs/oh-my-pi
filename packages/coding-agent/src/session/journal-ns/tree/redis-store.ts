/**
 * The tree ledger's Redis adapter (build plan Task 12, design Part 2 I). The namespace is the database and the key
 * prefix; every key is the exact string the session store keys by. Each change is one script. Redis does not roll a
 * script's earlier writes back when a later command fails, so a script that writes more than one key first records
 * its writes as an intent in the tree-intents hash, and every script rolls forward each intent that names a key it
 * declared before it reads anything. A managed child's body mutation is one script too: the L1 check runs on chain
 * records whose revisions and capability state the script finds unchanged, with the predecessor and the receipt.
 */
import { randomBytes } from "node:crypto";
import type { RedisTreeBackend, RedisTreeReply } from "../../redis-session-storage";
import type { NsRefusal, Unknown } from "../errors";
import { journalNsHooks } from "../hooks";
import { type ByteProof, proofOfBytes, sameProof } from "../proof";
import { parseTreeRecord } from "./file-store";
import {
	capabilityRefusal,
	capabilityStateRefusal,
	CAPTURE_RESERVATION_LOST,
	CAPTURE_SOURCE_GONE,
	captureUnprotected,
	identityOf,
	isCapabilityState,
	type KeyedJournalNs,
	keyedChain,
	keyedIncarnation,
	keyedMembers,
	type MemberListing,
	type MutationInput,
	publishedRefusal,
	type ReceiptState,
	recordBoundaryOf,
	type StoredBody,
	staleStamps,
	storeOf,
	TREE_REPEATS,
	type TreeAdapter,
	type TreeChange,
	treeStamp,
	treeStoreFault,
	UNBOUND,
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

/** The retained object's identity as its hash keeps it: what a reference must name exactly. */
function retainedMeta(ref: Omit<RetainedRef, "objectId">): string {
	const { originKey, incarnation, recordBoundary, proof } = ref;
	return JSON.stringify({ originKey, incarnation, recordBoundary, proof });
}

class RedisTreeAdapter implements TreeAdapter {
	readonly namespace: StoreNamespace;
	readonly #ns: KeyedJournalNs;
	readonly #redis: RedisTreeBackend;
	/** Root keys this client has seen a record for, with their tree IDs: chain candidates, never authority. */
	readonly #roots = new Map<string, string>();

	constructor(ns: KeyedJournalNs, redis: RedisTreeBackend) {
		this.#ns = ns;
		this.#redis = redis;
		this.namespace = redis.namespace;
	}

	#failedRead(what: string): Unknown | undefined {
		return treeStoreFault().read?.(this.namespace, what) ? unknown(`the Redis read of ${what} failed`) : undefined;
	}

	#failedWrite(what: string): Unknown | undefined {
		return treeStoreFault().write?.(this.namespace, what)
			? unknown(`Redis did not confirm the write of ${what}`)
			: undefined;
	}

	#problem(what: string, error: unknown): Unknown {
		return unknown(`the Redis ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	/**
	 * Run a tree script, declaring each key a pending intent names that the call did not, until the script answers
	 * or {@link TREE_REPEATS} discoveries kept finding new keys (`busy`).
	 */
	async #declaring(
		path: string,
		run: (extra: readonly string[]) => Promise<RedisTreeReply>,
	): Promise<Exclude<RedisTreeReply, { kind: "undeclared" }> | NsRefusal | Unknown> {
		const extra = new Set<string>();
		for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
			let reply: RedisTreeReply;
			try {
				reply = await run([...extra]);
			} catch (error) {
				return this.#problem(`script on ${path}`, error);
			}
			if (reply.kind !== "undeclared") return reply;
			for (const key of reply.keys) extra.add(key);
		}
		return { kind: "busy", path };
	}

	#record(rootKey: string, text: string): TreeRecord | undefined | Unknown {
		if (text === "") {
			this.#roots.delete(rootKey);
			return undefined;
		}
		const record = parseTreeRecord(text);
		if (!record || record.root.key !== rootKey) return unknown(`the tree record of ${rootKey} is malformed`, rootKey);
		this.#roots.set(rootKey, record.treeId);
		return record;
	}

	#capability(text: string): CapabilityState | undefined | Unknown {
		if (text === "") return undefined;
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			return unknown("a capability state is malformed");
		}
		return isCapabilityState(value) ? value : unknown("a capability state is malformed");
	}

	/** The records of `rootKeys` and the capability of `childKey`, after every pending intent naming them. */
	async #read(
		rootKeys: readonly string[],
		childKey?: string,
	): Promise<
		| { records: (TreeRecord | undefined)[]; capability: CapabilityState | undefined; held: string }
		| NsRefusal
		| Unknown
	> {
		const reply = await this.#declaring(childKey ?? rootKeys[0] ?? "", extra =>
			this.#redis.treeCas({
				operationId: "",
				trees: rootKeys.map(rootKey => ({ rootKey, expected: "-1", next: "=" })),
				receipts: childKey === undefined ? [] : [{ key: childKey, next: "", unpublished: false }],
				extra,
			}),
		);
		if (reply.kind === "stale" || reply.kind === "moved" || reply.kind === "published") {
			return unknown(`a read answered ${reply.kind}`);
		}
		if (reply.kind !== "ok") return reply;
		const { trees, receipts } = reply;
		const records: (TreeRecord | undefined)[] = [];
		for (const [index, rootKey] of rootKeys.entries()) {
			const record = this.#record(rootKey, trees[index] ?? "");
			if (record && !("format" in record)) return record;
			records.push(record);
		}
		const held = receipts[0] ?? "";
		const capability = this.#capability(held);
		if (capability && "kind" in capability) return capability;
		return { records, capability, held };
	}

	canonicalKey(key: string): string | NsRefusal {
		// A lone surrogate has no UTF-8 spelling: the key Redis would store is another key's.
		if (!key.isWellFormed()) return { kind: "unsupported", path: key, reason: "a key holds a lone surrogate" };
		// The capture and spend field names of the generation hash are NUL-delimited: a NUL in a key collides.
		if (key.includes("\0")) return { kind: "unsupported", path: key, reason: "a key holds a NUL character" };
		return key;
	}

	chainOf(key: string): readonly ScopeChainEntry[] | Unknown {
		return this.#failedRead(key) ?? keyedChain(this.#ns, this.#roots, key);
	}

	async readTree(rootKey: string): Promise<TreeRecord | undefined | NsRefusal | Unknown> {
		const failed = this.#failedRead(rootKey);
		if (failed) return failed;
		const read = await this.#read([rootKey]);
		if ("kind" in read) return read;
		return read.records[0];
	}

	async commit(change: TreeChange): Promise<"committed" | NsRefusal | Unknown> {
		const failed = this.#failedWrite(change.operationId);
		if (failed) return failed;
		const trees = [
			...change.trees.map(write => ({
				rootKey: write.rootKey,
				expected: treeStamp(write),
				next: write.next ? JSON.stringify(write.next) : "",
			})),
			...(change.checks ?? []).map(check => ({ rootKey: check.rootKey, expected: treeStamp(check), next: "=" })),
		];
		const receipts = (change.capabilities ?? []).map(({ childKey, next }) => ({
			key: childKey,
			next: JSON.stringify(next),
			unpublished: change.unpublished?.some(check => check.childKey === childKey) ?? false,
		}));
		for (const { childKey } of change.unpublished ?? []) {
			if (receipts.some(receipt => receipt.key === childKey)) continue;
			receipts.push({ key: childKey, next: "", unpublished: true });
		}
		const reply = await this.#declaring(change.operationId, extra =>
			this.#redis.treeCas({ operationId: change.operationId, trees, receipts, extra }),
		);
		if (reply.kind === "stale") {
			const rootKey = trees.find(tree => this.#redis.treeKey(tree.rootKey) === reply.key)?.rootKey ?? reply.key;
			return staleStamps(rootKey, reply.expected, reply.found);
		}
		if (reply.kind === "published") {
			const key = receipts.find(receipt => reply.key.endsWith(`receipt:${receipt.key}`))?.key ?? reply.key;
			return publishedRefusal(key, "the store holds a receipt of its publication");
		}
		if (reply.kind !== "ok") return reply.kind === "moved" ? unknown("a tree commit answered moved") : reply;
		for (const write of change.trees) {
			if (write.next) this.#roots.set(write.rootKey, write.next.treeId);
			else this.#roots.delete(write.rootKey);
		}
		return "committed";
	}

	async #body(key: string): Promise<string | undefined | Unknown> {
		const failed = this.#failedRead(key);
		if (failed) return failed;
		try {
			return await this.#ns.readStored(key);
		} catch (error) {
			return this.#problem(`read of ${key}`, error);
		}
	}

	async incarnationOf(key: string): Promise<string | Unknown> {
		const text = await this.#body(key);
		if (typeof text === "object") return text;
		return text === undefined ? UNBOUND : keyedIncarnation(key, text);
	}

	/** C1.1: a field of the generation hash (see `CAPTURE_SCRIPT`); `reserveCapture` then checks the source. */
	async reserveCapture(source: { readonly key: string }): Promise<string | Unknown> {
		const failed = this.#failedWrite(`the capture reservation of ${source.key}`);
		if (failed) return failed;
		try {
			return await this.#redis.reserveCapture(source.key);
		} catch (error) {
			return this.#problem(`capture reservation of ${source.key}`, error);
		}
	}

	async releaseCapture(token: string): Promise<void> {
		try {
			await this.#redis.releaseCapture(token);
		} catch {
			// Its renewals stopped: the reservation expires.
		}
	}

	captureHeld(token: string): boolean {
		return this.#redis.captureHeld(token);
	}

	async readCapability(childKey: string): Promise<CapabilityState | undefined | NsRefusal | Unknown> {
		const failed = this.#failedRead(childKey);
		if (failed) return failed;
		const read = await this.#read([], childKey);
		return "kind" in read ? read : read.capability;
	}

	async readBody(key: string): Promise<StoredBody | undefined | Unknown> {
		const text = await this.#body(key);
		if (typeof text === "object" || text === undefined) return text;
		return { bytes: Buffer.from(text, "utf8"), incarnation: keyedIncarnation(key, text) };
	}

	async listMembers(request: {
		readonly prefixes: readonly string[];
		readonly exactKeys: readonly string[];
		readonly dirs: readonly string[];
	}): Promise<MemberListing | Unknown> {
		const failed = this.#failedRead("listing");
		if (failed) return failed;
		try {
			return await keyedMembers(this.#ns, request);
		} catch (error) {
			return this.#problem("listing", error);
		}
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
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
		} catch {
			return { kind: "changed", path: input.originKey, reason: "the retained bytes are not UTF-8 text" };
		}
		const ref: RetainedRef = {
			objectId: randomBytes(16).toString("hex"),
			originKey: input.originKey,
			incarnation: input.incarnation,
			recordBoundary: input.recordBoundary,
			proof: input.proof,
		};
		let answer: string;
		try {
			// C1.1: with a capture, the script reads the reservation and the source before it writes anything.
			answer = await this.#redis.retainedPut(
				ref.objectId,
				retainedMeta(ref),
				text,
				input.capture ? { path: input.originKey, token: input.capture.token } : undefined,
			);
		} catch (error) {
			return this.#problem("retained write", error);
		}
		if (answer === "lost") return captureUnprotected(input.originKey, CAPTURE_RESERVATION_LOST);
		if (answer === "gone") return captureUnprotected(input.originKey, CAPTURE_SOURCE_GONE);
		if (answer === "exists") return unknown(`the retained object ${ref.objectId} exists`, input.originKey);
		if (answer !== "ok") return unknown(`the retained write answered ${answer}`, input.originKey);
		return ref;
	}

	async readRetained(ref: RetainedRef): Promise<Uint8Array | Unknown> {
		let stored: { meta: string; text: string } | undefined;
		try {
			stored = await this.#redis.retainedRead(ref.objectId);
		} catch (error) {
			return this.#problem(`read of retained object ${ref.objectId}`, error);
		}
		if (!stored || stored.meta !== retainedMeta(ref)) {
			return unknown(`the retained object ${ref.objectId} is missing or changed`, ref.originKey);
		}
		const bytes = Buffer.from(stored.text, "utf8");
		if (!sameProof(proofOfBytes(bytes), ref.proof)) {
			return unknown(`the retained object ${ref.objectId} does not hold its proof's bytes`, ref.originKey);
		}
		return new Uint8Array(bytes);
	}

	async #reference(ref: RetainedRef, op: "add" | "remove" | "retire", holder: string): Promise<string[] | Unknown> {
		const failed = this.#failedWrite(`${op} ${ref.objectId}`);
		if (failed) return failed;
		try {
			return await this.#redis.retainedRef(ref.objectId, op, retainedMeta(ref), holder);
		} catch (error) {
			return this.#problem(`${op} of retained object ${ref.objectId}`, error);
		}
	}

	async addRef(ref: RetainedRef, holder: string): Promise<"added" | NsRefusal | Unknown> {
		const reply = await this.#reference(ref, "add", holder);
		if (!Array.isArray(reply)) return reply;
		if (reply[0] === "added") return "added";
		return { kind: "changed", path: ref.originKey, reason: `no sealed retained object ${ref.objectId}` };
	}

	async removeRef(ref: RetainedRef, holder: string): Promise<"removed" | Unknown> {
		const reply = await this.#reference(ref, "remove", holder);
		return Array.isArray(reply) ? "removed" : reply;
	}

	async retireRetained(ref: RetainedRef): Promise<"retired" | NsRefusal | Unknown> {
		const reply = await this.#reference(ref, "retire", "");
		if (!Array.isArray(reply)) return reply;
		const [answer, ...holders] = reply;
		if (answer === "retired") return "retired";
		if (answer === "missing") return { kind: "changed", path: ref.objectId, reason: "no retained object" };
		return {
			kind: "changed",
			path: ref.objectId,
			reason: `the retained object is referenced by ${holders.join(", ")}`,
		};
	}

	/**
	 * One script: every pending intent naming its keys rolled forward; the revision of every enclosing root key (0
	 * when it has no record, so a tree made at a root the local index did not list since makes the check run again)
	 * and the child's capability state as the L1 check read them; the body still the predecessor this call read (its
	 * length and its write generation); then the pending receipt, the append, the tree write, and the settled receipt.
	 */
	async commitMutation(input: MutationInput): Promise<MutationReceipt | NsRefusal | Unknown> {
		const failed = this.#failedWrite(input.key);
		if (failed) return failed;
		const { key, chain, capability } = input;
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
		} catch {
			return { kind: "changed", path: key, reason: "the bytes are not UTF-8 text" };
		}
		const rootKeys: string[] = [];
		for (let index = key.length - 1; index > 0; index--) {
			if (key[index] === "/") rootKeys.push(`${key.slice(0, index)}.jsonl`);
		}
		const listed = new Set(chain.map(entry => entry.rootKey));
		for (let attempt = 0; attempt < TREE_REPEATS; attempt++) {
			const read = await this.#read(rootKeys, key);
			if ("kind" in read) return read;
			const records = rootKeys.flatMap((rootKey, index) => {
				const record = read.records[index];
				return listed.has(rootKey) || record ? [{ rootKey, record }] : [];
			});
			const refusal = capabilityRefusal(key, key, records, capability);
			if (refusal) return refusal;
			const state = read.capability;
			if (records.length > 0 && state && state.capabilityId === capability?.capabilityId) {
				const stateRefusal = capabilityStateRefusal(key, state);
				if (stateRefusal) return stateRefusal;
			}
			journalNsHooks().treeStep?.("admission-checked", key);
			const admitted =
				records.length > 0 && capability && !state
					? JSON.stringify({
							producerId: capability.producerId,
							capabilityId: capability.capabilityId,
							state: "admitted",
						} satisfies CapabilityState)
					: "";
			let outcome: MutationReceipt | RedisTreeReply | NsRefusal | Unknown;
			try {
				outcome = await this.#ns.commit<MutationReceipt | RedisTreeReply | NsRefusal | Unknown>(
					key,
					async mtimeMs => {
						let before: { readonly text: string; readonly generation: string } | undefined;
						try {
							before = await this.#redis.bodyWithGeneration(key);
						} catch (error) {
							return { result: this.#problem(`read of ${key}`, error) };
						}
						journalNsHooks().treeStep?.("predecessor-read", key);
						if (input.mode === "create" && before !== undefined) {
							return { result: { kind: "occupied", path: key } satisfies NsRefusal };
						}
						const predecessor = Buffer.from(before?.text ?? "", "utf8");
						const committed = Buffer.concat([predecessor, Buffer.from(input.bytes)]);
						const receipt: MutationReceipt = {
							__brand: "MutationReceipt",
							key,
							incarnation: keyedIncarnation(key, committed.toString("utf8")),
							mutationId: randomBytes(16).toString("hex"),
							predecessor: proofOfBytes(predecessor),
							committed: proofOfBytes(committed),
							recordBoundary: recordBoundaryOf(committed),
						};
						const reply = await this.#declaring(key, extra =>
							this.#redis.commitMutation(
								{
									path: key,
									line: text,
									// Each enclosing record as the L1 check read it: its revision and its tree.
									chain: rootKeys.map((rootKey, index) => {
										const record = read.records[index];
										const check = record
											? { rootKey, expected: record.revision, expectedTree: identityOf(record) }
											: { rootKey, expected: 0 };
										return { rootKey, expected: treeStamp(check) };
									}),
									tree: input.tree && {
										rootKey: input.tree.rootKey,
										expected: treeStamp(input.tree),
										next: input.tree.next ? JSON.stringify(input.tree.next) : "",
									},
									capability: read.held,
									predecessor: { length: predecessor.length, generation: before?.generation ?? "" },
									mutationId: receipt.mutationId,
									receipt: JSON.stringify(receipt),
									admitted,
									extra,
								},
								mtimeMs,
							),
						);
						if (reply.kind === "ok") return { result: receipt, size: reply.length };
						return { result: reply };
					},
				);
			} catch (error) {
				// A failed turn on the path (a queued write before this one failed) is an answer, never a throw.
				return this.#problem(`commit on ${key}`, error);
			}
			if (!("kind" in outcome) || outcome.kind !== "stale") {
				if ("__brand" in outcome && input.tree?.next) this.#roots.set(input.tree.rootKey, input.tree.next.treeId);
				if ("kind" in outcome && outcome.kind === "moved") {
					return { kind: "changed", path: key, reason: "the body changed since its predecessor was read" };
				}
				return outcome as MutationReceipt | NsRefusal | Unknown;
			}
			// The tree write's own revision lost: the caller decides again. A chain record or the capability state
			// changed since the L1 check read them: the check runs again on what holds now.
			if (input.tree && outcome.key === this.#redis.treeKey(input.tree.rootKey)) {
				return staleStamps(input.tree.rootKey, outcome.expected, outcome.found);
			}
		}
		return { kind: "busy", path: key };
	}

	async readReceipt(key: string): Promise<ReceiptState | undefined | Unknown> {
		const failed = this.#failedRead(key);
		if (failed) return failed;
		let receipt: { pending?: string; settled?: string };
		try {
			receipt = await this.#redis.receipt(key);
		} catch (error) {
			return this.#problem(`read of ${key}'s receipt`, error);
		}
		if (receipt.pending === undefined && receipt.settled === undefined) return undefined;
		return {
			...(receipt.pending !== undefined ? { pending: receipt.pending } : {}),
			...(receipt.settled !== undefined ? { settled: JSON.parse(receipt.settled) as MutationReceipt } : {}),
		};
	}
}

const stores = new WeakMap<KeyedJournalNs, TreeStore>();

/** The tree store of one Redis session store: every handle on the store shares it. */
export function redisTreeStore(ns: KeyedJournalNs, redis: RedisTreeBackend): TreeStore {
	let store = stores.get(ns);
	if (!store) {
		store = storeOf(new RedisTreeAdapter(ns, redis));
		stores.set(ns, store);
	}
	return store;
}
