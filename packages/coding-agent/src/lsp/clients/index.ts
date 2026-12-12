import { logger } from "@oh-my-pi/pi-utils";
import type { LspSession } from "../session";
import type { LinterClient, ServerConfig } from "../types";
import { BiomeClient } from "./biome-client";
import { resolveBiomeProject } from "./biome-project";
import { LspLinterClient } from "./lsp-linter-client";

export * from "./biome-client";
export * from "./lsp-linter-client";
export * from "./swiftlint-client";

interface CachedClient {
	client: LinterClient;
	config: ServerConfig;
	sessionCwd: string;
	uses: number;
	disposal?: Promise<void>;
}

const clientCache = new Map<string, CachedClient>();
const retiredClients = new Set<CachedClient>();
const MAX_CACHED_CLIENTS = 128;

export interface LinterClientLease {
	readonly client: LinterClient;
	release(): void;
}

function disposeClient(entry: CachedClient): Promise<void> {
	if (!entry.disposal) {
		entry.disposal = Promise.resolve().then(() => entry.client.dispose?.());
		void entry.disposal.then(
			() => retiredClients.delete(entry),
			error => {
				retiredClients.delete(entry);
				logger.error("Linter client disposal failed", { error: String(error) });
			},
		);
	}
	return entry.disposal;
}

function retireClient(entry: CachedClient): void {
	retiredClients.add(entry);
	if (entry.uses === 0) void disposeClient(entry);
}

export function isBiomeServer(config: ServerConfig): boolean {
	return config.createClient === BiomeClient.create;
}

/** Acquire the target's adapter and keep Biome requests owned by their session. */
export function runLinterRequest<T>(
	serverName: string,
	config: ServerConfig,
	cwd: string,
	target: string,
	request: (client: LinterClient, signal?: AbortSignal) => Promise<T>,
	signal?: AbortSignal,
	lspSession?: LspSession,
): Promise<T> {
	const run = async (requestSignal?: AbortSignal): Promise<T> => {
		const lease = await acquireLinterClient(serverName, config, cwd, target);
		try {
			requestSignal?.throwIfAborted();
			return await request(lease.client, requestSignal);
		} finally {
			lease.release();
		}
	};
	return lspSession && isBiomeServer(config) ? lspSession.run(signal, run) : run(signal);
}

/** Resolve the target's project, then count its use before exposing the adapter. */
export async function acquireLinterClient(
	serverName: string,
	config: ServerConfig,
	cwd: string,
	target: string,
): Promise<LinterClientLease> {
	const sessionCwd = cwd;
	if (isBiomeServer(config)) {
		const project = await resolveBiomeProject(config, target, cwd);
		config = project.config;
		cwd = project.cwd;
	}
	const key = JSON.stringify([serverName, sessionCwd, cwd, config]);
	let entry = clientCache.get(key);
	if (entry && entry.config.createClient === config.createClient) {
		clientCache.delete(key);
		clientCache.set(key, entry);
	} else {
		// Construct before changing ownership: a throwing factory leaves the cache intact.
		const client = config.createClient ? config.createClient(config, cwd) : LspLinterClient.create(config, cwd);
		if (entry) {
			clientCache.delete(key);
			retireClient(entry);
		}
		entry = { client, config, sessionCwd, uses: 0 };
		clientCache.set(key, entry);
		// Only reusable adapters are bounded. Active requests and native memory are not.
		while (clientCache.size > MAX_CACHED_CLIENTS) {
			const oldest = clientCache.entries().next().value;
			if (!oldest) break;
			clientCache.delete(oldest[0]);
			retireClient(oldest[1]);
		}
	}
	entry.uses++;
	const acquired = entry;
	let released = false;
	return {
		client: acquired.client,
		release() {
			if (released) return;
			released = true;
			acquired.uses--;
			if (acquired.uses === 0 && retiredClients.has(acquired)) void disposeClient(acquired);
		},
	};
}

/** Explicit reload cancels and joins cached and retired cleanup, even for busy adapters. */
export async function clearLinterClientCache(cwd?: string): Promise<void> {
	for (const [key, entry] of clientCache) {
		if (cwd !== undefined && entry.sessionCwd !== cwd) continue;
		clientCache.delete(key);
		retiredClients.add(entry);
	}
	const pending: Promise<void>[] = [];
	for (const entry of retiredClients) {
		if (cwd !== undefined && entry.sessionCwd !== cwd) continue;
		pending.push(disposeClient(entry));
	}
	const results = await Promise.allSettled(pending);
	for (const result of results) {
		if (result.status === "rejected") throw result.reason;
	}
}
