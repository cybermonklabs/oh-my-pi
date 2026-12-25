import { logger } from "@oh-my-pi/pi-utils";

/**
 * A read needs history that its stored reducer state or loaded entries do not retain. The caller must obtain the
 * complete history and retry; it must never answer by folding only the loaded tail from init.
 */
export class SessionHistoryNotLoadedError extends Error {
	/**
	 * Whether the read reached past what a stored reducer state keeps by its bound (`pastReducerBound` in
	 * session-reducers.ts): a refusal the record plans for, which reading the older entries answers. False where the
	 * bodies a caller gives do not match what the state names, and where the loaded entries lack the history.
	 */
	readonly pastBound: boolean;

	constructor(operation: string, pastBound = false) {
		super(
			`Cannot ${operation}: the stored state or loaded entries do not retain the required history. Read the complete session history and retry.`,
		);
		this.name = "SessionHistoryNotLoadedError";
		this.pastBound = pastBound;
	}
}

/**
 * A read was given a history guard (`HistoryGuard`, session-manager.ts) after the guard's callback settled: a fence
 * it met there would reach no counted load of the entries before the cut.
 */
export class HistoryGuardRevokedError extends Error {
	constructor(operation: string) {
		super(`Cannot ${operation}: its history guard ended when the guard's callback settled.`);
		this.name = "HistoryGuardRevokedError";
	}
}

/**
 * What `SessionManager.readReducerAsync` rejects with once the manager it was called on holds another session: a read
 * of the session it was called for has nothing left to read, and a read of the other would answer the wrong session.
 * It is no history-guard failure ({@link isHistoryGuardFailure}): nothing fences or records it.
 */
export class SessionChangedDuringReadError extends Error {
	constructor(
		readonly sessionId: string,
		readonly currentSessionId: string,
	) {
		super(`Session ${sessionId} was replaced by ${currentSessionId} while a reducer read waited.`);
		this.name = "SessionChangedDuringReadError";
	}
}

/**
 * Whether `error` is a read of the cut that met the fence with no counted guard left to catch it, or one handed an
 * ended guard: a catch that turns other errors into an answer (a route's cooldown, a refused turn) passes these on.
 */
export function isHistoryGuardFailure(
	error: unknown,
): error is SessionHistoryNotLoadedError | HistoryGuardRevokedError {
	return error instanceof SessionHistoryNotLoadedError || error instanceof HistoryGuardRevokedError;
}

/** Either typed history-guard failure. */
export type HistoryGuardFailure = SessionHistoryNotLoadedError | HistoryGuardRevokedError;

/**
 * Where a guard failure goes once the owner that would have reported it has ended. A sink that answers `false`, or a
 * promise that settles `false` (a buffered writer whose write failed), did not deliver it, and the sink it replaced
 * takes it.
 */
export type HistoryFailureSink = (work: string, error: HistoryGuardFailure) => unknown;

const reportedFailures = new WeakSet<Error>();
const answeredFences = new WeakSet<SessionHistoryNotLoadedError>();
/** How many answers of each fence a caller awaits ({@link answerHistoryFence}): a turn-end flush waits for them. */
const pendingFences = new WeakMap<SessionHistoryNotLoadedError, number>();
/** How many answers of each fence the session's own maintenance pass runs, with no caller awaiting them. */
const maintenanceFences = new WeakMap<SessionHistoryNotLoadedError, number>();
/** For a maintenance fence a pass that can gain a waiter answers, each such running answer's probe. */
const fenceWaiterProbes = new WeakMap<SessionHistoryNotLoadedError, FenceWaiterProbe[]>();
/** Fences held for a later pass of the check that met them ({@link holdHistoryFence}). */
const heldFences = new WeakSet<SessionHistoryNotLoadedError>();
/** Failures a result carries on its way to its owner ({@link awaitHistoryFailureDelivery}). */
const awaitingDelivery = new WeakSet<HistoryGuardFailure>();

// ACP's stdout carries its protocol and print mode's carries its answer, so the default is stderr.
const writeToStderr: HistoryFailureSink = (work, error) => {
	process.stderr.write(`${work} failed: ${error.message}\n`);
};

