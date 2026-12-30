/**
 * What storage has established about one journal write, shared by every caller that must know whether the
 * transcript holds an entry: a held turn's drop of its reply, a handoff's summary, a tool result.
 *
 * Three questions, three calls. `view()` is what storage has established now, without waiting on anything.
 * `result` is the settlement, once storage knows. An independent read of the backend (`check()`) answers the
 * third, and is added where a write carries the expected journal it reads against.
 */
import { toError } from "@oh-my-pi/pi-utils/type-guards";

/** The unmodified bytes and storage identity observed in one read of the active journal. */
export interface JournalSnapshot {
	readonly identity: string;
	readonly revision: string;
	readonly bytes: Buffer;
	readonly mutation?: string;
	readonly partMutations?: ReadonlyMap<number, string>;
}

/**
 * What storage has established about one journal write.
 *
 * - committed: the complete bytes are visible in the live journal. File storage: written through a descriptor the
 *   live path names, under the publication guard, or the staged body renamed over the live path. Memory storage:
 *   the update is installed. Indexed storage (SQL, Redis): the backend acknowledged the publish. `read` (the
 *   journal and the write's start in it, one fact) is present only when the outcome came from reading the
 *   journal. `error` is a failure storage reported along with the commit; it never changes the kind.
 * - refused: storage proved that this write did not and cannot change the live journal: it was denied before its
 *   first change (a closed or failed writer, a lock, a size conflict, a vanished path, a path not loaded), or its
 *   bytes were rolled back. A failure of the body's producer (an entry that cannot be serialized) is never a
 *   refusal: the store refused nothing.
 * - unresolved: everything else. A queued write; a failure after bytes may have reached the journal (an identity
 *   read after the write, a rollback that failed, a rename whose effect is unknown); a store that reports nothing.
 */
export type JournalOutcome =
	| {
			readonly kind: "committed";
			readonly read?: { readonly journal: JournalSnapshot; readonly start: number };
			readonly error?: Error;
	  }
	| { readonly kind: "refused"; readonly error: Error }
	| { readonly kind: "unresolved"; readonly error?: Error };

/** What a caller reads about one write. */
export interface JournalWriteReceipt {
	/** What storage has established right now: no await, no flush, no read. Unresolved for a queued write. */
	view(): JournalOutcome;
	/** The settlement: at once for file and memory storage; for indexed storage, once the queued publish settles. */
	readonly result: Promise<JournalOutcome>;
	/** Check the current eligibility of a write made against an expected snapshot. */
	check?(): Promise<JournalOutcome>;
}

/**
 * Storage's side of one write: the marks a store makes on the write it carries, where it knows. The first mark
 * decides; a later one is ignored. A store that makes none leaves the write unresolved.
 */
export interface JournalWriteEvidence {
	/** The complete bytes are visible in the live journal; `error`, a failure reported along with them. */
	committed(error?: unknown): void;
	/** Proof that the write did not and cannot change the live journal. */
	refused(error: unknown): void;
	/** Accepted for a later backend publish: `view()` stays unresolved, and `result` follows `settled`. */
	queued(settled: Promise<unknown>): void;
	/**
	 * The store stops following the write before it settled (its writer closed): `result` settles unresolved with
	 * `error` unless it has settled already. The first outcome stays what it was. After this call neither `view()`
	 * nor `result` moves: a queued publish that lands or is refused later changes nothing, so a write the store
	 * stopped following never reads committed or refused afterwards.
	 */
	abandoned(error: unknown): void;
}

/** A store can prove the write did not take effect. */
export class JournalWriteRefusedError extends Error {}

const UNRESOLVED: JournalOutcome = Object.freeze({ kind: "unresolved" });
const COMMITTED: JournalOutcome = Object.freeze({ kind: "committed" });
const attachJournalCheck = Symbol();
const abandonedWrites = new WeakSet<JournalWrite>();

/**
 * One journal write. The caller creates it, hands it to the storage call that carries the write (the `receipt`
 * write option), and reads it as a {@link JournalWriteReceipt}.
 *
 * `onOutcome` runs once, synchronously, with the first outcome: at the store's first mark, inside the storage
 * call and before the writer reports a failure to its `onError` (so before that report can start another write),
 * or at {@link settle} when the store marked nothing.
 */
export class JournalWrite implements JournalWriteEvidence, JournalWriteReceipt {
	readonly #onOutcome: ((outcome: JournalOutcome) => void) | undefined;
	readonly #settlement = Promise.withResolvers<JournalOutcome>();
	#outcome: JournalOutcome | undefined;
	#settled = false;

	constructor(onOutcome?: (outcome: JournalOutcome) => void) {
		this.#onOutcome = onOutcome;
	}

	get result(): Promise<JournalOutcome> {
		return this.#settlement.promise;
	}

