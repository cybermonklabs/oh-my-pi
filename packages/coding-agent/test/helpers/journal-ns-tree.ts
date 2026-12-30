/**
 * Fixtures for the tree-ledger rows: one interface over the file store (a ready domain in a scratch directory), the
 * memory store (one `MemorySessionStorage`) and a keyed store (an `IndexedSessionStorage` on SQL or Redis), so each
 * row runs on every store.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	bindWriter,
	classifySlotScope,
	commitJournalMutation,
	createInitializedDirectory,
	type DirectoryRef,
	isRefusal,
	type MutationReceipt,
	type NsRefusal,
	type ProducerCapability,
	proofOfBytes,
	publishAbsent,
	releaseStage,
	reserveCapture,
	resolveDirectory,
	retainFrontier,
	type RetainedRef,
	retireOwned,
	type SlotScope,
	selectForDelete,
	type TreeStore,
	treeStoreFor,
	tryWithGates,
	type Unknown,
} from "../../src/session/journal-ns";
import { publishAbsentForRebind } from "../../src/session/journal-ns/publish";
import { __setTreeStoreFaultForTests, adapterOf } from "../../src/session/journal-ns/tree/store";
import type { IndexedSessionStorage } from "../../src/session/indexed-session-storage";
import { FileSessionStorage, MemorySessionStorage, type SessionStorage } from "../../src/session/session-storage";
import { encodeSpendSidecar } from "../../src/session/session-spend";
import { allocationLines, mutableFamily, publishJournal, reserved, sealedStage, tmpDomain } from "./journal-ns";

export type ManagedChild = Extract<SlotScope, { readonly kind: "managed-child" }>;

export interface PublishedChild {
	readonly incarnation: string;
	/** The storage receipt of the first publication (file: built from the publication receipt). */
	readonly receipt: MutationReceipt;
}

export interface TreeFixture {
	readonly kind: "file" | "memory" | "keyed";
	readonly store: TreeStore;
	readonly storage: SessionStorage;
	/** A key under the fixture's bucket (file: its ready domain). */
	key(...parts: string[]): string;
	/** Publish a standalone or root journal with no capability; returns its incarnation. */
	put(key: string, text: string): Promise<string>;
	/** Let `rootKey`'s artifact directory hold children (file: a ready domain; memory: nothing to do). */
	nest(rootKey: string): Promise<void>;
	/** The slot scope of `key`; a refusal or unknown fails the row. */
	scopeOf(key: string): SlotScope;
	/** A managed child's first publication with `admission` (file: `publishAbsent` under every scope's gate). */
	publishChild(
		key: string,
		text: string,
		admission: ProducerCapability | undefined,
		rebindOperationId?: string,
	): Promise<PublishedChild | NsRefusal | Unknown>;
	read(key: string): Promise<string | undefined>;
	/** Publish a valid summary of `cost` for the journal's current state. */
	setSpend(key: string, cost: number): Promise<void>;
	/** Append raw bytes behind the store's back (a summary no longer matches). */
	appendRaw(key: string, text: string): Promise<void>;
	/**
	 * Delete a journal through the store's own delete (file: a module delete under a maintenance binding, taken with
	 * `admission` for a managed child).
	 */
	removeJournal(key: string, sessionId: string, admission?: ProducerCapability): Promise<void>;
	/** Make the next read of `rootKey`'s tree record fail (file: a truncated record; memory: the read seam). */
	breakRecord(rootKey: string): Promise<void>;
	remove(): Promise<void>;
}

export function header(sessionId: string): string {
	return `${JSON.stringify({ type: "session", id: sessionId })}\n`;
}

export function record(text: string): string {
	return `${JSON.stringify({ type: "message", text })}\n`;
}

function sessionIdOf(text: string): string {
	const value = JSON.parse(text.split("\n", 1)[0]!) as { id: string };
	return value.id;
}

/** A root journal's artifact directory or key prefix. */
export function stem(rootKey: string): string {
	return rootKey.replace(/\.jsonl$/, "");
}

export async function capture(fx: TreeFixture, key: string, incarnation: string, text: string): Promise<RetainedRef> {
	const bytes = Buffer.from(text);
	const reservation = await reserveCapture(fx.store, { key, incarnation, version: proofOfBytes(bytes) });
	if (!("__brand" in reservation)) throw new Error(`no capture: ${JSON.stringify(reservation)}`);
	const ref = await retainFrontier(
		reservation,
		(async function* () {
			yield bytes;
		})(),
	);
	if (isRefusal(ref)) throw new Error(`not retained: ${JSON.stringify(ref)}`);
	return ref;
}

