import type { AsyncJobManagerView } from "../../async/job-manager";
import type { IrcBus, IrcBusReads } from "../../irc/bus";
import type { AgentSessionConfig } from "../../session/agent-session-types";
import type { SessionJournalView, SessionManager } from "../../session/session-manager";

interface Courier {
	send(message: string): void;
}

interface Relay extends Courier {
	name: string;
}

type Mover = { branch(id: string): void };

// Casts that give a view's writers back: to a full type, to a type literal or a same-file type that declares a
// writer, to a carrier, through an indexed access by a full property or a writer, and through a type query.
export function plantedCasts(
	view: SessionJournalView,
	jobs: AsyncJobManagerView,
	bus: IrcBusReads,
	session: Holder,
): unknown[] {
	return [
		view as SessionManager,
		view as unknown as { branch(id: string): void },
		<SessionManager>view,
		bus as unknown as Courier,
		bus as unknown as Relay,
		view as unknown as Mover,
		jobs as unknown as AgentSessionConfig,
		session as unknown as AgentSessionConfig["sessionManager"],
		view as unknown as SessionManager["branch"],
		view as unknown as typeof session.sessionManager,
		bus as unknown as Promise<IrcBus>,
		view as unknown as import("../../session/session-manager").SessionManager,
		jobs as unknown as { cancelAll: (owner: string) => void },
	];
}

interface Holder {
	sessionManager: SessionJournalView;
}
