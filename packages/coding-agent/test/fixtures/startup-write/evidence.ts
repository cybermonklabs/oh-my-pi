import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { StartupProbeConfig } from "./inventory";
import type { BackingRead, ProbeStorage } from "./storage";

// The external-binary fixture loads this recorder inside the compiled host, so it
// must not import workspace packages: a source package would replace host code.
function isProbeRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function parseProbeJsonl(raw: string): Record<string, unknown>[] {
	const records: Record<string, unknown>[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isProbeRecord(value)) records.push(value);
		} catch {
			// A torn tail is not an entry; the final independent read decides the stored state.
		}
	}
	return records;
}
export function probeErrorMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof AggregateError) return `${message}: ${error.errors.map(probeErrorMessage).join("; ")}`;
	if (typeof SuppressedError !== "undefined" && error instanceof SuppressedError)
		return `${message}: ${probeErrorMessage(error.error)}; suppressed: ${probeErrorMessage(error.suppressed)}`;
	return message;
}
export const isMissing = (error: unknown) => isProbeRecord(error) && error.code === "ENOENT";

/** Attempt every owned client close, and wait for all of them even if one fails. */
export async function closeProbeClients(...clients: Array<{ end(): Promise<void> }>): Promise<void> {
	const results = await Promise.allSettled(clients.map(async client => client.end()));
	const errors = results.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
	if (errors.length) throw new AggregateError(errors, "Probe client cleanup failed");
}

async function readProbeBacking(store: ProbeStorage, files: Array<string | undefined>): Promise<BackingRead[]> {
	const results = await Promise.allSettled(files.map(async file => store.read(file)));
	return results.map(result => {
		if (result.status === "rejected") throw result.reason;
		return result.value;
	});
}

export async function readBackingFile(file: string | undefined): Promise<BackingRead> {
	let raw = "";
	if (file) {
		try {
			raw = await Bun.file(file).text();
		} catch (error) {
			if (!isMissing(error)) throw error;
		}
	}
	return { file, raw, entries: parseProbeJsonl(raw) };
}

interface ObservedReceipt {
	readonly entryId: string;
	readonly state: { readonly status: string };
	readonly written: Promise<{ entryId?: string; sessionId: string; sessionFile: string }>;
}

const SNAPSHOT_EVENTS: Record<string, true> = {
	write_held: true,
	hold_released: true,
	write_failed: true,
	write_committed: true,
	model_request: true,
	agent_start: true,
	note_retained: true,
	receipt_acquired: true,
	receipt_written: true,
	checkpoint: true,
	finished: true,
	fresh: true,
	resumed: true,
	dispose_resolved: true,
	dispose_rejected: true,
	materialized: true,
	move_completed: true,
	move_refused: true,
	adopt_moved: true,
	adopt_refused: true,
};

export class ProbeEvidence {
	#sequence = 0;
	readonly #began = performance.now();
	readonly #pending = new Set<Promise<void>>();
	readonly #captureErrors: unknown[] = [];
	#finish: Promise<void> | undefined;
	#close: Promise<void> | undefined;
	#disposeResolved = false;
	readonly #unsubscribe: Array<() => void> = [];
	store: ProbeStorage | undefined;
	manager: SessionManager | undefined;
	receipt: ObservedReceipt | undefined;
	targetFile: string | undefined;
	/** Basename followed through explicit moves, whose path changes atomically outside this recorder. */
	followName: string | undefined;
	#lastState = "";

	constructor(readonly config: StartupProbeConfig) {}

	record = (event: string, fields: Record<string, unknown> = {}): void => {
		void this.recordNow(event, fields);
	};

