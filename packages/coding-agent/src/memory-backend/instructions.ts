import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
import { promptToolRefs } from "../tools/builtin-names";
import type { MemoryBackend, MemoryInstructions, MemoryInstructionsAudience } from "./types";

export function renderMemoryInstructions(
	instructions: MemoryInstructions | undefined,
	audience: MemoryInstructionsAudience,
): string | undefined {
	return typeof instructions === "function" ? instructions(audience) : instructions;
}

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
