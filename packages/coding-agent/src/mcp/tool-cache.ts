/**
 * Tools each MCP server had when it last connected, kept in agent.db.
 *
 * A session offers them for a `lazy` server it has not started. The MCP host's own store cannot answer
 * for such a server: it is keyed by resolved credentials, and resolving those may run a `!command` that
 * asks the user for approval, which is what `lazy` postpones.
 */
import { isRecord, logger, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { AgentStorageApi } from "../session/agent-storage";
import type { MCPServerConfig, MCPToolDefinition } from "./types";

const CACHE_VERSION = 1;
const CACHE_PREFIX = "mcp_tools:";
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * Settings of when and how a server is used, not of which server it is: a change of one keeps the entry.
 * Entries outlive an upgrade, so the hash of an unchanged config must stay the same.
 */
const POLICY_KEYS = ["lazy", "enabled", "timeout", "requestIdFormat", "instructions"] as const;

function configHash(config: MCPServerConfig): string {
	const identity = { ...config };
	for (const key of POLICY_KEYS) delete identity[key];
	return Bun.SHA256.hash(stableStringifyJson(identity), "hex");
}

export class MCPToolCache {
	readonly #storage: AgentStorageApi;

	constructor(storage: AgentStorageApi) {
		this.#storage = storage;
	}

	/** The tools stored for `serverName`, unless they are of another server than `config` describes. */
	get(serverName: string, config: MCPServerConfig): MCPToolDefinition[] | undefined {
		const raw = this.#storage.getCache(CACHE_PREFIX + serverName);
		if (!raw) return undefined;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			logger.warn("MCP tool cache entry unreadable", { path: `mcp:${serverName}`, error: String(error) });
			return undefined;
		}
		if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !Array.isArray(parsed.tools)) return undefined;
		return parsed.configHash === configHash(config) ? (parsed.tools as MCPToolDefinition[]) : undefined;
	}

	set(serverName: string, config: MCPServerConfig, tools: readonly MCPToolDefinition[]): void {
		const payload = JSON.stringify({ version: CACHE_VERSION, configHash: configHash(config), tools });
		this.#storage.setCache(CACHE_PREFIX + serverName, payload, Math.floor((Date.now() + CACHE_TTL_MS) / 1_000));
	}
}
