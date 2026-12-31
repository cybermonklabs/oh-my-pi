import type { CreateAgentSessionOptions } from "../sdk";

export const SEANCE_AGENT_NAME = "seance";

/** The consulted session's artifacts dir of a seance fork, from the `seanceSource` its header names. */
export function seanceSourceArtifactsDir(
	header: { readonly seanceSource?: string } | null | undefined,
): string | undefined {
	const source = header?.seanceSource;
	return source?.endsWith(".jsonl") ? source.slice(0, -".jsonl".length) : undefined;
}

/** {@link seanceSourceArtifactsDir} of a shown session: a worker-homed mirror publishes it; a local manager reads its header. */
export function viewSeanceSourceArtifactsDir(manager: {
	getHeader?(): { readonly seanceSource?: string } | null;
	getSeanceSourceArtifactsDir?(): string | undefined;
}): string | undefined {
	if (manager.getSeanceSourceArtifactsDir) return manager.getSeanceSourceArtifactsDir();
	return seanceSourceArtifactsDir(manager.getHeader?.());
}

/** Session capabilities shared by fresh startup and cold restoration. */
export function seanceIsolationOptions(cwd: string) {
	return {
		disableExtensionDiscovery: true,
		restrictToolNames: true,
		enableMCP: false,
		mcpManager: undefined,
		mcpTools: [],
		enableIrc: false,
		enableLsp: false,
		spawns: "",
		additionalDirectories: [],
		inheritedSessionAgents: undefined,
		contextFiles: [],
		skills: [],
		// No reload hook either: `/reload tree` would fold the parent's rules, context files and skills into a consult.
		inheritContext: undefined,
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