	/** Same record; resolves only after its independent backing snapshot is captured. */
	recordNow(event: string, fields: Record<string, unknown> = {}): Promise<void> {
		// Snapshot getters/errors now. Retaining the live receipt object would
		// silently turn a pending observation into its eventual written state.
		const value: Record<string, unknown> = JSON.parse(
			JSON.stringify(
				{
					sequence: ++this.#sequence,
					event,
					at: Date.now(),
					elapsedMs: performance.now() - this.#began,
					...fields,
					receiptState: this.receipt?.state,
				},
				(_key, item: unknown) => (item instanceof Error ? { name: item.name, message: item.message } : item),
			),
		);
		const save = (backing?: BackingRead) => {
			fs.appendFileSync(
				path.join(this.config.out, "timeline.jsonl"),
				`${JSON.stringify({ ...value, ...(backing ? { backing, readCompletedAt: Date.now() } : {}) })}\n`,
			);
		};
		if (!SNAPSHOT_EVENTS[event] || !this.store) {
			save();
			return Promise.resolve();
		}
		const files = new Set<string>();
		if (this.targetFile) files.add(this.targetFile);
		const current = this.manager?.getSessionFile();
		if (current) files.add(current);
		if (this.followName && this.config.storage !== "postgres") {
			for (const match of new Bun.Glob(`**/${this.followName}`).scanSync({ cwd: this.config.work, absolute: true }))
				files.add(match);
		}
		const merge = (reads: BackingRead[]): BackingRead => ({
			file: reads[0]?.file,
			raw: reads[0]?.raw ?? "",
			entries: reads.flatMap(read => read.entries),
			others: reads.slice(1).map(read => ({ file: read.file, raw: read.raw })),
		});
		if (this.config.storage !== "postgres") {
			const reads = [...files].map(file => {
				let raw = "";
				try {
					raw = fs.readFileSync(file, "utf8");
				} catch (error) {
					if (!isMissing(error)) throw error;
				}
				return { file, raw, entries: parseProbeJsonl(raw) };
			});
			save(merge(reads.length ? reads : [{ file: undefined, raw: "", entries: [] }]));
			return Promise.resolve();
		}
		// The reader is a separate, unwrapped SQL client. Capture the event's
		// clock and receipt above, before awaiting the independent SELECT.
		const store = this.store;
		const pending = readProbeBacking(store, files.size ? [...files] : [undefined]).then(
			reads => save(merge(reads)),
			error => {
				save();
				this.record("fixture_error", { error: `Independent backing read failed: ${probeErrorMessage(error)}` });
			},
		);
		this.track(pending);
		return pending;
	}

	observe(receipt: ObservedReceipt): void {
		this.receipt = receipt;
		this.record("receipt_acquired", { entryId: receipt.entryId, state: receipt.state });
		this.track(
			receipt.written.then(
				written => {
					this.targetFile = written.sessionFile;
					return this.recordNow("receipt_written", { entryId: receipt.entryId, written, state: receipt.state });
				},
				error =>
					this.recordNow("receipt_rejected", {
						entryId: receipt.entryId,
						error: probeErrorMessage(error),
						state: receipt.state,
					}),
			),
		);
	}

	sample(): void {
		const state =
			JSON.stringify(this.receipt?.state, (_key, value: unknown) =>
				value instanceof Error ? value.message : value,
			) ?? "";
		if (state !== this.#lastState) {
			this.#lastState = state;
			this.record("receipt_state", { state: this.receipt?.state });
		}
	}

