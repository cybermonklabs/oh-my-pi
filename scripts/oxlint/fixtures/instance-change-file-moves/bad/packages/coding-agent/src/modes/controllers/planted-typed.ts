import type { AgentSession } from "../../session/agent-session";
import type { SessionJournal } from "../../session/session-journal";
import type { SessionManager } from "../../session/session-manager";

type FileMover = Pick<SessionManager, "newSession" | "fork">;

export function reviewNewFile(journal: Pick<SessionManager, "newSession">): Promise<unknown> {
	return journal.newSession();
}

export function newFileThroughOmit(rest: Omit<SessionManager, "dropSession">): Promise<unknown> {
	return rest.newSession();
}

export function forkThroughAlias(mover: FileMover): Promise<unknown> {
	return mover.fork();
}

export function newFileThroughImport(store: SessionJournal): Promise<unknown> {
	return store.newSession();
}

export function newSessionOfTheSession(session: AgentSession): Promise<unknown> {
	return session.newSession();
}
