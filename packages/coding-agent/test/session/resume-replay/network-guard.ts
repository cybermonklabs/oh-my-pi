import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";
import type { Model } from "@oh-my-pi/pi-ai";

/**
 * Where the replay's models.yml routes every provider: the model stand-in in the child's preload. The catalog resolves
 * compat by host class and counts a `.local` name as a local serving backend (pi-catalog `hasLocalLoopbackBaseUrl`), as
 * it counts the recorded gateway's cluster address, so the stand-in's name keeps that class.
 */
export const REPLAY_MODEL_BASE_URL = "http://model.replay.local";
/** The stand-in accepts any credential; the provider only needs one to send its requests. */
export const REPLAY_MODEL_STANDIN_AUTH = "replay-standin";

/** The address the product's models.dev catalog comes from (`MODELS_DEV_URL` in pi-catalog). */
export const MODELS_DEV_CATALOG_URL = "https://catalog.stencil.so/models.json.zstd";

/**
 * The models.dev catalog the model stand-in serves to the recorded provider's own discovery: only the
 * recorded model, with the capabilities it was recorded with, zstd-compressed JSON as the catalog host
 * serves it. The same model gives the same bytes in both ways.
 */
export function replayModelsDevCatalog(model: Model): Uint8Array {
	const entry = {
		id: model.id,
		name: model.name,
		tool_call: true,
		reasoning: model.reasoning === true,
		modalities: { input: [...model.input], output: ["text"] },
		cost: {
			input: model.cost.input,
			output: model.cost.output,
			cache_read: model.cost.cacheRead,
			cache_write: model.cost.cacheWrite,
		},
		limit: { context: model.contextWindow, output: model.maxTokens },
	};
	return Bun.zstdCompressSync(Buffer.from(JSON.stringify({ [model.provider]: { models: { [model.id]: entry } } })), {
		level: 3,
	});
}

