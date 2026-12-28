import type { AgentSession } from "../../session/agent-session";
import type { SessionJournal } from "../../session/session-journal";
import type { SessionManager } from "../../session/session-manager";

type LeafMover = Pick<SessionManager, "branch" | "fork">;

export function reviewMoveLeaf(journal: Pick<SessionManager, "branch">, id: string): void {
	journal.branch(id);
}

export function moveThroughOmit(rest: Omit<SessionManager, "resetLeaf">, id: string): void {
	rest.branch(id);
}

export function moveThroughAlias(mover: LeafMover, id: string): void {
	mover.fork(id);
}

export async function moveThroughNesting(pending: Promise<Readonly<LeafMover>>, id: string): Promise<void> {
	(await pending).branch(id);
}

export function moveThroughImport(store: SessionJournal, id: string): void {
	store.branch(id);
}

export function branchTheSession(session: AgentSession, id: string): void {
	session.branch(id);
}
