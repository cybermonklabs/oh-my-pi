import type { AgentSessionConfig } from "../../session/agent-session-types";

// A holder takes the session manager off a carrier's property under a name the name-only writer checks do not read.
export function probeAliasHolder(config: AgentSessionConfig, entryId: string): void {
	const journal = config.sessionManager;
	journal.branch(entryId);
}

// The same through a destructured parameter.
export function probeDestructuredHolder({ sessionManager: journal }: AgentSessionConfig): void {
	void journal.fork();
}

// sdk.ts's form: an alias of the scope's full manager; an assignment, a destructured default and a fallback.
export function probeScopeAlias(fullSessionManager: AgentSessionConfig["sessionManager"], other: unknown): unknown[] {
	const probeJournal = fullSessionManager;
	let later: unknown;
	later = other;
	later = fullSessionManager;
	const { sessionManager: held = other } = { sessionManager: fullSessionManager };
	const either = other ?? fullSessionManager;
	return [probeJournal, later, held, either];
}
