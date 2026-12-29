// Evaluated before the real entry, so its listener runs before the worker's session publisher. When a session of
// the agent named below is constructed on this worker, its spawn has already opened the agent's MCP view on main.
// The worker then posts that view's scope on the channel and exits, as a crash during session construction does:
// main never hears of the session. test/thread/busy-worker-park.test.ts spawns that agent and listens on the
// channel. Tests import this module's types only: importing it would make the importing thread run the listener.
import { onLocalSessionRegistered } from "../../src/thread/session-directory";

/** The agent whose session's construction ends this worker. */
const UNPUBLISHED_AGENT = "Unpublished";

/** What the worker posts on the channel before it exits. */
export interface SubagentUnpublishedScope {
	readonly scope: string;
}

const channel = new BroadcastChannel("omp-test-subagent-unpublished");
onLocalSessionRegistered(session => {
	if (session.getAgentId() !== UNPUBLISHED_AGENT) return;
	const posted: SubagentUnpublishedScope = { scope: session.sessionManager.getSessionId() };
	channel.postMessage(posted);
	process.exit(1);
});