function expectScope(scope: SlotScope | NsRefusal | Unknown, key: string): SlotScope {
	if (isRefusal(scope) || scope.kind === "unknown") throw new Error(`${key} not classified: ${JSON.stringify(scope)}`);
	return scope;
}

/** The record file of `name`'s slot in the domain `dir`. */
export function treeRecordFile(dir: string, name: string): string {
	for (const text of allocationLines(dir)) {
		const entry = JSON.parse(text) as { slotKey: string; slotId: string };
		if (entry.slotKey === name) return path.join(dir, ".omp-ns", "trees", entry.slotId);
	}
	throw new Error(`${name} is not allocated in ${dir}`);
}

/** The intent copies left in a domain's `tree-intents/`. */
export function intentCopies(dir: string): string[] {
	try {
		return fs.readdirSync(path.join(dir, ".omp-ns", "tree-intents"));
	} catch {
		return [];
	}
}

/** The gate refs of every scope directory a managed child's commit must hold. */
export function scopeDirRefs(scope: SlotScope): DirectoryRef[] {
	if (scope.kind === "standalone") return [];
	return scope.chain.map(entry => {
		const ref = resolveDirectory(path.dirname(entry.rootKey), "mutate");
		if (isRefusal(ref)) throw new Error(`no ref: ${JSON.stringify(ref)}`);
		return ref;
	});
}

export function fileFixture(): TreeFixture {
	const domain = tmpDomain();
	const storage = new FileSessionStorage();
	const store = treeStoreFor(storage);
	if (isRefusal(store)) throw new Error("no file tree store");
	return {
		kind: "file",
		store,
		storage,
		key: (...parts) => path.join(domain.dir, ...parts),
		put: async (key, text) => publishJournal(key, sessionIdOf(text), text).incarnation!,
		async nest(rootKey) {
			const status = createInitializedDirectory(stem(rootKey), "sessions");
			if (isRefusal(status)) throw new Error(`not nested: ${JSON.stringify(status)}`);
		},
		scopeOf: key => expectScope(classifySlotScope(mutableFamily(key)), key),
		async publishChild(key, text, admission, rebindOperationId) {
			const family = mutableFamily(key);
			const sessionId = sessionIdOf(text);
			const scope = expectScope(classifySlotScope(family), key);
			const reservation = reserved(sessionId);
			const sealed = sealedStage(family, text);
			try {
				const intent = {
					kind: "journal" as const,
					sessionId,
					reservation,
					reason: "carry" as const,
					...(admission ? { admission } : {}),
				};
				const published = tryWithGates([family, ...scopeDirRefs(scope)], gates =>
					rebindOperationId
						? publishAbsentForRebind(gates, family, sealed, intent, rebindOperationId)
						: publishAbsent(gates, family, sealed, intent),
				);
				if (isRefusal(published)) return published;
				const childKey = scope.kind === "managed-child" ? scope.childKey : key;
				return {
					incarnation: published.incarnation!,
					receipt: {
						__brand: "MutationReceipt",
						key: childKey,
						incarnation: published.incarnation!,
						mutationId: published.installation!,
						predecessor: proofOfBytes(new Uint8Array(0)),
						committed: published.proof,
						recordBoundary: Buffer.byteLength(text),
					},
				};
			} finally {
				releaseStage(sealed);
				reservation.release();
			}
		},
		read: async key => (fs.existsSync(key) ? fs.readFileSync(key, "utf8") : undefined),
		async setSpend(key, cost) {
			const stat = fs.statSync(key, { bigint: true });
			const sidecar = encodeSpendSidecar(cost, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
			});
			fs.writeFileSync(`${key}.spend`, sidecar!);
		},
		async appendRaw(key, text) {
			// A published journal is read-only; open it for this one append and close it again.
			const { mode } = fs.statSync(key);
			fs.chmodSync(key, mode | 0o200);
			fs.appendFileSync(key, text);
			fs.chmodSync(key, mode);
		},
		async removeJournal(key, sessionId, admission) {
			const selection = await selectForDelete(key, sessionId);
			if (isRefusal(selection)) throw new Error(`no delete selection: ${JSON.stringify(selection)}`);
			const held = reserved(sessionId);
			try {
				const writer = await bindWriter({
					path: key,
					sessionId,
					reservation: held,
					mode: "maintenance",
					...(admission ? { admission } : {}),
				});
				if (isRefusal(writer)) throw new Error(`not bound: ${JSON.stringify(writer)}`);
				const retired = tryWithGates([mutableFamily(key)], gates =>
					retireOwned(gates, writer, { kind: "delete", selection }),
				);
				if (isRefusal(retired)) throw new Error(`not deleted: ${JSON.stringify(retired)}`);
			} finally {
				held.release();
			}
		},
		async breakRecord(rootKey) {
			const file = treeRecordFile(path.dirname(rootKey), path.basename(rootKey));
			const text = fs.readFileSync(file, "utf8");
			fs.writeFileSync(file, text.slice(0, Math.floor(text.length / 2)));
		},
		remove: async () => domain.remove(),
	};
}

