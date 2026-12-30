import type { AnthropicRequestControls, Model, Tool } from "../types";
import { withoutDisabledExperimentalBetas } from "./anthropic-beta-kill-switch";

/** The tool controls a response recorded (`requestControls.tools`): what its request declared, deferred and made active. */
export type AnthropicToolControls = NonNullable<AnthropicRequestControls["tools"]>;

/** What a live request declares in its top-level `tools` ({@link declareAnthropicTools}). */
export interface AnthropicToolDeclaration {
	/** The declared names, in wire order. */
	declared: string[];
	/** {@link declared} as a set. */
	declaredSet: Set<string>;
	/** The declared names sent with `defer_loading`. */
	deferred: Set<string>;
	/** The definition of each declared name, in wire order, a deferred one with `deferLoading`. */
	tools: Tool[];
	/** The definition each declared name goes out with, without the deferral flag. */
	definitions: Map<string, Tool>;
}

/**
 * The top-level `tools` a live request declares on a model that keeps its tool
 * declaration ({@link anthropicKeepsToolDeclaration}): the declaration `latest`
 * (the tool controls the newest response recorded) holds, minus names with no
 * definition in `tools` or `inactiveTools`, plus newly active tools appended
 * with `defer_loading`. Without a record, `tools` as given. A name in
 * `supersededTools` goes out with the definition it was declared with: its
 * present one follows by value.
 */
export function declareAnthropicTools(
	tools: readonly Tool[],
	inactiveTools: readonly Tool[] | undefined,
	latest: AnthropicToolControls | undefined,
	supersededTools?: readonly Tool[],
): AnthropicToolDeclaration {
	const known = new Map<string, Tool>();
	for (const tool of tools) known.set(tool.name, tool);
	for (const tool of inactiveTools ?? []) {
		if (!known.has(tool.name)) known.set(tool.name, tool);
	}
	for (const tool of supersededTools ?? []) known.set(tool.name, tool);
	// A declared name without a definition cannot be re-sent: accepted cache miss (e.g. after a resume).
	const declared = latest ? latest.declared.filter(name => known.has(name)) : [...new Set(tools.map(tool => tool.name))];
	const declaredSet = new Set(declared);
	const deferred = new Set<string>();
	if (latest) {
		for (const name of latest.deferred) {
			if (declaredSet.has(name)) deferred.add(name);
		}
		for (const tool of tools) {
			if (declaredSet.has(tool.name)) continue;
			declared.push(tool.name);
			declaredSet.add(tool.name);
			deferred.add(tool.name);
		}
		// The API rejects a declaration whose tools are all deferred (a tool-less
		// conversation gaining tools, or a resume that kept none of the loaded
		// ones), so load them all and let the controls replay availability.
		if (declared.every(name => deferred.has(name))) deferred.clear();
	} else if (tools.length > 0) {
		for (const tool of inactiveTools ?? []) {
			if (declaredSet.has(tool.name)) continue;
			declared.push(tool.name);
			declaredSet.add(tool.name);
			deferred.add(tool.name);
		}
	}
	const definitions = new Map<string, Tool>();
	const declaredTools: Tool[] = [];
	for (const name of declared) {
		const tool = known.get(name);
		if (!tool) continue;
		definitions.set(name, tool);
		declaredTools.push(deferred.has(name) ? { ...tool, deferLoading: true } : tool);
	}
	return { declared, declaredSet, deferred, tools: declaredTools, definitions };
}

/**
 * Whether requests on `model` keep their top-level tool declaration across a
 * conversation, announcing availability changes as controls instead: a tool
 * taken off the roster stays declared ({@link anthropicDeclaredTools}). Read
 * off the compat the request goes out with ({@link withoutDisabledExperimentalBetas}):
 * Claude Code's kill switch turns mid-conversation tool changes off, and a
 * request then declares the active tools alone.
 */
export function anthropicKeepsToolDeclaration(model: Model<"anthropic-messages">): boolean {
	return withoutDisabledExperimentalBetas(model).compat.supportsMidConversationToolChanges === true;
}

/**
 * The top-level `tools` a live request declares, in wire order, on a model that
 * keeps its tool declaration ({@link anthropicKeepsToolDeclaration}): `latest`,
 * the tool controls the newest response recorded (`requestControls.tools`),
 * minus each name with no definition in `tools` (the active tools) or
 * `inactiveTools` (the withdrawn ones the sender can re-declare), plus each
 * newly active tool, appended with `deferLoading`.
 */
export function anthropicDeclaredTools(
	tools: readonly Tool[],
	inactiveTools: readonly Tool[] | undefined,
	latest: AnthropicToolControls,
): Tool[] {
	return declareAnthropicTools(tools, inactiveTools, latest).tools;
}
