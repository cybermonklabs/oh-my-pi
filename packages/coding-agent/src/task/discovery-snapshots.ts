/**
 * Latest agent discovery scan per cwd, effective extension roots and provider switches:
 * the definitions the task tools there list. A scan is
 * published when a task tool's creation scan or an explicit rescan
 * (`refreshAgentDiscovery`) settles. Kept apart from the task tool so the
 * session's prompt surface can snapshot the list without importing the tool.
 */
import * as path from "node:path";
import type { EffectiveExtensionRoots } from "../capability/types";
import { getAgentDiscoverySources } from "./discovery";
import type { AgentDefinition } from "./types";

const snapshots = new Map<string, readonly AgentDefinition[]>();

/** Stable identity shared by creation scans, rescans and prompt snapshots. */
export function discoveryCacheKey(
	cwd: string,
	extensionRoots?: EffectiveExtensionRoots,
	sources: number = getAgentDiscoverySources(),
): string {
	return `${path.resolve(cwd)}\0${sources}\0${JSON.stringify(extensionRoots ?? null)}`;
}

/**
 * The latest published scan for `cwd`, `extensionRoots` and the provider switches `sources` (read now unless given);
 * undefined before any settled.
 */
export function publishedAgentDiscovery(
	cwd: string,
	extensionRoots?: EffectiveExtensionRoots,
	sources?: number,
): readonly AgentDefinition[] | undefined {
	return snapshots.get(discoveryCacheKey(cwd, extensionRoots, sources));
}

/** Publishes a settled scan under its {@link discoveryCacheKey}. */
export function publishAgentDiscovery(key: string, agents: readonly AgentDefinition[]): void {
	snapshots.set(key, agents);
}

/** Drops every published scan. */
export function clearPublishedAgentDiscovery(): void {
	snapshots.clear();
}
