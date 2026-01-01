import type { AgentSessionConfig } from "../../session/agent-session-types";
import type { SessionJournalView } from "../../session/session-manager";

// Forms that are no alias: an annotated holder, a session manager's own name kept (declared, destructured, renamed
// to another manager name), and another manager's value under any name.
export function namedForms(config: AgentSessionConfig, jobs: { asyncJobManager: unknown }): unknown[] {
	const journal: SessionJournalView = config.sessionManager;
	const sessionManager = config.sessionManager;
	const { sessionManager: manager } = config;
	const pending = jobs.asyncJobManager;
	return [journal, sessionManager, manager, pending];
}

// The shorthand destructure keeps the name; a package manager's name is no session manager.
export function shorthand({ sessionManager }: AgentSessionConfig, manifest: { manager?: string }): unknown[] {
	const tool = manifest.manager ?? "npm";
	return [sessionManager, tool];
}
