import {
	type ExtensionActions,
	type ExtensionContextActions,
	type ExtensionRunner,
	type LoadExtensionsResult,
	toExtensionPathEntry,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";

/** Options that switch off every ambient discovery source (extensions, skills, context, MCP, LSP, Python). */
export function bareSessionOptions(): CreateAgentSessionOptions {
	return {
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	};
}

/** Model the SDK's owned preload result without rerunning loaded factories. */
export function ownedExtensionsResult(
	preloaded?: CreateAgentSessionOptions["preloadedExtensions"],
): LoadExtensionsResult {
	if (!preloaded) return { extensions: [], errors: [], runtime: new ExtensionRuntime() };
	return {
		...preloaded,
		extensions: [...preloaded.extensions],
		preparedExtensions: preloaded.preparedExtensions?.map(prepared => toExtensionPathEntry(prepared)),
	};
}

export const noopExtensionActions = (): ExtensionActions => ({
	sendMessage: () => {},
	sendUserMessage: async () => {},
	appendEntry: () => {},
	setLabel: () => {},
	getActiveTools: () => [],
	getAllTools: () => [],
	setActiveTools: async () => {},
	getCommands: () => [],
	setModel: async () => false,
	getThinkingLevel: () => undefined,
	setThinkingLevel: () => {},
	getSessionName: () => undefined,
	setSessionName: async () => {},
});

export const noopContextActions = (): ExtensionContextActions => ({
	getModel: () => undefined,
	isIdle: () => true,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: async () => {},
	getSystemPrompt: () => [],
	getSkills: () => [],
	setSkillHidden: async () => {},
});

/** Stands in for a mode controller's `initialize` so handlers bind and buffered events flush. */
export function initializeRunnerForTest(runner: ExtensionRunner | undefined): void {
	runner?.initialize(noopExtensionActions(), noopContextActions());
}
