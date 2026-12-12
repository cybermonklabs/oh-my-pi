import * as fs from "node:fs";
import { probeErrorMessage } from "./evidence";

// Loaded by both the source host and the compiled-binary fixture: no workspace imports.
export type ProbeRecord = (event: string, fields?: Record<string, unknown>) => void;

export type WriteFault = "none" | "refuse" | "lost-ack" | "backoff";

/** Internal no-publication signal: the selected real index must roll back its optimistic frame. */
export class ProbePublicationCancelled extends Error {}

/** Faults the real publication, never the receipt, manager, or retry scheduler. */
export class WriteControl {
	readonly started = Promise.withResolvers<void>();
	readonly released = Promise.withResolvers<void>();
	readonly targetFiles = new Set<string>();
	#armed = false;
	#holding = false;
	#open = false;
	#attempts = 0;
	#timer: Timer | undefined;
	#commitLost = false;
	readonly #prerequisite: Promise<void>;
	#releaseFailure: { error: unknown } | undefined;

	constructor(
		readonly marker: string,
		readonly holdMs: number,
		readonly record: ProbeRecord,
		readonly fault: WriteFault = "none",
		readonly manual = false,
		readonly releaseAfter?: Promise<void>,
	) {
		// Observe rejection immediately, even when the hold deadline is still far away.
		this.#prerequisite =
			releaseAfter?.catch(error => {
				this.#releaseFailure = { error };
			}) ?? Promise.resolve();
	}

	arm(): void {
		this.#armed = true;
	}

	get holding(): boolean {
		return this.#holding && !this.#open;
	}

	release(): void {
		if (this.#open) return;
		this.#open = true;
		clearTimeout(this.#timer);
		try {
			this.record("hold_released");
		} catch (error) {
			this.#releaseFailure ??= { error };
			throw error;
		} finally {
			this.released.resolve();
		}
	}

	async #releaseWhenReady(): Promise<void> {
		await this.#prerequisite;
		try {
			this.release();
		} catch (error) {
			this.#releaseFailure ??= { error };
			this.released.resolve();
		}
	}

	/**
	 * Gate one statement or body before it is forwarded. `transactional` defers the
	 * acknowledgement to {@link commit}: a statement inside an open transaction has not
	 * published anything until its transaction commits. `carriesTarget` marks a statement
	 * that carries no note text but publishes target bytes staged earlier (a streamed swap).
	 */
	async publish<T>(
		file: string,
		body: string,
		form: string,
		write: () => T | Promise<T>,
		transactional = false,
		carriesTarget = false,
	): Promise<T> {
		const target = this.#armed && (carriesTarget || body.includes(this.marker));
		const attempt = target ? ++this.#attempts : 0;
		if (target) this.targetFiles.add(file);
		const fields = { file, form, target, attempt, bytes: Buffer.byteLength(body) };
		this.record("write_attempt", fields);
		try {
			// Refuse the initial append without forwarding it. Only the product's
			// recovery timer can issue the next publication, which we then hold.
			if (target && attempt === 1 && (this.fault === "refuse" || this.fault === "backoff")) {
				throw new Error("Probe refused the startup publication before forwarding");
			}
			if (target && !this.#open) {
				if (!this.#holding) {
					this.#holding = true;
					this.record("write_held", { ...fields, body });
					if (!this.manual) {
						const deadline = performance.now() + this.holdMs;
						const due = () => {
							const remaining = deadline - performance.now();
							if (remaining > 0) this.#timer = setTimeout(due, Math.ceil(remaining));
							else void this.#releaseWhenReady();
						};
						this.#timer = setTimeout(due, this.holdMs);
					}
					this.started.resolve();
				}
				await this.released.promise;
			}
			if (target && this.releaseAfter) await this.#prerequisite;
			if (target && this.#releaseFailure) {
				this.record("fixture_error", {
					error: `Startup release prerequisite failed: ${probeErrorMessage(this.#releaseFailure.error)}`,
				});
				throw this.#releaseFailure.error;
			}
			// The delayed first recovery plus six further real failed repairs
			// exercises doubling through the 5-second cap, with real time.
			if (target && this.fault === "backoff" && attempt <= 8) {
				throw new Error("Probe still refuses the authoritative recovery publication");
			}
			const result = await write();
			if (target && transactional) {
				this.record("write_forwarded", fields);
				return result;
			}
			this.record("write_committed", fields);
			if (target && this.fault === "lost-ack" && attempt === 1) {
				throw new Error("Startup publication committed but its acknowledgement was lost");
			}
			this.record("write_confirmed", fields);
			return result;
		} catch (error) {
			this.record(error instanceof ProbePublicationCancelled ? "write_cancelled" : "write_failed", {
				...fields,
				error: probeErrorMessage(error),
			});
			throw error;
		}
	}

	/** Forward the real COMMIT of a transaction that carried the target, then apply a lost-reply fault. */
	async commit<T>(file: string, write: () => T | Promise<T>): Promise<T> {
		const fields = { file, form: "commit", target: true, attempt: this.#attempts };
		try {
			const result = await write();
			this.record("write_committed", fields);
			if (this.fault === "lost-ack" && !this.#commitLost) {
				this.#commitLost = true;
				throw Object.assign(new Error("Connection closed after the startup transaction committed"), {
					code: "ERR_POSTGRES_CONNECTION_CLOSED",
				});
			}
			this.record("write_confirmed", fields);
			return result;
		} catch (error) {
			this.record("write_failed", { ...fields, error: probeErrorMessage(error) });
			throw error;
		}
	}
}

/** Keep the real hold deadline even when cleanup requests release before it. */
export function watchStartupRelease(
	work: string,
	control: WriteControl,
	holdMs: number,
	heldAt: () => number | undefined,
): { releaseWrite: () => Promise<void>; releaseWatcher: fs.FSWatcher } {
	let releasing: Promise<void> | undefined;
	const releaseWrite = () =>
		(releasing ??= (async () => {
			const started = heldAt();
			if (started !== undefined) await Bun.sleep(Math.max(0, holdMs - (performance.now() - started)));
			control.release();
		})());
	const releaseWatcher = fs.watch(work, (_event, file) => {
		// Cleanup awaits this same promise, including a failure that already settled.
		if (file === "release-startup") void releaseWrite().catch(() => {});
	});
	releaseWatcher.unref();
	return { releaseWrite, releaseWatcher };
}
