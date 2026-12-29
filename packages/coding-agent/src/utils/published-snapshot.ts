/** A value {@link PublishedSnapshot.publish} set for a startup that may still fail. */
export interface SnapshotPublication {
	/** The startup succeeded: its value stays as if {@link PublishedSnapshot.set} had set it. */
	commit(): void;
	/** The startup failed: its value goes, and the snapshot reads the newest value set since or before it. */
	withdraw(): void;
}

interface Layer<T> {
	readonly value: T;
	provisional: boolean;
}

/**
 * A process-wide snapshot (the active skills, the active rules) that top-level startups publish before they know
 * whether they start. Each value set is a layer, newest last, and the snapshot reads the newest. A startup's layer
 * is provisional: the startup commits it when it starts, or withdraws it when it fails, and a withdrawn layer goes
 * from wherever it is. So startups that fail in any order leave the newest value no failed startup set, and never
 * one of theirs. Every other set (a live session publishing again after a reload, a test) is final, and so is a
 * committed layer; the layers under the newest final one go, since no withdrawal can bring them back.
 */
export class PublishedSnapshot<T> {
	#layers: Layer<T>[];
	readonly #onChange: (() => void) | undefined;

	constructor(initial: T, onChange?: () => void) {
		this.#layers = [{ value: initial, provisional: false }];
		this.#onChange = onChange;
	}

	get value(): T {
		return this.#layers[this.#layers.length - 1].value;
	}

	/** A final value: it replaces every layer, provisional ones included. */
	set(value: T): void {
		this.#layers = [{ value, provisional: false }];
		this.#onChange?.();
	}

	/** A provisional value, on top until a newer one is set; the handle commits or withdraws it. */
	publish(value: T): SnapshotPublication {
		const layer: Layer<T> = { value, provisional: true };
		this.#layers.push(layer);
		this.#onChange?.();
		return {
			commit: () => {
				const at = this.#layers.indexOf(layer);
				if (at < 0) return;
				layer.provisional = false;
				this.#layers = this.#layers.slice(at);
			},
			withdraw: () => {
				const at = this.#layers.indexOf(layer);
				if (at < 0 || !layer.provisional) return;
				const wasTop = at === this.#layers.length - 1;
				this.#layers.splice(at, 1);
				if (wasTop) this.#onChange?.();
			},
		};
	}
}
