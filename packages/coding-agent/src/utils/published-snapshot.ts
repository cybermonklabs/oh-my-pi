/**
 * A process-wide snapshot that top-level session startups publish before they know they will go live.
 *
 * A startup publishes its value at once, so its own startup code reads it. It then either goes live
 * ({@link SnapshotPublication.commit}) or fails ({@link SnapshotPublication.withdraw}). A withdrawn publication
 * hands the snapshot back to the newest value before it that is not itself withdrawn, and only while it is
 * still the current value: a value set or published after it stays. Each publication is tracked by its own
 * record, not by the value's identity, so two startups that publish the same array stay apart.
 */
export class PublishedSnapshot<T> {
	#current: SnapshotNode<T>;
	readonly #onChange: (() => void) | undefined;

	constructor(initial: T, onChange?: () => void) {
		this.#current = { value: initial, state: "final", previous: undefined };
		this.#onChange = onChange;
	}

	get value(): T {
		return this.#current.value;
	}

	/** A live holder's value: it replaces the snapshot and no withdrawal goes back past it. */
	set(value: T): void {
		this.#current = { value, state: "final", previous: undefined };
		this.#onChange?.();
	}

	/** A startup's value, current until a later set or publication, or until this startup fails. */
	publish(value: T): SnapshotPublication<T> {
		const node: SnapshotNode<T> = { value, state: "pending", previous: this.#current };
		this.#current = node;
		this.#onChange?.();
		return {
			update: next => {
				if (node.state === "withdrawn") return;
				if (node.state === "final") {
					this.set(next);
					return;
				}
				node.value = next;
				if (this.#current === node) this.#onChange?.();
			},
			commit: () => {
				if (node.state !== "pending") return;
				node.state = "final";
				// No withdrawal walks back past a final value, so what it replaced can go.
				node.previous = undefined;
			},
			withdraw: () => {
				if (node.state !== "pending") return;
				node.state = "withdrawn";
				if (this.#current !== node) return;
				let restored = node.previous;
				while (restored?.state === "withdrawn") restored = restored.previous;
				// A pending node keeps what it replaced, and a final one is never withdrawn, so the walk ends on a value.
				if (!restored) throw new Error("A withdrawn snapshot publication lost the value it replaced");
				this.#current = restored;
				this.#onChange?.();
			},
		};
	}
}

/** One startup's publication of a {@link PublishedSnapshot}. */
export interface SnapshotPublication<T> {
	/** Replaces this startup's value: its own publication while pending, the snapshot once it went live. */
	update(value: T): void;
	/** The startup went live; its value stays until a later set or publication replaces it. */
	commit(): void;
	/** The startup failed; if its value is still current, the newest earlier value not withdrawn returns. */
	withdraw(): void;
}

interface SnapshotNode<T> {
	value: T;
	state: "pending" | "final" | "withdrawn";
	/** What this pending or withdrawn publication replaced; a final value keeps none. */
	previous: SnapshotNode<T> | undefined;
}
