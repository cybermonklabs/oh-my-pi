import { logger } from "@oh-my-pi/pi-utils";
import type { LspSourcePolicy } from "../config";
import type { LspSession } from "../session";
import type { LinterClient, ServerConfig } from "../types";
import { BiomeClient } from "./biome-client";
import { BiomeCleanupError, BiomeLeftRunError, BiomeRouteClosedError } from "./biome-process";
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
		// Starts disposal now; a synchronous throw becomes this promise's rejection.
		entry.disposal = (async () => {
			await entry.client.dispose?.();
		})();
		void entry.disposal.then(
			() => retiredClients.delete(entry),
			error => {
				retiredClients.delete(entry);
				logger.error("Linter client disposal failed", { error });
			},
		);
	}
	return entry.disposal;
}

function retireClient(key: string, entry: CachedClient): void {
	clientCache.delete(key);
	retiredClients.add(entry);
	if (entry.uses === 0) void disposeClient(entry);
}

export function isBiomeServer(config: ServerConfig): boolean {
	return config.createClient === BiomeClient.create;
}

/** Acquire the target's adapter and bind native work to its requesting session. */
export function runLinterRequest<T>(
	serverName: string,
	config: ServerConfig,
	cwd: string,
	target: string,
	request: (client: LinterClient, signal?: AbortSignal) => Promise<T>,
	signal?: AbortSignal,
	lspSession?: LspSession,
	sourcePolicy?: LspSourcePolicy,
): Promise<T> {
	const run = async (requestSignal?: AbortSignal): Promise<T> => {
		requestSignal?.throwIfAborted();
		const lease = await acquireLinterClient(serverName, config, cwd, target, sourcePolicy);
		// A request can end while its native tree is still exiting, or while the tree runs on for another request that
		// joined it; the adapter stays leased until that tree's exit is confirmed, and for good when the link to the
		// thread that ran the request closed before it answered.
		let exiting: Promise<void> | undefined;
		try {
			requestSignal?.throwIfAborted();
			return await request(lease.client, requestSignal);
		} catch (error) {
			if (error instanceof BiomeCleanupError || error instanceof BiomeLeftRunError) exiting = error.run.exited;
			else if (error instanceof BiomeRouteClosedError) exiting = error.exited;
			throw error;
		} finally {
			if (exiting) void exiting.then(lease.release);
			else lease.release();
		}
	};
	return lspSession && isBiomeServer(config) ? lspSession.run(signal, run) : run(signal);
}

/** Resolve the applicable project/executable before choosing a cached adapter. */
export async function acquireLinterClient(
	serverName: string,
	config: ServerConfig,
	cwd: string,
	target: string,
	sourcePolicy?: LspSourcePolicy,
): Promise<LinterClientLease> {
	const sessionCwd = cwd;
	if (isBiomeServer(config)) {
		const project = await resolveBiomeProject(config, target, cwd, sourcePolicy);
		config = project.config;
		cwd = project.cwd;
	}
	const key = JSON.stringify([serverName, sessionCwd, cwd, config]);
	let entry = clientCache.get(key);
	if (entry && entry.config.createClient === config.createClient) {
		clientCache.delete(key);
		clientCache.set(key, entry);
	} else {
		// A failed factory must leave the existing entry and its ownership intact.
		const client = config.createClient ? config.createClient(config, cwd) : LspLinterClient.create(config, cwd);
		if (entry) retireClient(key, entry);
		entry = { client, config, sessionCwd, uses: 0 };
		clientCache.set(key, entry);
	}
	entry.uses++;
	// Bound reusable adapters, not active requests or native memory. Busy entries
	// remain owned outside the map until their last request releases them.
	while (clientCache.size > MAX_CACHED_CLIENTS) {
		const oldest = clientCache.entries().next().value;
		if (oldest) retireClient(oldest[0], oldest[1]);
	}
	let released = false;
	return {
		client: entry.client,
		release: () => {
			if (released) return;
			released = true;
			entry.uses--;
			if (entry.uses === 0 && retiredClients.has(entry)) void disposeClient(entry);
		},
	};
}

/** Immediately dispose cached and retired adapters in scope and join their cleanup. */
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
