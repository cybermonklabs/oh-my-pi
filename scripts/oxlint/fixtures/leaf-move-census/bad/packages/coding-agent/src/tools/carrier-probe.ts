// Planted: a new function that reaches the full manager through a carrier type, and one that takes it by name.
import type { AgentSessionConfig } from "../session/agent-session-types";
import type { SessionManager } from "../session/session-manager";

export function moveThroughCarrier(config: AgentSessionConfig, entryId: string): void {
	config.sessionManager.branch(entryId);
	void config.sessionManager.fork();
	void config.sessionManager.newSession();
}

export function moveThroughNamedManager(manager: SessionManager | undefined, entryId: string): void {
	manager?.branch(entryId);
	void (manager as SessionManager).newSession();
	const { fork } = manager!;
	void fork;
}

/** Quiet: a `branch` or `fork` on a receiver not named as a session manager. */
export function quietShell(shell: { branch(id: string): void; fork(): void }, entryId: string): void {
	shell.branch(entryId);
	shell.fork();
}