/** A managed child's first publication as the store's own mutation commit (memory, keyed; SQL refuses it until C1e). */
async function committedChild(
	store: TreeStore,
	key: string,
	text: string,
	admission: ProducerCapability | undefined,
): Promise<PublishedChild | NsRefusal | Unknown> {
	const capability: ProducerCapability = admission ?? {
		__brand: "ProducerCapability",
		producerId: "never-admitted",
		capabilityId: "never-admitted",
		childKey: key,
		scopes: [],
	};
	const receipt = await commitJournalMutation(store, key, Buffer.from(text), capability);
	if ("kind" in receipt) return receipt;
	return { incarnation: receipt.incarnation, receipt };
}

export function memoryFixture(storage = new MemorySessionStorage()): TreeFixture {
	const store = treeStoreFor(storage);
	if (isRefusal(store)) throw new Error("no memory tree store");
	return {
		kind: "memory",
		store,
		storage,
		key: (...parts) => ["bucket", ...parts].join("/"),
		async put(key, text) {
			storage.writeTextSync(key, text);
			return storage.journalNsMap().incarnation(key)!;
		},
		async nest() {},
		scopeOf: key => expectScope(classifySlotScope({ store, key }), key),
		publishChild: (key, text, admission) => committedChild(store, key, text, admission),
		read: async key => (storage.existsSync(key) ? storage.readTextSync(key) : undefined),
		async setSpend(key, cost) {
			storage.writeTextSync(key, storage.readTextSync(key), { spendCost: cost });
		},
		appendRaw: async (key, text) => storage.appendSync(key, text),
		removeJournal: key => storage.unlink(key),
		async breakRecord(rootKey) {
			__setTreeStoreFaultForTests({ read: (_namespace, what) => what === rootKey || what === "listing" });
		},
		remove: async () => __setTreeStoreFaultForTests(undefined),
	};
}

/**
 * A keyed store's fixture: `storage` loaded every key when it opened, and `dispose` frees its store. Each fixture keys
 * under a bucket of its own, so fixtures on one database never share a key.
 */
export function keyedFixture(storage: IndexedSessionStorage, dispose: () => Promise<void>): TreeFixture {
	const store = treeStoreFor(storage);
	if (isRefusal(store)) throw new Error(`no keyed tree store: ${JSON.stringify(store)}`);
	const adapter = adapterOf(store);
	if (isRefusal(adapter)) throw new Error("the keyed tree store has no adapter");
	const bucket = `bucket-${randomUUID().slice(0, 8)}`;
	const append = async (key: string, text: string) => {
		const writer = storage.openWriter(key);
		await writer.append(text);
		await writer.close();
	};
	return {
		kind: "keyed",
		store,
		storage,
		key: (...parts) => [bucket, ...parts].join("/"),
		async put(key, text) {
			await storage.writeText(key, text);
			const incarnation = await adapter.incarnationOf(key);
			if (typeof incarnation !== "string") throw new Error(`no incarnation: ${JSON.stringify(incarnation)}`);
			return incarnation;
		},
		async nest() {},
		scopeOf: key => expectScope(classifySlotScope({ store, key }), key),
		publishChild: (key, text, admission) => committedChild(store, key, text, admission),
		read: async key => (storage.presenceSync(key) === "present" ? storage.readText(key) : undefined),
		async setSpend(key, cost) {
			storage.writeTextSync(key, await storage.readText(key), { spendCost: cost });
			await storage.drain(key);
		},
		appendRaw: append,
		async removeJournal(key) {
			await storage.unlink(key);
			await storage.drain(key);
		},
		async breakRecord(rootKey) {
			__setTreeStoreFaultForTests({ read: (_namespace, what) => what === rootKey || what === "listing" });
		},
		async remove() {
			__setTreeStoreFaultForTests(undefined);
			await dispose();
		},
	};
}

export const TREE_FIXTURES = [
	["file", async () => fileFixture()],
	["memory", async () => memoryFixture()],
] as const;