let orphanedFailureSink: HistoryFailureSink = writeToStderr;

/**
 * Runs `write`, a route's output of `failure`, which answers whether the output reached a receiver: shown in the TUI,
 * written to stderr, sent as a frame to a live client, or handed to its owner as an agent's result or a job's outcome.
 * A guard failure counts as reported, so the ledger's flush does not send it to the sink, only when `write` answers
 * true; any other error passes through unmarked. Answers what `write` answered.
 */
export function deliverHistoryFailure(failure: unknown, write: () => boolean): boolean {
	const delivered = write();
	if (delivered && isHistoryGuardFailure(failure)) reportedFailures.add(failure);
	return delivered;
}

/** {@link deliverHistoryFailure} for a route whose writer awaits its send. */
export async function deliverHistoryFailureAsync(failure: unknown, write: () => Promise<boolean>): Promise<boolean> {
	const delivered = await write();
	if (delivered && isHistoryGuardFailure(failure)) reportedFailures.add(failure);
	return delivered;
}

/**
 * Runs `answer`, which reads the history `fence` asked for under a counted reason (a `loadHistory(reason)`, a counted
 * whole read) and answers from it as a full open does, and answers its value. While `answer` runs the fence is pending:
 * a turn end's flush keeps it for a later flush. Once `answer` returns, the fence is answered and no flush reports it;
 * where `answer` throws, the throw goes on to the caller and the next flush reports the fence. An ended guard is never
 * answered: its read cannot be retried.
 */
export function answerHistoryFence<T>(fence: SessionHistoryNotLoadedError, answer: () => T): T {
	pendingFences.set(fence, (pendingFences.get(fence) ?? 0) + 1);
	try {
		const value = answer();
		answeredFences.add(fence);
		return value;
	} finally {
		settlePending(fence);
	}
}

/**
 * A maintenance pass that a caller can begin waiting on after its loads started (a post-turn check, the idle pass, a
 * speculative handoff): whether a caller waits on it now. The owner's final flush asks it of a fence such a pass's
 * answer is still running for.
 */
export interface FenceWaiterProbe {
	readonly callerWaits: () => boolean;
}

/** A {@link FenceWaiterProbe} answered by holds: a caller holds it while it waits on the pass. */
export class FenceWaiters implements FenceWaiterProbe {
	#holds = 0;

	readonly callerWaits = (): boolean => this.#holds > 0;

	/** Counts one caller waiting on the pass, and answers the function that ends that wait. */
	hold(): () => void {
		this.#holds++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds--;
		};
	}
}

/**
 * Who awaits a fence's answer: a caller (a `withHistory` read), the session's own maintenance pass alone, or a
 * maintenance pass that can gain a waiter, decided when the owner ends ({@link FenceWaiterProbe}).
 */
export type FenceAnswerOwner = "caller" | "maintenance" | FenceWaiterProbe;

/** A {@link FenceAnswerOwner} other than a caller: the maintenance routes take it. */
export type MaintenanceFenceOwner = Exclude<FenceAnswerOwner, "caller">;

/**
 * {@link answerHistoryFence} for an answer that awaits its read. An answer only the session's automatic maintenance
 * awaits (`owner` "maintenance": the Hindsight and Mnemopi retain cadences, the advisor's promotion check) still
 * in flight when its owner ends is dropped unreported: nothing waits for its answer, and the session it maintained has
 * ended, though the load itself may still run on. A caller's answer still in flight then is reported, as is any answer
 * a caller-initiated compaction awaits. An answer of a pass that can gain a waiter (`owner` a {@link FenceWaiterProbe})
 * is reported then when its probe says a caller waits on the pass, and dropped when none does.
 */