	instrumentRecovery(manager: SessionManager): void {
		this.manager = manager;
		// The legacy control can run against a base without newer optional surfaces.
		if (typeof manager.recoverPersistenceFromCurrentState === "function") {
			const recover = manager.recoverPersistenceFromCurrentState;
			let active = 0;
			let attempt = 0;
			const observeRecovery: typeof recover = async write => {
				const id = ++attempt;
				this.record("recovery_started", { attempt: id, active: ++active });
				try {
					await recover.call(manager, write);
					this.record("recovery_completed", { attempt: id });
				} catch (error) {
					this.record("recovery_failed", { attempt: id, error: probeErrorMessage(error) });
					throw error;
				} finally {
					this.record("recovery_settled", { attempt: id, active: --active });
					this.sample();
				}
			};
			manager.recoverPersistenceFromCurrentState = observeRecovery;
			this.#unsubscribe.push(() => {
				if (manager.recoverPersistenceFromCurrentState === observeRecovery)
					manager.recoverPersistenceFromCurrentState = recover;
			});
		}
		if (typeof manager.onPersistenceError === "function")
			this.#unsubscribe.push(
				manager.onPersistenceError(error => this.record("persistence_failure", { error: error.message })),
			);
		if (typeof manager.onPersistenceNotice === "function")
			this.#unsubscribe.push(
				manager.onPersistenceNotice(notice => this.record("persistence_notice", { ...notice })),
			);
	}

	/** Record real disposal separately from evidence capture and the eventual child exit. */
	async dispose(operation: () => Promise<void>, drain?: () => Promise<void>): Promise<void> {
		this.record("dispose_started");
		let resolved = false;
		try {
			await operation();
			resolved = true;
			this.#disposeResolved = true;
			this.record("dispose_resolved");
			await drain?.();
		} catch (error) {
			this.record(resolved ? "dispose_drain_rejected" : "dispose_rejected", { error: probeErrorMessage(error) });
			const phase = resolved ? "Post-disposal storage drain" : "Actual session disposal";
			this.record("fixture_error", { error: `${phase} rejected: ${probeErrorMessage(error)}` });
			try {
				await this.#finishEvidence(2);
			} catch (captureError) {
				this.record("fixture_error", { error: `Disposal evidence failed: ${probeErrorMessage(captureError)}` });
			}
			throw error;
		}
		await this.#finishEvidence(0);
	}

	/** Call only after the host's last observation and after stopping its event producers. */
	close(): Promise<void> {
		return (this.#close ??= (async () => {
			// dispose() owns and propagates capture failures; closing must not
			// replace its original disposal error with the same capture rejection.
			if (this.#finish) await Promise.allSettled([this.#finish]);
			try {
				try {
					if (!this.#disposeResolved) await this.manager?.close();
				} finally {
					await this.store?.storage.drain();
				}
			} finally {
				for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe();
				try {
					await this.#drainPending();
				} finally {
					await this.store?.close?.();
				}
			}
		})());
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close();
	}

	/** Retain asynchronous observer failures until evidence cleanup can report them. */
	track(pending: Promise<void>): void {
		this.#pending.add(pending);
		void pending.then(
			() => this.#pending.delete(pending),
			error => {
				this.#captureErrors.push(error);
				this.#pending.delete(pending);
			},
		);
	}

	async #drainPending(): Promise<void> {
		while (this.#pending.size) {
			await Promise.allSettled(this.#pending);
		}
		if (this.#captureErrors.length)
			throw new AggregateError(this.#captureErrors.splice(0), "Independent evidence capture failed");
	}

	#finishEvidence(exitCode: number): Promise<void> {
		return (this.#finish ??= (async () => {
			this.record("finished", {
				exitCode,
				sessionId: this.manager?.getSessionId(),
				sessionFile: this.manager?.getSessionFile(),
			});
			await this.#drainPending();
			if (!this.store) throw new Error("Host did not initialize its backing reader");
			const final = await this.store.read(this.targetFile);
			await Bun.write(path.join(this.config.out, "backing-final.jsonl"), final.raw);
			await Bun.write(path.join(this.config.out, "backing-final.json"), JSON.stringify(final, null, 2));
			const paths = new Set(this.store.control.targetFiles);
			if (this.targetFile) paths.add(this.targetFile);
			const current = this.manager?.getSessionFile();
			if (current) paths.add(current);
			const store = this.store;
			const all = await readProbeBacking(store, [...paths]);
			await Bun.write(path.join(this.config.out, "backing-all.json"), JSON.stringify(all, null, 2));
		})());
	}
}
