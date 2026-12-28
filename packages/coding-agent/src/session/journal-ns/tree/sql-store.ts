/**
 * The tree ledger's SQL adapter (build plan Task 11, design Part 2 I): SQLite, PostgreSQL and MySQL. The namespace is
 * the database and the session table; every key is the exact string the session table keys by (MySQL refuses the
 * spellings its primary key cannot tell apart). Each change is one transaction of the session store (`BEGIN IMMEDIATE`
 * on SQLite, rows locked `FOR UPDATE` in key order on PostgreSQL and MySQL) that rolls back as a whole, so it needs no
 * intent and no mark. A managed child's body mutation waits for the SQL revision base (C1e) and is refused
 * `sql-revision-pending` here, writing nothing.
 */
import { createHash, randomBytes } from "node:crypto";
import { utf8PartEnd } from "../../session-staging";
import type { SqlSessionStorageResult, SqlSessionStorageTransaction, SqlTreeBackend } from "../../sql-session-storage";
import type { NsRefusal, Unknown } from "../errors";
import { type ByteProof, proofOfBytes, sameProof } from "../proof";
import { parseTreeRecord } from "./file-store";
import {
	type KeyedJournalNs,
	type MemberListing,
	type ReceiptState,
	type StoredBody,
	sessionIdOfText,
	staleRevision,
	storeOf,
	type TreeAdapter,
	type TreeChange,
	treeStoreFault,
	unknown,
} from "./store";
import type {
	CapabilityState,
	MutationReceipt,
	RetainedRef,
	ScopeChainEntry,
	StoreNamespace,
	TreeStore,
} from "./types";

/** A statement's rows as the adapter reads them, with MySQL's count of the rows a write changed. */
type SqlRows = Record<string, unknown>[] & Pick<SqlSessionStorageResult, "affectedRows">;

/** The longest retained part, in bytes: a part ends on a character boundary at or before it. */
const PART_BYTES = 256 * 1024;

/** A commit's revision check lost: thrown inside the transaction so it rolls back, answered as `changed`. */
class StaleTree extends Error {
	constructor(
		readonly rootKey: string,
		readonly expected: number,
		readonly found: number,
	) {
		super(`stale tree record ${rootKey}`);
	}
}

/** A retained object's reference check failed inside its transaction. */
class RetainedRefused extends Error {
	constructor(readonly refusal: NsRefusal) {
		super(refusal.kind);
	}
}

/** The keyed incarnation of a body: its exact key and its first stored record (the header), digested. */
function keyedIncarnation(key: string, text: string): string {
	const end = text.indexOf("\n");
	const header = end < 0 ? text : text.slice(0, end + 1);
	return createHash("sha256").update(key).update("\0").update(header).digest("hex").slice(0, 32);
}

/** `bytes` split into parts of at most {@link PART_BYTES}, each ending on a UTF-8 character boundary. */
function partsOf(bytes: Uint8Array): { start: number; content: string }[] {
	const parts: { start: number; content: string }[] = [];
	for (let start = 0, end = 0; start < bytes.length; start = end) {
		end = utf8PartEnd(bytes, start, PART_BYTES);
		parts.push({ start, content: Buffer.from(bytes.subarray(start, end)).toString("utf8") });
	}
	return parts;
}

class SqlTreeAdapter implements TreeAdapter {
	readonly namespace: StoreNamespace;
	readonly #ns: KeyedJournalNs;
	readonly #sql: SqlTreeBackend;
	/** Root keys this client has seen a record for, with their tree IDs: chain candidates, never authority. */
	readonly #roots = new Map<string, string>();

	constructor(ns: KeyedJournalNs) {
		this.#ns = ns;
		this.#sql = ns.tree;
		this.namespace = ns.tree.namespace;
	}

