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
