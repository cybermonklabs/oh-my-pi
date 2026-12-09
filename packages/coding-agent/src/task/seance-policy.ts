import type { CreateAgentSessionOptions } from "../sdk";

export const SEANCE_AGENT_NAME = "seance";

/**
 * Session capabilities shared by fresh startup and cold restoration. A consult
 * reads its source with `read`, `grep`, and `glob` only: no extension, MCP,
 * IRC, LSP, spawn, workspace-root, context-file, skill, rule, template, or
 * memory capability of the caller reaches it.
 */
export function seanceIsolationOptions(cwd: string) {
	return {
		disableExtensionDiscovery: true,
		restrictToolNames: true,
		allowRestrictedExtensionTools: false,
		enableMCP: false,
		mcpManager: undefined,
		mcpTools: [],
		enableIrc: false,
		enableLsp: false,
		spawns: "",
		additionalDirectories: [],
		inheritedSessionAgents: undefined,
		contextFiles: [],
		noContextFiles: true,
		skills: [],
		workspaceTree: {
			rootPath: cwd,
			rendered: "",
			truncated: false,
			totalLines: 0,
			agentsMdFiles: [],
		},
		promptTemplates: [],
		rules: [],
		extensionRoots: undefined,
		preloadedExtensionPaths: [],
		preloadedPreparedExtensions: [],
		preloadedCustomToolPaths: [],
		customTools: undefined,
		localProtocolOptions: undefined,
		parentHindsightSessionState: undefined,
		parentMnemopiSessionState: undefined,
	} satisfies Partial<CreateAgentSessionOptions>;
}