	/** `template` with `@name` rendered as the dialect's placeholders, and its values in binding order. */
	#run(executor: SqlSessionStorageTransaction, template: string, values: Record<string, unknown>): Promise<SqlRows> {
		const params: string[] = [];
		const adapter = this.#sql.adapter;
		const sql = template.replace(/@(\w+)/g, (_marker, name: string) => {
			if (adapter === "mysql") {
				params.push(name);
				return "?";
			}
			let index = params.indexOf(name);
			if (index < 0) index = params.push(name) - 1;
			return adapter === "postgres" ? `$${index + 1}` : `?${index + 1}`;
		});
		return executor.unsafe(
			sql,
			params.map(name => values[name]),
		) as Promise<SqlRows>;
	}

	get #lock(): string {
		return this.#sql.adapter === "sqlite" ? "" : " FOR UPDATE";
	}

	#failedRead(what: string): Unknown | undefined {
		return treeStoreFault().read?.(this.namespace, what) ? unknown(`the SQL read of ${what} failed`) : undefined;
	}

	#failedWrite(what: string): Unknown | undefined {
		return treeStoreFault().write?.(this.namespace, what)
			? unknown(`the SQL store did not confirm the write of ${what}`)
			: undefined;
	}

	#problem(what: string, error: unknown): Unknown {
		return unknown(`the SQL ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	/** MySQL's `VARCHAR(512)` key in a PAD SPACE collation cannot tell `k` from `k ` or keep a longer key. */
	canonicalKey(key: string): string | NsRefusal {
		if (this.#sql.adapter === "mysql" && (key.length > 512 || key.endsWith(" "))) {
			return { kind: "unsupported", path: key, reason: "MySQL's key cannot tell this spelling from another key" };
		}
		if (key.includes("\0")) return { kind: "unsupported", path: key, reason: "a key holds a NUL character" };
		return key;
	}

	/**
	 * Innermost first: each root key `<stem>.jsonl` whose stem plus "/" starts `key` and that the local index holds
	 * or this client saw a record for. A candidate the local index has not loaded makes the chain unknown: an
	 * unloaded root is never read as absent, so a managed child is never classified standalone by omission.
	 */
	chainOf(key: string): readonly ScopeChainEntry[] | Unknown {
		const failed = this.#failedRead(key);
		if (failed) return failed;
		const chain: ScopeChainEntry[] = [];
		for (let index = key.length - 1; index > 0; index--) {
			if (key[index] !== "/") continue;
			const rootKey = `${key.slice(0, index)}.jsonl`;
			const treeId = this.#roots.get(rootKey);
			const presence = this.#ns.presence(rootKey);
			if (presence === "unknown" && treeId === undefined) {
				return unknown(`the local index has not loaded ${rootKey}`, key);
			}
			if (presence === "absent" && treeId === undefined) continue;
			chain.push(treeId ? { rootKey, treeId } : { rootKey });
		}
		return chain;
	}

	async readTree(rootKey: string) {
		const failed = this.#failedRead(rootKey);
		if (failed) return failed;
		try {
			const rows = await this.#sql.read(executor =>
				this.#run(executor, `SELECT revision, record FROM ${this.#sql.tables.trees} WHERE root_key = @k`, {
					k: rootKey,
				}),
			);
			const row = rows[0];
			if (!row) {
				this.#roots.delete(rootKey);
				return undefined;
			}
			const record = parseTreeRecord(String(row.record));
			if (!record || record.revision !== Number(row.revision) || record.root.key !== rootKey) {
				return unknown(`the tree record of ${rootKey} is malformed`, rootKey);
			}
			this.#roots.set(rootKey, record.treeId);
			return record;
		} catch (error) {
			return this.#problem(`read of ${rootKey}`, error);
		}
	}

	/**
	 * One transaction: every record locked (`FOR UPDATE`; SQLite's `BEGIN IMMEDIATE` holds the whole database) and its
	 * revision checked in key order, so two commits over the same roots never deadlock; then the writes, capability
	 * states last.
	 */
	async commit(change: TreeChange): Promise<"committed" | NsRefusal | Unknown> {
		const failed = this.#failedWrite(change.operationId);
		if (failed) return failed;
		const { tables } = this.#sql;
		const expected = new Map<string, number>();
		for (const { rootKey, expected: revision } of [...change.trees, ...(change.checks ?? [])]) {
			expected.set(rootKey, revision);
		}
		const now = Date.now();
		try {
			await this.#sql.write(async executor => {
				for (const rootKey of [...expected.keys()].sort()) {
					const rows = await this.#run(
						executor,
						`SELECT revision FROM ${tables.trees} WHERE root_key = @k${this.#lock}`,
						{ k: rootKey },
					);
					const found = rows[0] ? Number(rows[0].revision) : 0;
					if (found !== expected.get(rootKey)) throw new StaleTree(rootKey, expected.get(rootKey)!, found);
				}
				const mysql = this.#sql.adapter === "mysql";
				for (const { rootKey, expected: revision, next } of [...change.trees].sort((a, b) =>
					a.rootKey < b.rootKey ? -1 : 1,
				)) {
					const values = {
						k: rootKey,
						tree: next?.treeId,
						revision: next?.revision,
						record: next && JSON.stringify(next),
						mtime: now,
					};
					if (!next) {
						await this.#run(executor, `DELETE FROM ${tables.trees} WHERE root_key = @k`, values);
					} else if (revision > 0) {
						await this.#run(
							executor,
							`UPDATE ${tables.trees} SET tree_id = @tree, revision = @revision, record = @record, ` +
								"mtime_ms = @mtime WHERE root_key = @k",
							values,
						);
					} else {
						const result = await this.#run(
							executor,
							`INSERT ${mysql ? "IGNORE " : ""}INTO ${tables.trees} (root_key, tree_id, revision, record, mtime_ms) ` +
								`VALUES (@k, @tree, @revision, @record, @mtime)${mysql ? "" : " ON CONFLICT (root_key) DO NOTHING RETURNING 1 AS made"}`,
							values,
						);
						// PostgreSQL locks no absent row: one another transaction inserted after this one's empty read conflicts here.
						if (mysql ? result.affectedRows !== 1 : result.length !== 1) throw new StaleTree(rootKey, 0, 1);
					}
				}
				const capabilities = [...(change.capabilities ?? [])].sort((a, b) => (a.childKey < b.childKey ? -1 : 1));
				for (const { childKey, next } of capabilities) {
					const rows = await this.#run(
						executor,
						`SELECT capability FROM ${tables.receipts} WHERE path = @p${this.#lock}`,
						{ p: childKey },
					);
					const held = rows[0]?.capability
						? (JSON.parse(String(rows[0].capability)) as CapabilityState)
						: undefined;
					// Another producer's live capability holds the slot: this commit does not speak for it.
					if (held && held.capabilityId !== next.capabilityId && held.state === "admitted") continue;
					await this.#run(
						executor,
						`INSERT INTO ${tables.receipts} (path, capability) VALUES (@p, @c) ` +
							(this.#sql.adapter === "mysql"
								? "ON DUPLICATE KEY UPDATE capability = @c"
								: "ON CONFLICT (path) DO UPDATE SET capability = excluded.capability"),
						{ p: childKey, c: JSON.stringify(next) },
					);
				}
			});
		} catch (error) {
			if (error instanceof StaleTree) return staleRevision(error.rootKey, error.expected, error.found);
			return this.#problem(`commit ${change.operationId}`, error);
		}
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
		return text === undefined ? "unbound" : keyedIncarnation(key, text);
	}

	async readCapability(childKey: string): Promise<CapabilityState | undefined | Unknown> {
		const failed = this.#failedRead(childKey);
		if (failed) return failed;
		try {
			const rows = await this.#sql.read(executor =>
				this.#run(executor, `SELECT capability FROM ${this.#sql.tables.receipts} WHERE path = @p`, {
					p: childKey,
				}),
			);
			const text = rows[0]?.capability;
			return text ? (JSON.parse(String(text)) as CapabilityState) : undefined;
		} catch (error) {
			return this.#problem(`read of ${childKey}'s capability`, error);
		}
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
		// The store reads a key prefix by its range: a directory and its separator, or a file-name prefix in one.
		const prefixes = [...request.prefixes, ...request.dirs.map(dir => (dir.endsWith("/") ? dir : `${dir}/`))];
		try {
			const keys = await this.#ns.listStored({ dirs: prefixes, paths: request.exactKeys });
			const members: MemberListing["members"][number][] = [];
			const unreadable: string[] = [];
			for (const key of [...new Set(keys)].sort()) {
				const listed = request.exactKeys.includes(key) || prefixes.some(prefix => key.startsWith(prefix));
				if (!listed) continue;
				if (key.endsWith(".jsonl.gz")) {
					members.push({ key, form: "archive" });
				} else if (key.endsWith(".jsonl")) {
					const text = await this.#ns.readStored(key);
					if (text === undefined) {
						unreadable.push(key);
						continue;
					}
					const sessionId = sessionIdOfText(text);
					members.push({ key, form: "live", ...(sessionId ? { sessionId } : {}) });
				}
			}
			return { members, unreadable };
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
	}): Promise<RetainedRef | NsRefusal | Unknown> {
		const failed = this.#failedWrite("retained");
		if (failed) return failed;
		try {
			new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
		} catch {
			return { kind: "changed", path: input.originKey, reason: "the retained bytes are not UTF-8 text" };
		}
		const { tables } = this.#sql;
		const proof = JSON.stringify(input.proof);
		let ref: RetainedRef | undefined;
		try {
			await this.#sql.write(async executor => {
				const found = await this.#run(
					executor,
					`SELECT object_id, record_boundary FROM ${tables.retained} ` +
						"WHERE origin_key = @o AND incarnation = @i AND proof = @p",
					{ o: input.originKey, i: input.incarnation, p: proof },
				);
				const existing = found[0];
				if (existing) {
					ref = {
						objectId: String(existing.object_id),
						originKey: input.originKey,
						incarnation: input.incarnation,
						recordBoundary: Number(existing.record_boundary),
						proof: input.proof,
					};
					return;
				}
				const objectId = randomBytes(16).toString("hex");
				await this.#run(
					executor,
					`INSERT INTO ${tables.retained} (object_id, origin_key, incarnation, record_boundary, byte_len, ` +
						"proof, created_ms) VALUES (@id, @o, @i, @boundary, @len, @p, @created)",
					{
						id: objectId,
						o: input.originKey,
						i: input.incarnation,
						boundary: input.recordBoundary,
						len: input.bytes.length,
						p: proof,
						created: Date.now(),
					},
				);
				for (const part of partsOf(input.bytes)) {
					await this.#run(
						executor,
						`INSERT INTO ${tables.retainedParts} (object_id, start_offset, content) VALUES (@id, @start, @content)`,
						{ id: objectId, start: part.start, content: part.content },
					);
				}
				ref = {
					objectId,
					originKey: input.originKey,
					incarnation: input.incarnation,
					recordBoundary: input.recordBoundary,
					proof: input.proof,
				};
			});
		} catch (error) {
			return this.#problem("retained write", error);
		}
		return ref ?? unknown("the retained write answered no object", input.originKey);
	}

	/** The object's row, when it is the one `ref` names (same origin, incarnation, boundary and proof). */
	#matches(row: Record<string, unknown> | undefined, ref: RetainedRef): row is Record<string, unknown> {
		if (!row) return false;
		let proof: ByteProof;
		try {
			proof = JSON.parse(String(row.proof)) as ByteProof;
		} catch {
			return false;
		}
		return (
			row.origin_key === ref.originKey &&
			row.incarnation === ref.incarnation &&
			Number(row.record_boundary) === ref.recordBoundary &&
			sameProof(proof, ref.proof)
		);
	}

	async readRetained(ref: RetainedRef): Promise<Uint8Array | Unknown> {
		const { tables } = this.#sql;
		try {
			const { row, parts } = await this.#sql.read(async executor => ({
				row: (
					await this.#run(executor, `SELECT * FROM ${tables.retained} WHERE object_id = @id`, { id: ref.objectId })
				)[0],
				parts: await this.#run(
					executor,
					`SELECT content FROM ${tables.retainedParts} WHERE object_id = @id ORDER BY start_offset`,
					{ id: ref.objectId },
				),
			}));
			if (!this.#matches(row, ref)) {
				return unknown(`the retained object ${ref.objectId} is missing or changed`, ref.originKey);
			}
			const bytes = Buffer.from(parts.map(part => String(part.content)).join(""), "utf8");
			if (bytes.length !== Number(row.byte_len) || !sameProof(proofOfBytes(bytes), ref.proof)) {
				return unknown(`the retained object ${ref.objectId} does not hold its proof's bytes`, ref.originKey);
			}
			return new Uint8Array(bytes);
		} catch (error) {
			return this.#problem(`read of retained object ${ref.objectId}`, error);
		}
	}

	/** Run `work` on the object's locked row; a missing or different object refuses `changed`. */
	async #onRetained<T extends string>(
		ref: RetainedRef,
		what: string,
		work: (executor: SqlSessionStorageTransaction) => Promise<T | NsRefusal>,
	): Promise<T | NsRefusal | Unknown> {
		const failed = this.#failedWrite(`${what} ${ref.objectId}`);
		if (failed) return failed;
		let answer: T | undefined;
		try {
			await this.#sql.write(async executor => {
				const rows = await this.#run(
					executor,
					`SELECT * FROM ${this.#sql.tables.retained} WHERE object_id = @id${this.#lock}`,
					{ id: ref.objectId },
				);
				if (!this.#matches(rows[0], ref)) {
					throw new RetainedRefused({
						kind: "changed",
						path: ref.originKey,
						reason: `no sealed retained object ${ref.objectId}`,
					});
				}
				const result = await work(executor);
				if (typeof result === "object") throw new RetainedRefused(result);
				answer = result;
			});
		} catch (error) {
			if (error instanceof RetainedRefused) return error.refusal;
			return this.#problem(`${what} of retained object ${ref.objectId}`, error);
		}
		return answer ?? unknown(`the ${what} answered nothing`, ref.originKey);
	}

	addRef(ref: RetainedRef, holder: string): Promise<"added" | NsRefusal | Unknown> {
		return this.#onRetained(ref, "reference", async executor => {
			await this.#run(
				executor,
				`INSERT INTO ${this.#sql.tables.retainedRefs} (object_id, holder) VALUES (@id, @holder) ` +
					(this.#sql.adapter === "mysql"
						? "ON DUPLICATE KEY UPDATE holder = holder"
						: "ON CONFLICT (object_id, holder) DO NOTHING"),
				{ id: ref.objectId, holder },
			);
			return "added" as const;
		});
	}

	async removeRef(ref: RetainedRef, holder: string): Promise<"removed" | Unknown> {
		const failed = this.#failedWrite(`ref ${ref.objectId}`);
		if (failed) return failed;
		try {
			await this.#sql.write(async executor => {
				await this.#run(
					executor,
					`DELETE FROM ${this.#sql.tables.retainedRefs} WHERE object_id = @id AND holder = @holder`,
					{ id: ref.objectId, holder },
				);
			});
			return "removed";
		} catch (error) {
			return this.#problem(`reference removal of ${ref.objectId}`, error);
		}
	}

	retireRetained(ref: RetainedRef): Promise<"retired" | NsRefusal | Unknown> {
		const { tables } = this.#sql;
		return this.#onRetained(ref, "retire", async executor => {
			const holders = await this.#run(executor, `SELECT holder FROM ${tables.retainedRefs} WHERE object_id = @id`, {
				id: ref.objectId,
			});
			if (holders.length > 0) {
				const names = holders.map(row => String(row.holder)).join(", ");
				const refusal: NsRefusal = {
					kind: "changed",
					path: ref.objectId,
					reason: `the retained object is referenced by ${names}`,
				};
				return refusal;
			}
			await this.#run(executor, `DELETE FROM ${tables.retainedParts} WHERE object_id = @id`, { id: ref.objectId });
			await this.#run(executor, `DELETE FROM ${tables.retained} WHERE object_id = @id`, { id: ref.objectId });
			return "retired" as const;
		});
	}

	/** C1: a managed child's body mutation on SQL waits for the revision base (C1e) and writes nothing. */
	async commitMutation(input: { readonly key: string }): Promise<MutationReceipt | NsRefusal> {
		return { kind: "unsupported", path: input.key, reason: "sql-revision-pending" };
	}

	async readReceipt(key: string): Promise<ReceiptState | undefined | Unknown> {
		const failed = this.#failedRead(key);
		if (failed) return failed;
		try {
			const rows = await this.#sql.read(executor =>
				this.#run(executor, `SELECT pending, settled FROM ${this.#sql.tables.receipts} WHERE path = @p`, {
					p: key,
				}),
			);
			const row = rows[0];
			if (!row || (row.pending == null && row.settled == null)) return undefined;
			return {
				...(row.pending != null ? { pending: String(row.pending) } : {}),
				...(row.settled != null ? { settled: JSON.parse(String(row.settled)) as MutationReceipt } : {}),
			};
		} catch (error) {
			return this.#problem(`read of ${key}'s receipt`, error);
		}
	}
}

const stores = new WeakMap<KeyedJournalNs, TreeStore>();

/** The tree store of one SQL session store: every handle on the store shares it. */
export function sqlTreeStore(ns: KeyedJournalNs): TreeStore {
	let store = stores.get(ns);
	if (!store) {
		store = storeOf(new SqlTreeAdapter(ns));
		stores.set(ns, store);
	}
	return store;
}
