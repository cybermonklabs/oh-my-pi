// Evaluated before the real entry. The negative control of test/thread/busy-worker-park.test.ts's check of a parked
// subagent's payload: every tool result a session on this worker ends a call with stays here, in a module-level array
// that no session, run, adoption or revive state references, so a walk out from a parked subagent's own objects never
// reaches it, and the result's text outlives the session's park.
import type { AgentSessionEvent } from "../../src/session/agent-session-events";
import { onLocalSessionRegistered } from "../../src/thread/session-directory";

const keptToolResults: unknown[] = [];

function keepToolResult(event: AgentSessionEvent): void {
	if (event.type === "tool_execution_end") keptToolResults.push(event.result);
}

onLocalSessionRegistered(session => {
	session.subscribe(keepToolResult);
});
