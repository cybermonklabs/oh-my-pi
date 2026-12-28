/**
 * The derived view belongs to a generation (INFRA-3570 design section 4): tools, system prompt, edit mode and archive
 * view are rebuilt after each selection commit for that commit's generation. A rebuild for an older generation writes
 * nothing (its `isCurrent` answers false once a newer one began), and a rebuild that failed leaves the view stale: the
 * next main request repairs it first, or is refused with the failure ({@link ViewSync.repairBeforeSend}).
 */
export class ViewSync {
	readonly #rebuild: (generation: number, isCurrent: () => boolean) => Promise<void>;
	/** The newest generation a rebuild began for. */
	#generation: number | undefined;
	/** The newest rebuild's run. */
	#running: Promise<void> | undefined;
	#stale: { readonly generation: number; readonly error: unknown } | undefined;

	/**
	 * @param rebuild Rebuilds the view for `generation`; it checks `isCurrent()` before each write and writes nothing
	 *   once it answers false.
	 */
	constructor(rebuild: (generation: number, isCurrent: () => boolean) => Promise<void>) {
		this.#rebuild = rebuild;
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

	async #run(generation: number): Promise<void> {
		const isCurrent = (): boolean => this.#generation === generation;
		try {
			await this.#rebuild(generation, isCurrent);
			if (isCurrent()) this.#stale = undefined;
		} catch (error) {
			if (isCurrent()) this.#stale = { generation, error };
		}
	}

	/** Settles once the rebuild of the newest generation begun has settled, a newer one begun meanwhile included. */
	async settled(): Promise<void> {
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
