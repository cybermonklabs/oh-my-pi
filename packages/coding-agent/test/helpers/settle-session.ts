/**
 * Fake session state for RPC settlement tests whose settle waits keep AgentSession's contract:
 * `waitForAdmittedSubmissions()` resolves once `hasAdmittedSubmission` is false, `waitForStreamEnd()`
 * once `isStreaming` is false or the session is disposed, `waitForSessionTransition()` (and the
 * `onSessionTransitionsSettled()` callback) once
 * `isSessionTransitioning` is false (the transition scope ended; a dispose that starts meanwhile does
 * not end it), and `waitForQueueDrain()` once `queuedMessageCount` is 0 or the session is disposed — at
 * once when already satisfied and never while held.
 */

/** A session flag that one of AgentSession's settle waits watches. */
export type SettleFlag = "hasAdmittedSubmission" | "isStreaming" | "isSessionTransitioning";

/**
 * The settle inputs and their waiters: clearing a flag or draining the queue resolves every pending
 * wait for it, and marking the session disposed releases stream and queue-drain waits.
 */
export function settleFlags() {
	const flags: Record<SettleFlag, boolean> = {
		hasAdmittedSubmission: false,
		isStreaming: false,
		isSessionTransitioning: false,
	};
	const cleared: Partial<Record<SettleFlag, PromiseWithResolvers<void>>> = {};
	let queuedMessageCount = 0;
	let queueDrained: PromiseWithResolvers<void> | undefined;
	let disposed = false;

	const release = (flag: SettleFlag): void => {
		cleared[flag]?.resolve();
		delete cleared[flag];
	};
	const releaseQueue = (): void => {
		queueDrained?.resolve();
		queueDrained = undefined;
	};

	return {
		get(flag: SettleFlag): boolean {
			return flags[flag];
		},
		set(flag: SettleFlag, value: boolean): void {
			flags[flag] = value;
			if (!value) release(flag);
		},
		get queuedMessageCount(): number {
			return queuedMessageCount;
		},
		set queuedMessageCount(value: number) {
			queuedMessageCount = value;
			if (value === 0) releaseQueue();
		},
		get isDisposed(): boolean {
			return disposed;
		},
		set isDisposed(value: boolean) {
			disposed = value;
			if (!value) return;
			release("isStreaming");
			releaseQueue();
		},
		/** Resolves once `flag` is false (or on dispose for `isStreaming`): at once when already satisfied. */
		whenCleared(flag: SettleFlag): Promise<void> {
			if (!flags[flag] || (flag === "isStreaming" && disposed)) return Promise.resolve();
			const waiter = (cleared[flag] ??= Promise.withResolvers<void>());
			return waiter.promise;
		},
		/**
		 * Resolves once the queue drains or the session is disposed: at once when `count()` (by default
		 * {@link queuedMessageCount}) is already 0.
		 */
		whenQueueDrained(count: () => number = () => queuedMessageCount): Promise<void> {
			if (count() === 0 || disposed) return Promise.resolve();
			queueDrained ??= Promise.withResolvers<void>();
			return queueDrained.promise;
		},
	};
}

/**
 * A fake session the settle predicate reads, with no background work to drain and AgentSession's settle
 * waits; the test drives its state.
 */
export function fakeSettleSession() {
	const flags = settleFlags();
	const session = {
		get isDisposed(): boolean {
			return flags.isDisposed;
		},
		set isDisposed(value: boolean) {
			flags.isDisposed = value;
		},
		get queuedMessageCount(): number {
			return flags.queuedMessageCount;
		},
		set queuedMessageCount(value: number) {
			flags.queuedMessageCount = value;
		},
		hasPendingAsyncWork: (): boolean => false,
		settleAsyncWork: async (): Promise<void> => {},
		get hasAdmittedSubmission(): boolean {
			return flags.get("hasAdmittedSubmission");
		},
		set hasAdmittedSubmission(value: boolean) {
			flags.set("hasAdmittedSubmission", value);
		},
		get isStreaming(): boolean {
			return flags.get("isStreaming");
		},
		set isStreaming(value: boolean) {
			flags.set("isStreaming", value);
		},
		get isSessionTransitioning(): boolean {
			return flags.get("isSessionTransitioning");
		},
		set isSessionTransitioning(value: boolean) {
			flags.set("isSessionTransitioning", value);
		},
		waitForAdmittedSubmissions: () => flags.whenCleared("hasAdmittedSubmission"),
		waitForStreamEnd: () => flags.whenCleared("isStreaming"),
		waitForSessionTransition: () => flags.whenCleared("isSessionTransitioning"),
		onSessionTransitionsSettled: (callback: () => void) => {
			void flags.whenCleared("isSessionTransitioning").then(callback);
		},
		// Reads the count through the session: a test that installs its own `queuedMessageCount` getter
		// over its own queue gets a wait that never resolves at once while that queue holds a message.
		waitForQueueDrain: (): Promise<void> => flags.whenQueueDrained(() => session.queuedMessageCount),
	};
	return session;
}