	view(): JournalOutcome {
		return this.#outcome ?? UNRESOLVED;
	}

	committed(error?: unknown): void {
		this.#decide(error === undefined ? COMMITTED : Object.freeze({ kind: "committed", error: toError(error) }));
	}

	refused(error: unknown): void {
		this.#decide(Object.freeze({ kind: "refused", error: toError(error) }));
	}

	queued(settled: Promise<unknown>): void {
		if (this.#outcome) return;
		this.#outcome = UNRESOLVED;
		this.#onOutcome?.(UNRESOLVED);
		settled.then(
			() => this.#settle(COMMITTED),
			error =>
				this.#settle(
					error instanceof JournalWriteRefusedError
						? Object.freeze({ kind: "refused", error })
						: Object.freeze({ kind: "unresolved", error: toError(error) }),
				),
		);
	}

	abandoned(error: unknown): void {
		abandonedWrites.add(this);
		if (this.check && this.#outcome && this.#outcome.kind !== "unresolved") {
			this.#settle(this.#outcome);
			return;
		}
		const outcome: JournalOutcome = Object.freeze({ kind: "unresolved", error: toError(error) });
		if (this.#outcome) this.#settle(outcome);
		else this.#decide(outcome);
	}

	/**
	 * The caller ends the storage call; `thrown` is what it threw, if it threw. A write the store marked keeps its
	 * outcome; one it did not mark is unresolved, carrying `thrown`. Returns {@link view}.
	 */
	settle(thrown?: unknown): JournalOutcome {
		if (!this.#outcome) {
			this.#decide(
				thrown === undefined ? UNRESOLVED : Object.freeze({ kind: "unresolved", error: toError(thrown) }),
			);
		}
		return this.view();
	}

	declare readonly check?: () => Promise<JournalOutcome>;

