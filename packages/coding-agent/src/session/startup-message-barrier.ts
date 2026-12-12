import { toError } from "@oh-my-pi/pi-utils";
import type { SessionEntryWrite, SessionEntryWriteState, SessionEntryWritten, SessionManager } from "./session-manager";

export type StartupMessageWriteState = SessionEntryWriteState | Readonly<{ status: "cancelled"; reason: string }>;

export interface StartupMessageWritten extends SessionEntryWritten {
	entryId: string;
}

export interface StartupMessageReceipt {
	readonly entryId: string;
	readonly state: StartupMessageWriteState;
	readonly written: Promise<StartupMessageWritten>;
}

export class StartupMessageCancelledError extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(`Startup message cancelled: ${reason}`);
		this.name = "StartupMessageCancelledError";
		this.reason = reason;
	}
}

export type StartupMessageBarrierWaitResult = "open" | "aborted" | "woken";

/** One logical session's startup write. Prompt generations may wake it, but cannot open it. */
export class StartupMessageBarrier {
	readonly #sessionManager: SessionManager;
	readonly #settleReplacement: () => Promise<void>;
	#state: StartupMessageWriteState = { status: "pending", attempts: 0 };
	readonly #written = Promise.withResolvers<StartupMessageWritten>();
	readonly #waiters = new Set<(result: StartupMessageBarrierWaitResult) => void>();
	#write: SessionEntryWrite | undefined;
	#unsubscribe: (() => void) | undefined;
	#timer: Timer | undefined;
	#recovering = false;
	#delayMs = 250;

	constructor(sessionManager: SessionManager, settleReplacement: () => Promise<void>) {
		this.#sessionManager = sessionManager;
		this.#settleReplacement = settleReplacement;
		// A host may acquire a receipt without awaiting written. Cancellation must not
		// produce an unhandled rejection; the original promise still rejects for its caller.
		void this.#written.promise.catch(() => {});
	}

	get isOpen(): boolean {
		return this.#state.status === "written";
	}

	get state(): StartupMessageWriteState {
		return this.#state;
	}

	retain(entryId: string, write: SessionEntryWrite): StartupMessageReceipt {
		if (this.#state.status === "cancelled") {
			write.dispose();
			throw new StartupMessageCancelledError(this.#state.reason);
		}
		this.#write = write;
		const stop = write.subscribe(state => this.#observe(entryId, state));
		// subscribe replays a synchronous write; it can finish before stop exists.
		if (this.isOpen) stop();
		else this.#unsubscribe = stop;
		const readState = () => this.#state;
		return {
			entryId,
			get state() {
				return readState();
			},
			written: this.#written.promise,
		};
	}

	failBeforeRetention(error: unknown): void {
		if (this.#write || this.isOpen || this.#state.status === "cancelled") return;
		const failure = toError(error);
		this.#state = { status: "failed", attempts: 0, error: failure };
		this.#written.reject(failure);
	}

	#observe(entryId: string, state: SessionEntryWriteState): void {
		if (this.#state.status === "cancelled" || this.isOpen) return;
		this.#state = state;
		if (state.status === "written") {
			this.#stop();
			this.#written.resolve({ entryId, sessionId: state.sessionId, sessionFile: state.sessionFile });
			this.#resolveWaiters("open");
		} else if (state.status === "failed") {
			this.#scheduleRecovery();
		}
	}

	#scheduleRecovery(): void {
		if (!this.#write || this.isOpen || this.#state.status === "cancelled" || this.#timer || this.#recovering) return;
		const delayMs = this.#delayMs;
		this.#delayMs = Math.min(delayMs * 2, 5_000);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			void this.#recover();
		}, delayMs);
		this.#timer.unref();
	}

	async #recover(): Promise<void> {
		const write = this.#write;
		if (!write || this.isOpen || this.#state.status === "cancelled") return;
		this.#recovering = true;
		try {
			if (!write.isRetained) {
				// A switch can temporarily replace the journal, then restore the exact
				// entry objects on rollback. Do not end that lifetime before it settles.
				await this.#settleReplacement();
				if (this.#write !== write) return;
				if (!write.isRetained) {
					this.cancel("startup entry no longer retained");
					return;
				}
			}
			await this.#sessionManager.recoverPersistenceFromCurrentState(write);
		} catch (error) {
			const state = this.state;
			if (state.status !== "written" && state.status !== "cancelled") {
				this.#state = { status: "failed", attempts: state.attempts, error: toError(error) };
			}
		} finally {
			this.#recovering = false;
			// A successful no-op is not a confirmation. Only the entry tracker opens us.
			this.#scheduleRecovery();
		}
	}

	wait(signal?: AbortSignal): Promise<StartupMessageBarrierWaitResult> {
		if (signal?.aborted || this.#state.status === "cancelled") return Promise.resolve("aborted");
		if (this.isOpen) return Promise.resolve("open");
		const waiter = Promise.withResolvers<StartupMessageBarrierWaitResult>();
		const finish = (result: StartupMessageBarrierWaitResult) => {
			this.#waiters.delete(finish);
			signal?.removeEventListener("abort", abort);
			waiter.resolve(result);
		};
		const abort = () => finish("aborted");
		this.#waiters.add(finish);
		signal?.addEventListener("abort", abort, { once: true });
		return waiter.promise;
	}

	wake(): void {
		this.#resolveWaiters("woken");
	}

	#resolveWaiters(result: StartupMessageBarrierWaitResult): void {
		for (const waiter of this.#waiters) waiter(result);
	}

	#stop(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#write?.dispose();
		this.#write = undefined;
	}

	cancel(reason: string): void {
		if (this.isOpen || this.#state.status === "cancelled") return;
		this.#stop();
		this.#state = { status: "cancelled", reason };
		this.#written.reject(new StartupMessageCancelledError(reason));
		this.#resolveWaiters("aborted");
	}
}
