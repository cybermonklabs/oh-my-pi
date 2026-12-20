import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";
import type { Model } from "@oh-my-pi/pi-ai";
import { MODELS_DEV_CATALOG_PROVIDER_IDS } from "@oh-my-pi/pi-catalog/provider-models";
import type { ReplayOverlay } from "./contracts";

/** Where the replay's models.yml routes the recorded provider: the model stand-in in the child's preload. */
export const REPLAY_MODEL_BASE_URL = "http://model.replay.invalid";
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

/**
 * Startup discovery a pod's role layer leaves on, which the replay turns off so that no request leaves
 * the run: providers whose model lists need no key, every provider that reads the product's shared
 * models.dev catalog except the recorded models' own (`MODELS_DEV_CATALOG_PROVIDER_IDS`; one of them
 * can otherwise start the shared catalog request before the recorded provider does), and the Codex
 * client version's npm refresh (`PI_AI_CODEX_CLIENT_VERSION`, set to the product's own pin, the version
 * a cold agent dir uses). The recorded provider's own models.dev requests are answered in process with
 * each recorded model's catalog instead.
 */
export function replayDiscoveryOverlay(models: readonly Model[]): ReplayOverlay {
	const modelsDevCatalogs: Record<string, string> = {};
	for (const model of models)
		modelsDevCatalogs[replayModelKey(model)] = new Bun.CryptoHasher("sha256")
			.update(replayModelsDevCatalog(model))
			.digest("hex");
	const recorded = new Set(models.map(model => model.provider));
	const keyless = ["alibaba-coding-plan", "charm-hyper", "commandcode", "kilo", "venice", "zenmux"];
	return {
		disabledProviders: [...new Set([...keyless, ...MODELS_DEV_CATALOG_PROVIDER_IDS])]
			.filter(provider => !recorded.has(provider))
			.sort(),
		env: { PI_AI_CODEX_CLIENT_VERSION: "0.169.0" },
		modelsDevCatalogs,
		reason:
			"dispatch://INFRA-7923/comment/5544e3b4-562a-48fc-b536-c236366da3d2; reply to dispatch://INFRA-7923/comment/2bcc8460-c0b4-4f46-ad8e-8dd8ef9aadd6; reply to dispatch://INFRA-7923/comment/cf280a62-dad1-47ce-992f-a250e7594ed5",
	};
}

export interface ReplayNetworkPolicy {
	allowed: string[];
	refusingProxy: string;
	onRefusal(kind: string, target: string): void;
	onSpawn(argv: readonly string[]): void;
}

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
		for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"])
			env[key] = policy.refusingProxy;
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
				policy.onSpawn(argv);
				if (owner === Bun && !Array.isArray(first) && typeof first === "object" && first !== null) {
					args[0] = { ...first, env: subprocessEnv(Reflect.get(first, "env")) };
				} else {
					const index = owner === Bun || !Array.isArray(args[1]) ? 1 : 2;
					const options = args[index];
					// A callback in the options slot (exec(cmd, callback)) moves one place right.
					if (options && typeof options === "object")
						args[index] = { ...options, env: subprocessEnv(Reflect.get(options, "env")) };
					else args.splice(index, 0, { env: subprocessEnv(undefined) });
				}
				return original.apply(this, args);
			});
		}
	}
	return { fetch: originalFetch };
}
