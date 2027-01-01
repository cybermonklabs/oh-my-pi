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
 * A process-wide model client that failed to shut down in the process exit's teardown; `cause` is what it threw. The
 * clients shut down after the session's own dispose, so the transcript is closed by then and the failure loses nothing
 * of the session: a mode that ends the process reports it and exits as it would without it.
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
 * Every failure that a session's end rejected with (`error`) holds: the errors of each AggregateError in it, at any
 * depth, in order. An end that fails at several steps rejects with one AggregateError of what they threw. A failure's
 * own `cause` is not a failure of the end: a {@link ModelClientShutdownError} is one failure, not two.
 */
export function sessionEndFailures(error: unknown): unknown[] {
	return findErrors(error, candidate => !(candidate instanceof AggregateError));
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
