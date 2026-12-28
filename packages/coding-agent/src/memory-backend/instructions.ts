import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
import { promptToolRefs } from "../tools/builtin-names";
import type { MemoryBackend, MemoryInstructions, MemoryInstructionsAudience } from "./types";

/** `instructions` rendered for `audience`; text reads the same for every audience. */
export function renderMemoryInstructions(
	instructions: MemoryInstructions | undefined,
	audience: MemoryInstructionsAudience,
): string | undefined {
	return typeof instructions === "function" ? instructions(audience) : instructions;
}

/**
 * What the backend's instructions say to `session` itself (`/memory view`): rendered for the session's own top-level
 * and mounted tools, as `promptToolRefs` names them; without a session, for none.
 */
export async function viewMemoryInstructions(
	backend: MemoryBackend,
	agentDir: string,
	cwd: string,
	settings: Settings,
	session?: AgentSession,
): Promise<string | undefined> {
	const toolRefs = session
		? promptToolRefs(
				{ get: name => session.getToolByName(name) },
				session.getActiveToolNames(),
				session.getMountedToolCommandNames(),
			)
		: {};
	return renderMemoryInstructions(await backend.buildDeveloperInstructions(agentDir, cwd, settings, session), {
		toolRefs,
	});
}