export function replayModelKey(model: Pick<Model, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

/** A subprocess a guarded process spawned, as its environment reaches it. */
export interface ReplaySpawn {
	argv: string[];
	/** Each proxy variable the subprocess's environment holds. */
	proxy: Record<string, string>;
	/** Whether that environment still holds NO_PROXY or no_proxy. */
	noProxy: boolean;
}

export interface ReplayNetworkPolicy {
	allowed: string[];
	refusingProxy: string;
	onRefusal(kind: string, target: string): void;
	onSpawn(spawn: ReplaySpawn): void;
}

const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

type Callable = (this: unknown, ...args: unknown[]) => unknown;

export function loopbackEndpoint(value: string): string {
	const url = new URL(value);
	if (!/^127(?:\.\d{1,3}){3}$/.test(url.hostname) && url.hostname !== "[::1]") throw new Error("non-loopback-service");
	if (!url.port) throw new Error("service-port-required");
	return `${url.hostname.replace(/^\[|\]$/g, "")}:${url.port}`;
}

export function validateReplayDsn(value: string, expected: string): URL {
	const url = new URL(value);
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("postgres-required");
	if (loopbackEndpoint(url.href) !== expected) throw new Error("sql-destination-not-counting-proxy");
	if (url.searchParams.get("sslmode") !== "disable") throw new Error("sql-encryption-must-be-disabled");
	return url;
}

// Bun's own functions (Bun.spawn, Bun.connect) are writable but not configurable, while the Node
// default exports are configurable: each slot is replaced the one way its descriptor permits.
function replace(owner: object, name: string, value: Callable): void {
	const descriptor = Object.getOwnPropertyDescriptor(owner, name);
	if (descriptor?.writable) Reflect.set(owner, name, value);
	else if (descriptor?.configurable)
		Object.defineProperty(owner, name, {
			configurable: true,
			enumerable: descriptor.enumerable,
			writable: true,
			value,
		});
	else throw new Error(`replay-guard-unpatchable:${name}`);
	if (Reflect.get(owner, name) !== value) throw new Error(`replay-guard-unpatchable:${name}`);
}

export function installNetworkGuard(policy: ReplayNetworkPolicy): { fetch: typeof fetch } {
	const allowed = new Set(policy.allowed.map(loopbackEndpoint));
	const originalFetch = globalThis.fetch;
	const refuse = (kind: string, target: string): never => {
		policy.onRefusal(kind, target);
		throw new Error("replay-network-refused");
	};
	const check = (kind: string, args: unknown[]): void => {
		const first = args[0];
		// net.connect/createConnection hand Socket#connect their normalized [options, callback] pair.
		if (Array.isArray(first)) return check(kind, first);
		let host: unknown;
		let port: unknown;
		if (typeof first === "object" && first !== null) {
			if (Reflect.get(first, "path") || Reflect.get(first, "unix")) refuse(kind, "unix");
			host = Reflect.get(first, "hostname") ?? Reflect.get(first, "host");
			port = Reflect.get(first, "port");
		} else {
			port = first;
			host = args[1];
		}
		const destination = `${String(host ?? "localhost")}:${String(port ?? "")}`;
		if (!allowed.has(destination)) refuse(kind, destination);
	};
	const wrapSocket = (owner: object, name: string): void => {
		const original = Reflect.get(owner, name) as Callable;
		replace(owner, name, function (this: unknown, ...args: unknown[]) {
			check(name, args);
			return original.apply(this, args);
		});
	};
	for (const [owner, names] of [
		[net.Socket.prototype, ["connect"]],
		[net, ["connect", "createConnection"]],
		[tls, ["connect"]],
		[Bun, ["connect"]],
	] as const)
		for (const name of names) wrapSocket(owner, name);
	for (const [owner, names] of [
		[dns, ["lookup", "resolve", "resolve4", "resolve6"]],
		[dns.promises, ["lookup", "resolve", "resolve4", "resolve6"]],
		[Bun.dns, ["lookup"]],
		[dgram, ["createSocket"]],
	] as const) {
		for (const name of names) replace(owner, name, (...args: unknown[]) => refuse(name, String(args[0])));
	}
	globalThis.WebSocket = class {
		constructor(url: string | URL) {
			refuse("websocket", String(url));
		}
	} as unknown as typeof WebSocket;
	const checkedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : input);
		let endpoint = "";
		try {
			endpoint = loopbackEndpoint(url.href);
		} catch {
			refuse("fetch", url.origin);
		}
		if (!allowed.has(endpoint)) refuse("fetch", endpoint);
		return originalFetch(input, init);
	};
	globalThis.fetch = Object.assign(checkedFetch, {
		preconnect: (url: string | URL) => refuse("fetch.preconnect", String(url)),
	}) as typeof fetch;
	const subprocessEnv = (provided: unknown): Record<string, string> => {
		const env = { ...(provided && typeof provided === "object" ? provided : process.env) } as Record<string, string>;
		delete env.NO_PROXY;
		delete env.no_proxy;
		for (const key of PROXY_VARIABLES) env[key] = policy.refusingProxy;
		return env;
	};
	for (const [owner, names] of [
		[Bun, ["spawn", "spawnSync"]],
		[childProcess, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]],
	] as const) {
		for (const name of names) {
			const original = Reflect.get(owner, name) as Callable;
			replace(owner, name, function (this: unknown, ...args: unknown[]) {
				const first = args[0];
				const argv = Array.isArray(first)
					? first.map(String)
					: typeof first === "object" && first !== null
						? (Reflect.get(first, "cmd") as unknown[]).map(String)
						: [String(first), ...(Array.isArray(args[1]) ? args[1].map(String) : [])];
				let env: Record<string, string>;
				if (owner === Bun && !Array.isArray(first) && typeof first === "object" && first !== null) {
					env = subprocessEnv(Reflect.get(first, "env"));
					args[0] = { ...first, env };
				} else {
					const index = owner === Bun || !Array.isArray(args[1]) ? 1 : 2;
					const options = args[index];
					// A callback in the options slot (exec(cmd, callback)) moves one place right.
					if (options && typeof options === "object") {
						env = subprocessEnv(Reflect.get(options, "env"));
						args[index] = { ...options, env };
					} else {
						env = subprocessEnv(undefined);
						args.splice(index, 0, { env });
					}
				}
				policy.onSpawn({
					argv,
					proxy: Object.fromEntries(
						PROXY_VARIABLES.filter(key => key in env).map(key => [key, env[key]!] as const),
					),
					noProxy: "NO_PROXY" in env || "no_proxy" in env,
				});
				return original.apply(this, args);
			});
		}
	}
	return { fetch: originalFetch };
}