export async function answerHistoryFenceAsync<T>(
	fence: SessionHistoryNotLoadedError,
	answer: () => Promise<T>,
	owner: FenceAnswerOwner,
): Promise<T> {
	const running = owner === "caller" ? pendingFences : maintenanceFences;
	running.set(fence, (running.get(fence) ?? 0) + 1);
	const probe = typeof owner === "object" ? owner : undefined;
	if (probe) fenceWaiterProbes.set(fence, [...(fenceWaiterProbes.get(fence) ?? []), probe]);
	try {
		const value = await answer();
		answeredFences.add(fence);
		return value;
	} finally {
		settlePending(fence, running);
		if (probe) {
			const probes = fenceWaiterProbes.get(fence) ?? [];
			const index = probes.indexOf(probe);
			const left = probes.filter((_, at) => at !== index);
			if (left.length > 0) fenceWaiterProbes.set(fence, left);
			else fenceWaiterProbes.delete(fence);
		}
	}
}

function settlePending(
	fence: SessionHistoryNotLoadedError,
	running: WeakMap<SessionHistoryNotLoadedError, number> = pendingFences,
): void {
	const left = (running.get(fence) ?? 1) - 1;
	if (left > 0) running.set(fence, left);
	else running.delete(fence);
}

/**
 * Marks `failure` as carried by a result on its way to its owner (a subagent's result, a job's outcome): no flush
 * reports it, the owner's final flush included, until the answered function settles it. Settled true, it counts as
 * delivered; settled false, it goes to the process's sink as `work`'s failure.
 */
export function awaitHistoryFailureDelivery(failure: HistoryGuardFailure, work: string): (delivered: boolean) => void {
	awaitingDelivery.add(failure);
	return delivered => {
		if (!awaitingDelivery.delete(failure)) return;
		if (delivered) reportedFailures.add(failure);
		else if (!reportedFailures.has(failure)) reportOrphanedHistoryFailure(work, failure);
	};
}

/**
 * Holds `fence`, which a check met where its caller decided nothing on it and left the decision to a later pass of the
 * same check (a speculation that does not start, a probe that reads closed). A turn end's flush keeps a held fence.
 * The owner's final flush drops it unreported: nothing was decided on it, so a pass that never ran lost nothing. Once
 * the pass starts its read of the history, the caller ends the hold and that read answers the fence
 * ({@link answerHistoryFenceAsync}). Answers the function that ends the hold.
 */
export function holdHistoryFence(fence: SessionHistoryNotLoadedError): () => void {
	heldFences.add(fence);
	return () => heldFences.delete(fence);
}

/** Whether a route already reported `error` ({@link deliverHistoryFailure}, {@link reportOrphanedHistoryFailure}). */
export function isHistoryFailureReported(error: HistoryGuardFailure): boolean {
	return reportedFailures.has(error);
}

/**
 * Installs the process's sink for guard failures whose owner has ended, in place of stderr, and answers the function
 * that puts the earlier sink back. A failure `sink` answers false for, now or once its promise settles, or whose
 * promise rejects, goes to the earlier sink.
 */
export function setOrphanedHistoryFailureSink(sink: HistoryFailureSink): () => void {
	const previous = orphanedFailureSink;
	const installed: HistoryFailureSink = (work, error) => {
		const delivered = sink(work, error);
		if (delivered instanceof Promise) {
			void delivered.then(
				answer => {
					if (answer === false) previous(work, error);
				},
				() => previous(work, error),
			);
		} else if (delivered === false) {
			previous(work, error);
		}
	};
	orphanedFailureSink = installed;
	return () => {
		if (orphanedFailureSink === installed) orphanedFailureSink = previous;
	};
}

/** Reports a guard failure of `work` whose owner has ended, through the process's sink. */
export function reportOrphanedHistoryFailure(work: string, error: HistoryGuardFailure): void {
	reportedFailures.add(error);
	orphanedFailureSink(work, error);
}

/**
 * Watches `promise`, which a race, a timeout, a disposal or a caller that does not await it can abandon: a guard
 * failure it settles with goes to `report`, which delivers it ({@link deliverHistoryFailure}) or sends it to the sink;
 * any other rejection is logged as `work`'s failure. The promise and its awaiters are unchanged.
 */
