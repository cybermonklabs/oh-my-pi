/**
 * How a top-level session ends while its process goes on serving other sessions.
 *
 * A plain `dispose()` of a session that binds process state is the process exit: it tears down the global agent
 * lifecycle, which holds every session's kept-alive subagents, and the process-wide model clients. A host that runs
 * several top-level sessions in one process (an ACP server) ends one of them with {@link closeSession} instead, which
 * releases only the agents under that session and leaves the rest to the sessions still running. When such a host
 * ends, it runs the process exit's teardown itself ({@link runProcessExitTeardown}): its last session may have closed.
 */
import type { AgentSessionDisposeOptions } from "../session/agent-session-types";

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
