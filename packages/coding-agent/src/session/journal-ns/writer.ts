/**
 * Writer bindings (design W). A binding holds the slot's long lease and the receipt of the binding it writes; this
 * process hands out one generation per acquisition. Task 7 adds the bind, append, title, replace, snapshot and
 * handover operations on it; publication with `bind: "owner"` issues the first binding of a new journal.
 */
import type { BindingReceipt } from "./decision";
import type { SlotLease } from "./slots";

export interface WriterBinding {
	/**
	 * `receipt` reads the binding's current confirmed version: after a settled write it is the committed one. Read it
	 * after the write that it must cover.
	 */
	readonly __brand: "WriterBinding";
	readonly receipt: BindingReceipt;
	readonly mode: "owner" | "maintenance";
	/** Process-local; a reacquired binding starts at a new generation. */
	readonly generation: number;
	readonly state: "writable" | "revoked";
}

interface WriterState {
	readonly lease: SlotLease;
	receipt: BindingReceipt;
	revoked: boolean;
}

const writers = new WeakMap<WriterBinding, WriterState>();
let generations = 0;

/** A binding over a held slot lease; the module issues it inside the commit that confirmed `receipt`. */
export function issueWriter(lease: SlotLease, receipt: BindingReceipt, mode: "owner" | "maintenance"): WriterBinding {
	const state: WriterState = { lease, receipt, revoked: false };
	const generation = ++generations;
	const writer: WriterBinding = {
		__brand: "WriterBinding",
		mode,
		generation,
		get receipt() {
			return state.receipt;
		},
		get state() {
			return state.revoked || !state.lease.held ? "revoked" : "writable";
		},
	};
	writers.set(writer, state);
	return writer;
}

/** Revoke `writer` and release its slot lease; idempotent. */
export function releaseWriter(writer: WriterBinding): void {
	const state = writers.get(writer);
	if (!state || state.revoked) return;
	state.revoked = true;
	state.lease.release();
}