export function observeHistoryFailure(
	promise: PromiseLike<unknown>,
	work: string,
	report: (error: HistoryGuardFailure) => void,
): void {
	void Promise.resolve(promise).catch((error: unknown) => {
		if (isHistoryGuardFailure(error)) report(error);
		else logger.warn(`${work} failed`, { error: String(error) });
	});
}

/**
 * The guard failures one session manager threw, each with where it was thrown, until a flush: a flush sends each one
 * no route delivered ({@link deliverHistoryFailure}) and no reader answered ({@link answerHistoryFence}) to the
 * process's sink and forgets every one it read. A catch that swallows a failure at a site nobody listed then costs a
 * late report, never a lost one.
 */
export class HistoryFailureLedger {
	readonly #failures = new Map<HistoryGuardFailure, string>();

	record(work: string, error: HistoryGuardFailure): void {
		if (!this.#failures.has(error)) this.#failures.set(error, work);
	}

	/** Forgets `error`: the code that caught it owns it (an extension's catch, which no flush reports for). */
	release(error: HistoryGuardFailure): void {
		this.#failures.delete(error);
	}

	/**
	 * The final flush, at the owner's end: sends every recorded failure nothing delivered or answered to the sink, now,
	 * drops every held fence ({@link holdHistoryFence}) and every fence whose answer only the maintenance pass awaits
	 * unreported (a pass that can gain a waiter only while its probe says none waits), and keeps a failure a result
	 * still carries ({@link awaitHistoryFailureDelivery}).
	 */
	flush(): void {
		for (const [error, work] of this.#failures) this.#send(error, work, true);
	}

	/**
	 * {@link flush} of the failures recorded so far, one macrotask later, so a catch still unwinding toward the route
	 * that delivers one has delivered it. A failure recorded meanwhile waits for the next flush. A held fence, a fence
	 * whose answer is running and a failure a result carries stay for a later flush; once `final` (the owner has ended,
	 * so no answer can land), a caller's answer still running is reported, and the maintenance pass's is dropped unless
	 * its probe says a caller waits on the pass.
	 */
	flushSettled(final = false): void {
		if (this.#failures.size === 0) return;
		const due = [...this.#failures.keys()];
		setImmediate(() => {
			for (const error of due) {
				const work = this.#failures.get(error);
				if (work !== undefined) this.#send(error, work, final);
			}
		});
	}

	#send(error: HistoryGuardFailure, work: string, final: boolean): void {
		if (awaitingDelivery.has(error)) return;
		const fence = error instanceof SessionHistoryNotLoadedError ? error : undefined;
		if (fence && heldFences.has(fence)) {
			if (final) this.#failures.delete(error);
			return;
		}
		if (fence && pendingFences.has(fence)) {
			if (!final) return;
		} else if (fence && maintenanceFences.has(fence)) {
			if (!final) return;
			if (!fenceWaiterProbes.get(fence)?.some(probe => probe.callerWaits())) {
				this.#failures.delete(error);
				return;
			}
		}
		this.#failures.delete(error);
		if (reportedFailures.has(error) || (fence && answeredFences.has(fence))) return;
		reportOrphanedHistoryFailure(work, error);
	}
}

/** The two members of a session {@link abortDetached} calls. */
interface DetachedAbortSession<Options> {
	abort(options?: Options): Promise<void>;
	emitNotice(level: "error", message: string, source?: string, cause?: unknown): void;
}

/**
 * Aborts `session` for a caller that cannot receive the abort's result (an `abort()` whose contract returns nothing,
 * a key handler): a fence or an ended guard the abort meets goes out as an error notice whose `cause` it is, which the
 * host that shows the notice delivers ({@link deliverHistoryFailure}); any other failure rejects the returned promise,
 * as the abort's does.
 */
export function abortDetached<Options>(session: DetachedAbortSession<Options>, options?: Options): Promise<void> {
	return session.abort(options).catch((error: unknown) => {
		if (!isHistoryGuardFailure(error)) throw error;
		session.emitNotice("error", `Aborting the turn failed: ${error.message}`, "session", error);
	});
}
