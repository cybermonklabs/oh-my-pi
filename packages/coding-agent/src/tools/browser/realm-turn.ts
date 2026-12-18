/**
 * Turns at this process's one JavaScript realm, where only one in-process `JsRuntime` may run at a time. In-process
 * tab runs (cmux, Tern) and runs of tabs on the inline tab worker (`Promise.all` over tabs, parallel subagents) take
 * turns here instead of failing with "another same-realm JS runtime is running". A tab worker on its own thread has
 * a realm, and so a queue, of its own, and never waits here.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** Settles once the latest queued run has had its turn. */
let runQueueTail: Promise<void> = Promise.resolve();
/**
 * Inside a run that holds a turn: that run's signal, which aborts when the run ends. A run its code starts (through a
 * tool call) cannot wait for its own caller's turn to end; once the caller has ended, its callbacks queue as usual.
 */
const insideRun = new AsyncLocalStorage<AbortSignal>();

/** One run's place in the queue. */
export interface RealmTurn {
	/** Settles when every earlier run has finished. */
	ready: Promise<void>;
	/** Whether an earlier run still held or awaited its turn when this one queued, so `ready` waits on it. */
	waits: boolean;
	/** Call when this run has finished, or will not run: the next run may start. Calls after the first do nothing. */
	release(): void;
}

/** Queued turns not yet released. */
let unreleasedTurns = 0;

/**
 * The turn of the run whose code is running in this async context, while that run lasts; undefined outside a run or
 * after it has ended. The host carries it with a call a run made through another thread's tab worker
 * ({@link withHeldTurn}), so the run that call starts back in this realm knows its caller holds the turn.
 */
export function heldTurn(): AbortSignal | undefined {
	const signal = insideRun.getStore();
	return signal && !signal.aborted ? signal : undefined;
}

/**
 * Queue for a turn. A run started by code of a run that still holds a turn (a tool call such as `tool.browser`, or a
 * PDF `tool.read`, that runs code in another tab) is not queued: it would wait on its own caller, so it goes ahead
 * and meets the realm's own refusal at once.
 */
export function queueRunTurn(): RealmTurn {
	if (heldTurn()) {
		turnQueuedForTest?.({ skipped: true, waits: false });
		return { ready: Promise.resolve(), waits: false, release: () => {} };
	}
	const previous = runQueueTail;
	const waits = unreleasedTurns > 0;
	unreleasedTurns++;
	const turn = Promise.withResolvers<void>();
	runQueueTail = previous.then(() => turn.promise);
	let released = false;
	turnQueuedForTest?.({ skipped: false, waits });
	return {
		ready: previous,
		waits,
		release: () => {
			if (released) return;
			released = true;
			unreleasedTurns--;
			turn.resolve();
		},
	};
}

/** What a queue request found: it skipped the queue (its caller holds the turn), or waits behind another run. */
export interface TurnQueuedForTest {
	skipped: boolean;
	waits: boolean;
}

let turnQueuedForTest: ((queued: TurnQueuedForTest) => void) | undefined;

/** Test hook: called as each queue request is decided, before its run waits for its turn. */
export function setTurnQueuedForTest(hook: ((queued: TurnQueuedForTest) => void) | undefined): void {
	turnQueuedForTest = hook;
}

/**
 * Start a run's code (`start`) as holding a turn for as long as `signal` (the run's own, aborted when it ends) is not
 * aborted, so the runs its code starts meanwhile skip the queue.
 */
export function runInsideTurn<T>(signal: AbortSignal, start: () => T): T {
	return insideRun.run(signal, start);
}

/**
 * Run `fn` in the context of a turn a run holds (`turn`, from {@link heldTurn} where the run made its call), or as is
 * when there is none.
 */
export function withHeldTurn<T>(turn: AbortSignal | undefined, fn: () => T): T {
	return turn && !turn.aborted ? insideRun.run(turn, fn) : fn();
}
