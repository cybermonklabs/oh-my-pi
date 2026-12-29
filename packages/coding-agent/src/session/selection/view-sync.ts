/**
 * The derived view belongs to a generation (INFRA-3570 design section 4): tools, system prompt, edit mode and archive
 * view are rebuilt after each selection commit for that commit's generation. A rebuild for an older generation writes
 * nothing (its `isCurrent` answers false once a newer one began), and a rebuild that failed leaves the view stale: the
 * next main request repairs it first, or is refused with the failure ({@link ViewSync.repairBeforeSend}).
 */
export class ViewSync {
	readonly #rebuild: (generation: number, isCurrent: () => boolean) => Promise<void>;
	/**
	 * Whether the caller is inside a tool-registry mutation, whose own request does not wait for the view: the
	 * rebuild runs after that mutation, so waiting for it under one would deadlock ({@link settled}).
	 */
	readonly #exempt: (() => boolean) | undefined;
	/** The newest generation a rebuild began for. */
	#generation: number | undefined;
	/** The newest rebuild's run. */
	#running: Promise<void> | undefined;
	#stale: { readonly generation: number; readonly error: unknown } | undefined;

	/**
	 * @param rebuild Rebuilds the view for `generation`; it checks `isCurrent()` before each write and writes nothing
	 *   once it answers false.
	 * @param exempt Answers true while the caller runs inside a tool-registry mutation.
	 */
	constructor(rebuild: (generation: number, isCurrent: () => boolean) => Promise<void>, exempt?: () => boolean) {
		this.#rebuild = rebuild;
		this.#exempt = exempt;
	}

	/**
	 * Begin the rebuild for `generation`, a step after its commit. A generation older than the newest begun is
	 * ignored; a failed, superseded or cancelled preparation never calls this.
	 */
	begin(generation: number): void {
		if (this.#generation !== undefined && generation < this.#generation) return;
		this.#generation = generation;
		this.#running = this.#run(generation);
	}

	/**
	 * Adapter for a model switch that still runs outside the commit point (the legacy temporary-model selection and
	 * the prewalk withdrawal): its whole switch is the view's running work, so a main request waits for it as it
	 * waits for a generation's rebuild. A failure leaves the view as it was, as the switch's own caller reports it;
	 * only a generation's rebuild marks the view stale. Phases P4b and P6c remove it with their last caller.
	 */
	async track<T>(modelSwitch: () => Promise<T>): Promise<T> {
		const switching = modelSwitch();
		const settled = switching.then(
			() => undefined,
			() => undefined,
		);
		this.#running = settled;
		try {
			return await switching;
		} finally {
			if (this.#running === settled) this.#running = undefined;
		}
	}

	async #run(generation: number): Promise<void> {
		const isCurrent = (): boolean => this.#generation === generation;
		try {
			await this.#rebuild(generation, isCurrent);
			if (isCurrent()) this.#stale = undefined;
		} catch (error) {
			if (isCurrent()) this.#stale = { generation, error };
		}
	}

	/**
	 * Settles once the rebuild of the newest generation begun has settled, a newer one begun meanwhile included.
	 * A request made inside a tool-registry mutation does not wait: the rebuild runs after that mutation.
	 */
	async settled(): Promise<void> {
		if (this.#exempt?.()) return;
		for (;;) {
			const running = this.#running;
			if (!running) return;
			await running;
			if (this.#running === running) return;
		}
	}

	/**
	 * Before a main request is sent: wait for the newest rebuild; when it failed, rebuild for the current generation
	 * once more, and throw that rebuild's failure when it fails again.
	 */
	async repairBeforeSend(): Promise<void> {
		if (this.#exempt?.()) return;
		await this.settled();
		const stale = this.#stale;
		if (!stale || this.#generation === undefined) return;
		this.begin(this.#generation);
		await this.settled();
		const again = this.#stale;
		if (again) throw again.error;
	}

	/** The newest generation's failed rebuild, while no rebuild for it has succeeded since. */
	get stale(): { readonly generation: number; readonly error: unknown } | undefined {
		return this.#stale;
	}
}
