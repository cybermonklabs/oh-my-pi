/** A value {@link PublishedSnapshot.publish} set for a startup that may still fail, and the session it starts. */
export interface SnapshotPublication<T> {
	/** The startup succeeded: its value stays as if {@link PublishedSnapshot.set} had set it. */
	commit(): void;
	/**
	 * The startup failed: its value goes, whatever {@link set} put there meanwhile, and the snapshot reads the newest
	 * value set since or before it.
	 */
	withdraw(): void;
	/**
	 * The session publishes again (a reload, a rediscovery, a prompt rebuild): `value` replaces this publication's own
	 * value where it is, so it stays provisional until the startup commits and a withdrawal takes it back. The
	 * snapshot reads it when no newer value is set over it. Once a withdrawal or a newer final value removed this
	 * publication, the session publishes nothing.
	 */
	set(value: T): void;
}

interface Layer<T> {
	value: T;
	provisional: boolean;
}

/**
 * A process-wide snapshot (the active skills, the active rules) that top-level startups publish before they know
 * whether they start. Each value set is a layer, newest last, and the snapshot reads the newest. A startup's layer
 * is provisional: the startup commits it when it starts, or withdraws it when it fails, and a withdrawn layer goes
 * from wherever it is. So startups that fail in any order leave the newest value no failed startup set, and never
 * one of theirs. A session publishes its later values into its own layer ({@link SnapshotPublication.set}), so a
 * value it publishes while another startup's layer is on top is what the snapshot reads once that startup fails,
 * and one it publishes before its own startup failed goes with that startup. Every other set (a test, a session
 * that published nothing) is final, and so is a committed layer; the layers under the newest final one go, since
 * no withdrawal can bring them back.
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

	/** A provisional value, on top until a newer one is set; the handle commits, withdraws or replaces it. */
	publish(value: T): SnapshotPublication<T> {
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
			set: value => {
				const at = this.#layers.indexOf(layer);
				if (at < 0) return;
				layer.value = value;
				if (at === this.#layers.length - 1) this.#onChange?.();
			},
		};
	}
}