	[attachJournalCheck](check: () => Promise<JournalOutcome>): (outcome: JournalOutcome, settled?: boolean) => void {
		if (this.check || this.#outcome) throw new Error("A journal receipt belongs to one write");
		Object.defineProperty(this, "check", { value: check });
		return (outcome, settled = false) => {
			if (abandonedWrites.has(this)) return;
			const previous = this.#outcome;
			if (!previous || previous.kind === "unresolved") this.#outcome = outcome;
			if (settled) this.#settle(this.view());
			if (!previous) this.#onOutcome?.(outcome);
		};
	}

	#decide(outcome: JournalOutcome): void {
		if (this.#outcome) return;
		this.#outcome = outcome;
		this.#settle(outcome);
		this.#onOutcome?.(outcome);
	}

	#settle(outcome: JournalOutcome): void {
		if (this.#settled) return;
		this.#settled = true;
		this.#settlement.resolve(outcome);
	}
}

interface JournalTarget {
	readonly backend: symbol;
	readonly path: string;
}

const backends = new WeakMap<object, symbol>();
const snapshotTargets = new WeakMap<JournalSnapshot, JournalTarget>();

function journalTarget(storage: object, path: string): JournalTarget {
	let backend = backends.get(storage);
	if (!backend) {
		backend = Symbol();
		backends.set(storage, backend);
	}
	return { backend, path };
}

export function bindJournalSnapshot(
	storage: object,
	path: string,
	snapshot: JournalSnapshot | null,
): JournalSnapshot | null {
	if (snapshot) snapshotTargets.set(snapshot, journalTarget(storage, path));
	return snapshot;
}

interface JournalRowVersion {
	readonly id: string;
	readonly start: number;
	readonly serialized: string;
}

export interface JournalMutation {
	readonly kind: "identity" | "journal" | "part";
	readonly value: string;
}

export interface JournalWriteAttempt extends JournalTarget {
	readonly identity: string;
	readonly revision: string;
	readonly rows: readonly JournalRowVersion[];
	readonly mutation?: JournalMutation;
}

export interface JournalAppendOptions {
	/** ID of the first row. Every supplied row includes its line terminator. */
	entryId: string;
	signal: AbortSignal;
	/** Check the caller's ownership immediately before the first journal mutation. */
	beforeSubmit(): void;
	readonly receipt?: JournalWriteEvidence;
}

export interface ConditionalJournalWriteReceipt extends JournalWriteReceipt {
	readonly attempt: JournalWriteAttempt;
	check(): Promise<JournalOutcome>;
	/** Establish missing attribution from an independent read. */
	reconcile(): Promise<JournalOutcome & { superseded?: true }>;
}

/** Records the identity returned by a mutation inside a transaction, before commit. */
export type JournalMutationRecorder = (proof: JournalMutation) => void;

export type JournalSubmit = (resultingIdentity?: string, mutation?: JournalMutation) => JournalMutationRecorder;

export function sameJournalRevision(expected: JournalSnapshot, actual: JournalSnapshot | null): boolean {
	return (
		actual !== null &&
		expected.identity === actual.identity &&
		expected.revision === actual.revision &&
		expected.bytes.equals(actual.bytes)
	);
}

export function startJournalWrite(
	storage: object,
	path: string,
	source: JournalSnapshot,
	lines: readonly string[],
	options: JournalAppendOptions,
	read: () => Promise<JournalSnapshot | null>,
	write: (submit: JournalSubmit, expected: JournalSnapshot, serialized: readonly string[]) => Promise<void>,
): ConditionalJournalWriteReceipt {
	const target = journalTarget(storage, path);
	const sourceTarget = snapshotTargets.get(source);
	const expected = { ...source, bytes: Buffer.from(source.bytes) };
	const start = expected.bytes.byteLength;
	let offset = start;
	const rowVersions = lines.map(serialized => {
		if (!serialized.endsWith("\n") || serialized.indexOf("\n") !== serialized.length - 1) {
			throw new Error("Each journal row must have exactly one line terminator");
		}
		const row = JSON.parse(serialized) as { id?: unknown } | null;
		if (typeof row?.id !== "string" || row.id.length === 0) throw new Error("Each journal row must name an ID");
		const version = Object.freeze({ id: row.id, start: offset, serialized });
		offset += Buffer.byteLength(serialized);
		return version;
	});
	if (rowVersions[0]?.id !== options.entryId) throw new Error("The journal publication must name its first row");
	let mutation: JournalMutation | undefined;
	const attempt = Object.freeze({
		...target,
		identity: expected.identity,
		revision: expected.revision,
		rows: Object.freeze(rowVersions),
		get mutation() {
			return mutation;
		},
	});
	const serialized = Object.freeze(attempt.rows.map(row => row.serialized));
	const rows = Buffer.from(serialized.join(""));
	let submitted: string | undefined;
	const receipt = options.receipt instanceof JournalWrite ? options.receipt : new JournalWrite();
	const observer = receipt === options.receipt ? undefined : options.receipt;
	const view = () => receipt.view();
	const inspect = async (reconcile: boolean): Promise<JournalOutcome & { superseded?: true }> => {
		const current = view();
		if (current.kind === "refused" || submitted === undefined) return current;
		let journal: JournalSnapshot | null;
		try {
			journal = await read();
		} catch {
			return view();
		}
		const established = view();
		if (established.kind === "refused") return established;
		if (
			journal?.identity === submitted &&
			journal.bytes.subarray(0, start).equals(expected.bytes) &&
			journal.bytes.subarray(start, start + rows.length).equals(rows)
		) {
			const observed =
				mutation?.kind === "identity"
					? journal.identity
					: mutation?.kind === "journal"
						? journal.mutation
						: journal.partMutations?.get(start);
			if (mutation && observed === mutation.value) {
				if (reconcile && established.kind === "unresolved") mark(COMMITTED);
				return { kind: "committed", read: { journal, start } };
			}
			if (established.kind === "committed") return { ...established, read: { journal, start } };
		} else if (
			reconcile &&
			(established.kind === "committed" ||
				journal === null ||
				(journal.identity !== expected.identity && journal.identity !== submitted))
		) {
			return { ...established, superseded: true };
		}
		return established;
	};
	const check = () => inspect(false);
	const record = receipt[attachJournalCheck](check);
	const mark = (outcome: JournalOutcome, settled = false) => {
		const prior = view();
		record(outcome, settled);
		const established = view();
		if (!observer) return;
		if (established.kind === "committed" && prior !== established) observer.committed(established.error);
		else if (established.kind === "refused" && prior !== established) observer.refused(established.error);
		else if (established.kind === "unresolved" && settled) {
			const failure = Promise.reject(established.error);
			void failure.catch(() => {});
			observer.queued(failure);
		}
	};
	void Promise.resolve().then(async () => {
		let outcome: JournalOutcome = UNRESOLVED;
		try {
			options.signal.throwIfAborted();
			if (sourceTarget?.backend !== target.backend || sourceTarget.path !== target.path) {
				throw new JournalWriteRefusedError("The snapshot belongs to a different journal or storage backend");
			}
			await write(
				(resultingIdentity = expected.identity, proof) => {
					options.signal.throwIfAborted();
					options.beforeSubmit();
					submitted = resultingIdentity;
					mutation = proof && Object.freeze({ ...proof });
					return proof => {
						mutation = Object.freeze({ ...proof });
					};
				},
				expected,
				serialized,
			);
			if (submitted !== undefined) outcome = COMMITTED;
		} catch (error) {
			outcome =
				submitted === undefined || error instanceof JournalWriteRefusedError
					? Object.freeze({ kind: "refused", error: toError(error) })
					: Object.freeze({ kind: "unresolved", error: toError(error) });
		}
		mark(outcome, true);
	});
	return { attempt, view, result: receipt.result, check, reconcile: () => inspect(true) };
}
