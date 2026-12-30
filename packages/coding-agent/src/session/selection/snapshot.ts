/**
 * The published selection (INFRA-3570 plan section 2, "The published selection during a hold"): the selection as
 * last committed, which the session's model, requested-model and effort getters read while a transition holds its
 * conversation. Only selection commits move it; a transition's staged adoption does not.
 */
import type { PublishedSelection } from "./types";

/** One cell holding the published selection; {@link set} replaces it whole, so a reader never sees half of one. */
export class PublishedSelectionCell {
	#value: PublishedSelection;

	constructor(initial: PublishedSelection) {
		this.#value = Object.freeze({ ...initial });
	}

	get value(): PublishedSelection {
		return this.#value;
	}

	set(next: PublishedSelection): void {
		this.#value = Object.freeze({ ...next });
	}
}
