/**
 * How a top-level session ends while its process goes on serving other sessions.
 *
 * A plain `dispose()` of a session that binds process state is the process exit: it tears down the global agent
 * lifecycle, which holds every session's kept-alive subagents, and the process-wide model clients. A host that runs
 * several top-level sessions in one process (an ACP server) ends one of them with {@link closeSession} instead, which
 * releases only the agents under that session and leaves the rest to the sessions still running. When such a host
 * ends, it runs the process exit's teardown itself ({@link runProcessExitTeardown}): its last session may have closed.
 * A model client that fails to shut down in the process exit's teardown makes it reject with a
 * {@link ModelClientShutdownError}.
 */
import { findErrors, safeErrorMessage } from "@oh-my-pi/pi-utils/type-guards";
import type { AgentSessionDisposeOptions } from "../session/agent-session-types";

/** A process-wide model client that the process exit shuts down. */
export type ModelClient = "title model" | "embedding";

/**
 * A process-wide model client that failed to shut down at a session's end: in the process exit's teardown, or the
 * embedding client's in the session's own dispose; `cause` is what it threw. The end goes on past it and closes the
 * transcript (a failed close is a failure of its own), so it loses nothing of the session: a mode that ends the process
 * reports it and exits as it would without it.
 */
export class ModelClientShutdownError extends Error {
	constructor(
		readonly client: ModelClient,
		cause: unknown,
	) {
		super(`The ${client} client failed to shut down: ${safeErrorMessage(cause)}`, { cause });
		this.name = "ModelClientShutdownError";
	}
}

/**
 * Runs teardown steps in order, each whatever the steps before it threw, and returns what they threw, in step order.
 * A step that fails must not keep the later ones from releasing what they hold. `steps` is read one step at a time,
 * each once the step before it is done.
 */
export async function runEachStep(steps: Iterable<() => unknown>): Promise<unknown[]> {
	const errors: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			errors.push(error);
		}
	}
	return errors;
}

/** `errors` (one or more) as one value to throw: a single error as it is, several in one AggregateError. */
export function combineErrors(errors: readonly unknown[], summary: string): unknown {
	if (errors.length === 1) return errors[0];
	return new AggregateError(errors, `${summary}: ${errors.map(safeErrorMessage).join("; ")}`);
}

/**
 * Throws what teardown steps threw (`errors`, in step order), so the caller gets every error: a single error as it is,
 * several in one AggregateError whose message names each. Returns when there is none.
 */
export function throwStepErrors(errors: readonly unknown[], summary: string): void {
	if (errors.length > 0) throw combineErrors(errors, summary);
}

/**
 * Every failure that a session's end rejected with (`error`) holds: the errors of each AggregateError in it, at any
 * depth, in order. An end that fails at several steps rejects with one AggregateError of what they threw. A failure's
 * own `cause` is not a failure of the end: a {@link ModelClientShutdownError} is one failure, not two. An
 * AggregateError that holds no error it can read (none, or errors that cannot be read) is a failure of its own: it
 * says that something failed without saying what, and that must not read as no failure.
 */
export function sessionEndFailures(error: unknown): unknown[] {
	return findErrors(error, candidate => !holdsFailures(candidate));
}

/** Whether `candidate` is an AggregateError that holds at least one error. Never throws. */
function holdsFailures(candidate: unknown): boolean {
	try {
		return candidate instanceof AggregateError && Array.isArray(candidate.errors) && candidate.errors.length > 0;
	} catch {
		return false;
	}
}

/**
 * Whether a session's end that rejected with `error` failed only at shutting down the model clients: every failure in
 * it ({@link sessionEndFailures}) is a {@link ModelClientShutdownError}. Anything else, a failed close of the
 * transcript included, makes it false.
 */
export function isModelClientShutdownOnly(error: unknown): boolean {
	const failures = sessionEndFailures(error);
	return failures.length > 0 && failures.every(failure => failure instanceof ModelClientShutdownError);
}

/** A session's end while the process goes on. */
type SessionClose = (options?: AgentSessionDisposeOptions) => Promise<void>;

const closes = new WeakMap<object, SessionClose>();

/** Record `close` as `session`'s end while the process goes on; `createAgentSession` records one for each session. */
export function setSessionClose(session: object, close: SessionClose): void {
	closes.set(session, close);
}

/** End `session` while the process goes on. A session with no recorded close is disposed as it is. */
export function closeSession(
	session: { dispose(options?: AgentSessionDisposeOptions): Promise<void> },
	options?: AgentSessionDisposeOptions,
): Promise<void> {
	const close = closes.get(session);
	return close ? close(options) : session.dispose(options);
}

/** The process exit's teardown of process-wide state, while a close left that state up and no exit has run it since. */
let processExitTeardown: (() => Promise<void>) | undefined;

/**
 * Record `teardown`, the process exit's teardown of process-wide state, as due: a session that binds that state was
 * closed and left it up. `undefined`: a session's dispose ran it as the process exit.
 */
export function setProcessExitTeardown(teardown: (() => Promise<void>) | undefined): void {
	processExitTeardown = teardown;
}

/**
 * Run the process exit's teardown once, unless a session's dispose ran it. A host that ends one session at a time with
 * {@link closeSession} runs it when it ends: with every session closed, no dispose is left to run it.
 */
export async function runProcessExitTeardown(): Promise<void> {
	const teardown = processExitTeardown;
	processExitTeardown = undefined;
	await teardown?.();
}
